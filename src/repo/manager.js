/**
 * 源仓库：把「上游地址」变成「可用源」，并对全过程留痕。
 *
 * 一次同步 = 拉取 → 展开候选 → 去重 → 探活 → 入库 → 落盘
 * 状态存在 config/repo.json：上游清单、候选记录（含探活结果与是否已入库）、统计。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from '../core/atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { pullUpstream } from './pull.js';
import { probeEntry, pMap, prepareEntry } from './probe.js';
import { identityOf, stableId, normalizeUrl } from './identity.js';
import { diagnoseSource, fixSource } from '../ai/fixer.js';
import { triageFailure, Cause } from '../ai/triage.js';

const IMPORTABLE = new Set(['alive', 'slow']);

export class RepoManager {
  constructor({ configDir = 'config', registry, gateway = null, logger = null, config = {}, ai = null } = {}) {
    this.configDir = configDir;
    this.registry = registry;
    this.gateway = gateway;
    this.logger = logger;
    this.config = config;
    this.ai = ai;
    this.file = path.join(configDir, 'repo.json');
    this.journalFile = path.join(configDir, 'repo-journal.json');
    this.journalSnapshot = path.join(configDir, 'repo-journal.snapshot.json');
    this.journal = { version: 1, last: null, history: [] };
    this.state = { version: 1, upstreams: [], candidates: {}, updatedAt: '' };
    this.timer = null;
    this.syncing = false;
    this.lastReport = null;
    this.syncPromise = null;
    this.autoRepair = config.repo?.autoRepair !== false;
  }

  async load() {
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(text);
      this.state = {
        version: parsed.version || 1,
        upstreams: Array.isArray(parsed.upstreams) ? parsed.upstreams : [],
        candidates: parsed.candidates && typeof parsed.candidates === 'object' ? parsed.candidates : {},
        updatedAt: parsed.updatedAt || ''
      };
    } catch {
      /* 首次运行：空状态 */
    }
    try {
      const j = JSON.parse(await fs.readFile(this.journalFile, 'utf8'));
      this.journal = {
        version: j.version || 1,
        last: j.last && typeof j.last === 'object' ? j.last : null,
        history: Array.isArray(j.history) ? j.history.slice(0, 10) : []
      };
    } catch {
      /* 没有同步留痕 */
    }
    return this.state;
  }

  async save() {
    this.state.updatedAt = new Date().toISOString();
    await fs.mkdir(this.configDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  async saveJournal() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.journalFile, this.journal, { backup: true });
  }

  /**
   * 同步前留一份 repo.json 快照，并把当时的源 id 记下来。
   * 回滚时恢复候选/上游，再摘掉这次新增的源；比逐条改候选更可靠。
   */
  async #openJournal(report) {
    const beforeIds = new Set(this.registry.list().map((e) => e.id));
    // 先落盘一次，保证快照包含内存里的最新候选，而不是上一轮遗留的 repo.json
    await this.save();
    try {
      await fs.copyFile(this.file, this.journalSnapshot);
    } catch {
      await fs.writeFile(this.journalSnapshot, JSON.stringify(this.state, null, 2)).catch(() => {});
    }
    report.journal = { openedAt: new Date().toISOString(), beforeIds: beforeIds.size, snapshot: Boolean(this.journalSnapshot) };
    return beforeIds;
  }

  async #closeJournal(beforeIds, report) {
    const afterIds = new Set(this.registry.list().map((e) => e.id));
    const addedSourceIds = [...afterIds].filter((id) => !beforeIds.has(id));
    const last = {
      at: new Date().toISOString(),
      upstreams: report.upstreams.map((u) => u.name),
      pulled: report.pulled,
      imported: report.imported,
      addedSourceIds,
      beforeCandidates: report.beforeCandidates,
      afterCandidates: Object.keys(this.state.candidates).length,
      ms: report.ms
    };
    this.journal.last = last;
    this.journal.history = [last, ...(this.journal.history || [])].slice(0, 10);
    await this.saveJournal();
    report.journal.addedSourceIds = addedSourceIds.length;
  }

  /** 回滚最近一次同步：恢复同步前快照并删除本次新增的源。 */
  async rollbackLastSync() {
    const last = this.journal.last;
    if (!last) throw new Error('没有可回滚的同步记录');
    if (this.syncing) throw new Error('同步进行中，不能回滚');
    let removed = 0;
    for (const id of last.addedSourceIds || []) {
      if (this.registry.get(id)) {
        this.registry.remove(id);
        this.gateway?.invalidate?.(id);
        removed += 1;
      }
    }
    await this.registry.save?.();
    let restored = false;
    try {
      await fs.copyFile(this.journalSnapshot, this.file);
      await this.load();
      restored = true;
    } catch {
      /* 快照丢失：只摘源，不回候选 */
    }
    this.journal.history = [
      { ...last, rolledBackAt: new Date().toISOString(), removedSources: removed, restored },
      ...(this.journal.history || []).filter((x) => x.at !== last.at)
    ].slice(0, 10);
    this.journal.last = null;
    await this.saveJournal();
    return { ok: true, removedSources: removed, restored, at: last.at };
  }

  // ---------------- 上游管理 ----------------

  listUpstreams() {
    return this.state.upstreams.map((u) => ({
      ...u,
      candidates: Object.values(this.state.candidates).filter((c) => c.upstreamId === u.id).length
    }));
  }

  async addUpstream(input = {}) {
    const url = String(input.url || '').trim();
    if (!url) throw new Error('上游地址不能为空');
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(url);
    if (scheme && !/^https?$/i.test(scheme[1])) {
      throw new Error(`上游只支持 http/https 或本地文件路径：${url}`);
    }
    if (this.state.upstreams.some((u) => normalizeUrl(u.url) === normalizeUrl(url))) {
      throw new Error(`上游已存在：${url}`);
    }
    const upstream = {
      id: input.id || `up-${crypto.createHash('sha1').update(url).digest('hex').slice(0, 8)}`,
      name: input.name || guessName(url),
      url,
      engine: input.engine,
      mediaType: input.mediaType,
      kind: input.kind || (/\/shuyuan\/index\.html(?:$|[?#])/.test(url) ? 'index' : undefined),
      max: input.max ? Number(input.max) : undefined,
      pages: input.pages ? Number(input.pages) : undefined,
      group: input.group || '仓库',
      headers: input.headers || {},
      timeout: Number(input.timeout) || 20_000,
      enabled: input.enabled !== false,
      addedAt: new Date().toISOString(),
      lastSync: '',
      stats: null
    };
    this.state.upstreams.push(upstream);
    await this.save();
    return upstream;
  }

  async updateUpstream(id, patch = {}) {
    const up = this.state.upstreams.find((u) => u.id === id);
    if (!up) throw new Error(`上游不存在：${id}`);
    Object.assign(up, {
      name: patch.name ?? up.name,
      group: patch.group ?? up.group,
      enabled: patch.enabled ?? up.enabled,
      headers: patch.headers ?? up.headers,
      timeout: patch.timeout ?? up.timeout,
      engine: patch.engine ?? up.engine
    });
    await this.save();
    return up;
  }

  async removeUpstream(id, { removeSources = false } = {}) {
    const before = this.state.upstreams.length;
    this.state.upstreams = this.state.upstreams.filter((u) => u.id !== id);
    if (this.state.upstreams.length === before) return false;

    for (const [fp, rec] of Object.entries(this.state.candidates)) {
      if (rec.upstreamId !== id) continue;
      if (removeSources && rec.sourceId) {
        this.registry.remove(rec.sourceId);
        this.gateway?.invalidate?.(rec.sourceId);
      }
      delete this.state.candidates[fp];
    }
    await this.save();
    return true;
  }

  // ---------------- 同步 ----------------

  /**
   * @param {object} opts
   * @param {string} [opts.id] 只同步某个上游
   * @param {boolean} [opts.force] 已入库的也重新探活
   * @param {boolean} [opts.deep] 深探（详情+正文/播放）
   * @param {boolean} [opts.dryRun] 只探活不导入
   */
  async sync({ id, force = false, deep = false, dryRun = false, keyword = '测试', concurrency, repair } = {}) {
    const autoRepair = repair === undefined ? this.autoRepair : Boolean(repair);
    if (this.syncing) throw new Error('已有同步任务在执行');
    this.syncing = true;
    const started = Date.now();
    const beforeStatus = new Map(Object.entries(this.state.candidates).map(([fp, rec]) => [fp, rec.status]));
    const beforeCandidates = beforeStatus.size;
    const report = {
      startedAt: new Date(started).toISOString(),
      finishedAt: '',
      upstreams: [],
      pulled: 0,
      duplicated: 0,
      dead: 0,
      imported: 0,
      repaired: 0,
      siteDown: 0,
      failed: 0,
      items: [],
      beforeCandidates
    };
    const beforeIds = dryRun ? null : await this.#openJournal(report);

    try {
      const targets = this.state.upstreams.filter(
        (u) => u.enabled !== false && (!id || u.id === id)
      );
      const known = this.#knownEndpoints();
      const batchSeen = new Set();
      const pool = Number(concurrency) || Number(this.config.repo?.concurrency) || 4;
      const probeTimeout = Number(this.config.repo?.probeTimeout) || Number(this.config.probeTimeout) || undefined;

      for (const upstream of targets) {
        const stat = { id: upstream.id, name: upstream.name, url: upstream.url, ok: false, pulled: 0, duplicated: 0, dead: 0, imported: 0, error: '' };
        try {
          const { candidates, failed: pullFailed = [] } = await pullUpstream(upstream);
          if (pullFailed.length) {
            this.logger?.warn?.('上游部分条目拉取失败', { upstream: upstream.id, failed: pullFailed.length, sample: pullFailed.slice(0, 3) });
          }
          stat.pulled = candidates.length;
          report.pulled += candidates.length;

          // 1) 去重：先按已入库的接入点，再按候选表指纹
          const fresh = [];
          for (const candidate of candidates) {
            let identity;
            try {
              identity = identityOf(prepareEntry(candidate));
            } catch {
              stat.dead += 1;
              report.dead += 1;
              continue;
            }
            const rec = this.state.candidates[identity.fp];
            const mirror = batchSeen.has(identity.endpointFp);
            batchSeen.add(identity.endpointFp);
            if (mirror || known.has(identity.endpointFp) || (rec && rec.imported && !force)) {
              stat.duplicated += 1;
              report.duplicated += 1;
              if (rec) rec.lastSeen = new Date().toISOString();
              continue;
            }
            fresh.push({ candidate, identity });
          }

          // 2) 探活
          const probed = await pMap(
            fresh,
            async ({ candidate, identity }) => {
              const entry = prepareEntry({ ...candidate, id: candidate.id || stableId(candidate, identity) });
              const result = await probeEntry(entry, {
                logger: this.logger,
                config: this.config,
                timeout: probeTimeout,
                deep,
                keyword
              });
              return { candidate, identity, entry, probe: result };
            },
            pool
          );

          // 3) 入库
          for (const item of probed) {
            const { candidate, identity, entry, probe } = item;
            const record = {
              fp: identity.fp,
              endpointFp: identity.endpointFp,
              endpoint: identity.endpoint,
              upstreamId: upstream.id,
              upstreamName: upstream.name,
              name: entry.name,
              engine: entry.engine,
              mediaType: entry.mediaType,
              group: entry.group || upstream.group || '仓库',
              status: probe.status,
              probe,
              imported: false,
              sourceId: '',
              firstSeen: this.state.candidates[identity.fp]?.firstSeen || new Date().toISOString(),
              lastSeen: new Date().toISOString()
            };
            // 只留可用信息，避免 repo.json 被原始 HTML 撑爆
            record.entry = {
              name: entry.name,
              engine: entry.engine,
              mediaType: entry.mediaType,
              group: record.group,
              headers: entry.headers || {},
              url: entry.url,
              raw: entry.raw,
              site: entry.site
            };

            if (IMPORTABLE.has(probe.status) && !dryRun) {
              try {
                const sourceId = await this.#importRecord(record);
                record.imported = Boolean(sourceId);
                record.sourceId = sourceId || '';
                if (sourceId) {
                  stat.imported += 1;
                  report.imported += 1;
                  known.add(identity.endpointFp);
                }
              } catch (err) {
                record.error = err.message;
                this.logger?.warn('仓库入库失败', { name: entry.name, err: err.message });
              }
            } else if (!IMPORTABLE.has(probe.status)) {
              stat.dead += 1;
              report.dead += 1;
              // 站点是好的、只是规则取不到 → 直接启动修复程序；站点坏就只留证据
              if (autoRepair && !dryRun && probe.status === 'empty') {
                try {
                  const fixed = await this.#repairRecord(record, { keyword });
                  record.cause = fixed.cause || 'source';
                  record.repairNote = fixed.reason || '';
                  if (fixed.triage) record.triage = { cause: fixed.triage.cause, note: fixed.triage.note, confidence: fixed.triage.confidence };
                  if (fixed.ok) {
                    record.imported = true;
                    record.sourceId = fixed.sourceId;
                    record.status = 'repaired';
                    record.repairedAt = new Date().toISOString();
                    stat.imported += 1;
                    report.imported += 1;
                    report.repaired += 1;
                    known.add(identity.endpointFp);
                  } else if (fixed.cause === Cause.SITE) {
                    report.siteDown += 1;
                  }
                } catch (err) {
                  record.repairError = err.message;
                  this.logger?.warn('自动修复失败', { name: entry.name, err: err.message });
                }
              }
            }

            this.state.candidates[identity.fp] = record;
            report.items.push({
              fp: record.fp,
              name: record.name,
              engine: record.engine,
              mediaType: record.mediaType,
              status: record.status,
              beforeStatus: beforeStatus.get(record.fp) || 'new',
              imported: record.imported,
              sourceId: record.sourceId,
              cause: record.cause || '',
              repaired: Boolean(record.repairedAt),
              ms: probe.ms,
              count: probe.count,
              error: probe.error
            });
          }

          stat.ok = true;
        } catch (err) {
          stat.error = err.message;
          report.failed += 1;
          this.logger?.warn('上游同步失败', { upstream: upstream.name, err: err.message });
        }

        upstream.lastSync = new Date().toISOString();
        upstream.stats = stat;
        report.upstreams.push(stat);
      }

      report.diff = {
        new: report.items.filter((x) => x.beforeStatus === 'new').length,
        changed: report.items.filter((x) => x.beforeStatus !== 'new' && x.beforeStatus !== x.status).length,
        wouldImport: report.items.filter((x) => !x.imported && IMPORTABLE.has(x.status)).length,
        unchanged: report.items.filter((x) => x.beforeStatus === x.status).length
      };
      report.finishedAt = new Date().toISOString();
      report.ms = Date.now() - started;
      const trimmed = this.#trimCandidates();
      if (trimmed) this.logger?.info('候选池已裁剪', { removed: trimmed });
      await this.save();
      if (report.imported > 0) await this.registry.save?.();
      if (!dryRun && beforeIds) await this.#closeJournal(beforeIds, report);
      this.lastReport = report;
      return report;
    } finally {
      this.syncing = false;
    }
  }

  /**
   * 候选池只留最近 N 条，避免长期同步把 repo.json 撑到几十 MB（候选里存着完整规则）。
   * 已入库的候选优先保留，否则修复入口会找不到原始规则。
   */
  #trimCandidates(max = 20_000) {
    const ids = Object.keys(this.state.candidates);
    if (ids.length <= max) return 0;
    const score = (id) => `${this.state.candidates[id].imported ? '1' : '0'}|${this.state.candidates[id].lastSeen || ''}`;
    const keep = new Set(ids.sort((a, b) => score(b).localeCompare(score(a))).slice(0, max));
    let removed = 0;
    for (const id of ids) {
      if (keep.has(id)) continue;
      delete this.state.candidates[id];
      removed += 1;
    }
    return removed;
  }

  /**
   * 后台同步：HTTP 路由用。同步一批真实源常要几十秒，前端/网关容易超时，
   * 这里立刻返回，进度用 syncStatus() 查。
   */
  startSync(opts = {}) {
    if (this.syncing) return { started: false, reason: '已有同步任务在执行' };
    const task = this.sync(opts).catch((err) => {
      this.lastReport = {
        ok: false,
        error: err?.message || String(err),
        finishedAt: new Date().toISOString()
      };
      return this.lastReport;
    });
    this.syncPromise = task;
    return { started: true };
  }

  syncStatus() {
    return { syncing: this.syncing, lastReport: this.lastReport };
  }

  /** 对已注册源批量探活，写回仓库记录与统计（不影响源本身）。 */
  async probeAll({ deep = false, concurrency, keyword = '测试' } = {}) {
    const entries = this.registry.list();
    const pool = Number(concurrency) || Number(this.config.repo?.concurrency) || 4;
    const results = await pMap(
      entries,
      async (entry) => {
        const probe = await probeEntry(entry, { logger: this.logger, config: this.config, deep, keyword });
        const identity = identityOf(entry);
        const rec = this.state.candidates[identity.fp];
        if (rec) {
          rec.status = probe.status;
          rec.probe = probe;
          rec.lastChecked = new Date().toISOString();
        }
        return { id: entry.id, name: entry.name, engine: entry.engine, ...probe };
      },
      pool
    );
    await this.save();
    return {
      total: results.length,
      alive: results.filter((r) => r.status === 'alive').length,
      slow: results.filter((r) => r.status === 'slow').length,
      empty: results.filter((r) => r.status === 'empty').length,
      dead: results.filter((r) => ['dead', 'timeout'].includes(r.status)).length,
      items: results
    };
  }

  listCandidates({ status, imported, upstreamId, cause, limit = 200 } = {}) {
    return Object.values(this.state.candidates)
      .filter((c) => {
        if (status && c.status !== status) return false;
        if (imported !== undefined && Boolean(c.imported) !== Boolean(imported)) return false;
        if (upstreamId && c.upstreamId !== upstreamId) return false;
        if (cause && c.cause !== cause) return false;
        return true;
      })
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
      .slice(0, limit)
      .map(({ entry, ...rest }) => rest);
  }

  async importCandidate(fp) {
    const rec = this.state.candidates[fp];
    if (!rec) throw new Error(`候选不存在：${fp}`);
    if (rec.imported) return rec.sourceId;
    if (!rec.entry) throw new Error('候选缺少源内容，请重新同步上游');
    if (!IMPORTABLE.has(rec.status)) throw new Error(`候选不可用（${rec.status}），不能入库`);
    const sourceId = await this.#importRecord(rec);
    rec.imported = Boolean(sourceId);
    rec.sourceId = sourceId || '';
    await this.save();
    return sourceId;
  }

  /**
   * 一把把候选池里探活的都收进来。
   * 同步一趟 370 条候选、活 163 条，让用户一条条点「入库」不现实；
   * 死的留着占地方，也没必要。
   */
  async importAlive({ limit = 200 } = {}) {
    const want = new Set(['alive', 'slow', 'repaired']);
    const list = Object.values(this.state.candidates)
      .filter((c) => want.has(c.status) && !c.imported && !c.ignored)
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
      .slice(0, limit);
    const out = { total: list.length, imported: 0, failed: [] };
    for (const rec of list) {
      try {
        const sourceId = await this.importCandidate(rec.fp);
        if (sourceId) out.imported += 1;
        else out.failed.push({ fp: rec.fp, name: rec.name, error: '入库未返回 id' });
      } catch (err) {
        out.failed.push({ fp: rec.fp, name: rec.name, error: err.message });
      }
    }
    return out;
  }

  /**
   * 只重探指定状态的候选，不动上游、不新增候选。
   * 探活超时值调整过、或者某批源临时挂了又活过来时，用它把旧结论刷掉，
   * 不必整趟 sync（那要重拉上游，慢得多）。
   */
  async reprobeCandidates({ statuses = ['timeout'], limit = 100, concurrency = 4, keyword = '测试' } = {}) {
    const want = new Set(statuses);
    const list = Object.values(this.state.candidates)
      .filter((c) => want.has(c.status) && c.entry)
      .slice(0, limit);
    const out = { total: list.length, changed: 0, alive: 0, rows: [] };
    await pMap(
      list,
      async (rec) => {
        const report = await probeEntry(
          { ...rec.entry, id: rec.entry.id || rec.fp },
          { logger: this.logger, config: this.config, keyword }
        );
        const before = rec.status;
        rec.status = report.status;
        rec.probe = report;
        rec.lastChecked = new Date().toISOString();
        if (before !== report.status) out.changed += 1;
        if (report.status === 'alive' || report.status === 'slow') out.alive += 1;
        out.rows.push({ fp: rec.fp, name: rec.name, before, after: report.status, ms: report.ms });
        return report;
      },
      concurrency
    );
    if (list.length) await this.save();
    return out;
  }

  /** 清掉指定状态的候选（默认只清死的），已入库的不动 */
  async pruneCandidates({ statuses = ['dead'], keepImported = true } = {}) {
    const kill = new Set(statuses);
    let removed = 0;
    for (const [fp, rec] of Object.entries(this.state.candidates)) {
      if (!kill.has(rec.status)) continue;
      if (keepImported && rec.imported) continue;
      delete this.state.candidates[fp];
      removed += 1;
    }
    if (removed) await this.save();
    return { removed, left: Object.keys(this.state.candidates).length };
  }

  async ignoreCandidate(fp) {
    const rec = this.state.candidates[fp];
    if (!rec) return false;
    rec.ignored = true;
    rec.imported = false;
    await this.save();
    return true;
  }

  stats() {
    const all = Object.values(this.state.candidates);
    const byStatus = {};
    for (const c of all) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    return {
      upstreams: this.state.upstreams.length,
      candidates: all.length,
      imported: all.filter((c) => c.imported).length,
      repaired: all.filter((c) => c.repairedAt).length,
      siteDown: all.filter((c) => c.cause === Cause.SITE).length,
      byStatus,
      lastSync: this.state.upstreams.map((u) => u.lastSync).filter(Boolean).sort().pop() || '',
      syncing: this.syncing
    };
  }

  // ---------------- 自动同步 ----------------

  startAutoSync() {
    const minutes = Number(this.config.repo?.autoSyncMinutes) || 0;
    if (minutes <= 0 || this.timer) return false;
    this.timer = setInterval(() => {
      this.sync({ deep: false }).catch((err) => this.logger?.warn('自动同步失败', { err: err.message }));
    }, minutes * 60_000);
    this.timer.unref?.();
    this.logger?.info('源仓库自动同步已开启', { minutes });
    return true;
  }

  stopAutoSync() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ---------------- 内部 ----------------

  /**
   * 候选源修复：先归因，站点坏就不动，站点好才重建并把新规则入库。
   * 返回 {ok, cause, reason, triage, sourceId}
   */
  async #repairRecord(record, { keyword = '测试', dryRun = false } = {}) {
    const entry = prepareEntry({
      ...(record.entry || {}),
      id: record.fp,
      engine: record.engine,
      mediaType: record.mediaType,
      name: record.name
    });
    const diag = await diagnoseSource(entry, { config: this.config, keyword, logger: this.logger });
    const triage = diag.failing.length
      ? await triageFailure({ entry, probe: diag, failing: diag.failing, keyword, config: this.config, logger: this.logger })
      : null;
    if (triage?.cause === Cause.SITE) {
      return { ok: false, cause: Cause.SITE, reason: triage.note, triage, diag };
    }
    const fixed = await fixSource({
      entry,
      registry: null,
      gateway: null,
      skills: null,
      config: this.config,
      keyword,
      dryRun: true,
      logger: this.logger
    });
    if (!fixed.ok) {
      return { ok: false, cause: fixed.cause || Cause.SOURCE, reason: fixed.reason, triage: fixed.triage || triage, diag, verify: fixed.verify };
    }
    if (dryRun) return { ok: true, cause: Cause.SOURCE, reason: fixed.reason, triage: fixed.triage || triage, source: fixed.source, dryRun: true };
    const sourceId = await this.#importRecord({
      ...record,
      entry: { ...(record.entry || {}), raw: fixed.source },
      status: 'repaired'
    });
    await this.save();
    return { ok: true, cause: Cause.SOURCE, reason: fixed.reason, triage: fixed.triage || triage, sourceId, patch: fixed.patch };
  }

  /** 对一个候选手动启动修复。 */
  async repairCandidate(fp, { keyword = '测试', dryRun = false } = {}) {
    const record = this.state.candidates[fp];
    if (!record) throw new Error(`候选不存在：${fp}`);
    const result = await this.#repairRecord(record, { keyword, dryRun });
    record.cause = result.cause;
    record.repairNote = result.reason;
    if (result.triage) record.triage = { cause: result.triage.cause, note: result.triage.note, confidence: result.triage.confidence };
    if (result.ok && !dryRun) {
      record.imported = true;
      record.sourceId = result.sourceId;
      record.status = 'repaired';
      record.repairedAt = new Date().toISOString();
    }
    await this.save();
    return { fp, name: record.name, ...result };
  }

  async #importRecord(record) {
    const entry = { ...(record.entry || {}) };
    entry.group = entry.group || record.group || '仓库';
    entry.origin = `repo:${record.upstreamId}`;
    // Legado 的 JS 规则可能一次拉整本 txt（站点慢时十几秒），默认 15s 会误杀，
    // 首次成功后 worker 内会按 URL 缓存，后续章节很快。
    if (!entry.timeout) entry.timeout = record.engine === 'legado' || record.engine === 'legado-rss' ? 30_000 : 15_000;
    const identity = {
      fp: record.fp,
      endpointFp: record.endpointFp,
      engine: record.engine
    };
    const id = stableId({ ...entry, engine: record.engine }, { ...identity, fp: record.fp });
    if (this.registry.get(id)) {
      // 同指纹的源已在库里：直接复用，不重复注册
      return id;
    }
    const registered = await this.registry.register({ ...entry, engine: record.engine, id });
    await this.registry.save?.();
    this.gateway?.invalidate?.(registered.id);
    this.logger?.info('仓库源入库', { id: registered.id, status: record.status, ms: record.probe?.ms });
    return registered.id;
  }

  #knownEndpoints() {
    const set = new Set();
    for (const entry of this.registry.list()) {
      try {
        set.add(identityOf(entry).endpointFp);
      } catch {
        /* ignore */
      }
    }
    return set;
  }
}

function guessName(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url;
  }
}
