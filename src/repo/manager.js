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
import { identityOf, stableId, normalizeUrl, canonicalEndpoint } from './identity.js';
import { diagnoseSource, fixSource } from '../ai/fixer.js';
import { triageFailure, Cause } from '../ai/triage.js';
import { jitterDelay } from '../core/jitter.js';
import {
  aggregateHistory,
  mergeDailySamples,
  sampleFromCandidate,
  sampleFromHealth,
  withoutSample,
  featuresFromCandidate,
  predictSourceQuality,
  parseHost,
  BAND_LABELS
} from '../core/source-predict.js';

const IMPORTABLE = new Set(['alive', 'slow']);
// 站点有 HTTP 响应但接口失败：不进自动入库白名单，只给人工复核标记。
const DEGRADED_STATUS = 'api-degraded';
const QUALITY_ADVICE_POLICY = 'advisory-only：预测只给人工复核建议，不拦截入库、不改变 promoteAfter 阈值';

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
    this.snapshotDir = path.join(configDir, 'repo-snapshots');
    this.journal = { version: 1, last: null, history: [] };
    this.stagingFile = path.join(configDir, 'repo-staging.json');
    this.staging = { version: 1, id: '', at: '', records: {}, report: null };
    this.state = { version: 1, upstreams: [], candidates: {}, updatedAt: '' };
    this.timer = null;
    // 自动同步的连续失败次数与定时器代号；退避和 stop 防止旧回调续排。
    this.syncFailures = 0;
    this.syncGeneration = 0;
    this.nextSyncAt = 0;
    this.syncing = false;
    this.lastReport = null;
    this.syncPromise = null;
    this.autoRepair = config.repo?.autoRepair !== false;
    // 默认观察 2 轮：上游第一次说「活」可能只是临时缓存/错误页，连续两次探活通过才入库。
    // 显式设为 1 可回到旧行为；手动「全部入库」不受此限制。
    this.promoteAfter = Math.max(1, Number(config.repo?.promoteAfter) || 2);
    // 只读外部证据（体检快照/访问日志），由 server 层按需注入；不启动后台任务。
    this.qualityEvidence = null;
  }

  /** 注入体检与访问统计：{ health: {sources:{...}|[...]}, access: {sources:[...]} }。 */
  setQualityEvidence(evidence = null) {
    this.qualityEvidence = evidence && typeof evidence === 'object' ? evidence : null;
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
      // 老版本落盘的候选记录里没有 fp 字段（只有对象键是 fp）。不补回来的话，
      // 列表算出来的质量预测/晋级建议没法写回记录，`stats().qualityReview`
      // 就会永远比列表少一大截。这里按对象键回填，纯纯的自愈，不动任何判定。
      for (const [fp, rec] of Object.entries(this.state.candidates)) {
        if (rec && typeof rec === 'object' && !rec.fp) rec.fp = fp;
      }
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
    try {
      const st = JSON.parse(await fs.readFile(this.stagingFile, 'utf8'));
      this.staging = {
        version: st.version || 1,
        id: st.id || '',
        at: st.at || '',
        records: st.records && typeof st.records === 'object' ? st.records : {},
        report: st.report || null
      };
      for (const [fp, rec] of Object.entries(this.staging.records)) {
        if (rec && typeof rec === 'object' && !rec.fp) rec.fp = fp;
      }
    } catch {
      /* 没有暂存批次 */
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

  async saveStaging() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.stagingFile, this.staging, { backup: true });
  }

  /** 暂存批次概览：给管理台显示“新增/变更/可入库”，不含完整规则。 */
  stagingSummary() {
    const rows = Object.values(this.staging.records || {}).map((r) => ({
      fp: r.fp,
      name: r.name,
      engine: r.engine,
      mediaType: r.mediaType,
      status: r.status,
      wouldImport: Boolean(r.wouldImport),
      imported: Boolean(r.imported),
      already: r.beforeStatus && r.beforeStatus !== 'new' ? r.beforeStatus : '',
      ms: r.probe?.ms || 0
    }));
    return {
      id: this.staging.id || '',
      at: this.staging.at || '',
      total: rows.length,
      wouldImport: rows.filter((r) => r.wouldImport).length,
      rows
    };
  }

  async discardStaging() {
    const n = Object.keys(this.staging.records || {}).length;
    this.staging = { version: 1, id: '', at: '', records: {}, report: null };
    await this.saveStaging();
    return { discarded: n };
  }

  /**
   * 把暂存里选中的条目入库。默认全入；只接受 wouldImport 的条目。
   * 入库前仍然落快照，所以这一步本身也能被 /repo/sync/rollback 回退。
   */
  async applyStaging({ fps = null } = {}) {
    const all = this.staging.records || {};
    const want = Array.isArray(fps) && fps.length ? new Set(fps.map(String)) : null;
    const list = Object.values(all).filter((r) => (!want || want.has(r.fp)) && r.wouldImport && !r.imported);
    if (!list.length) return { applied: 0, failed: 0, skipped: Object.keys(all).length, rows: [] };

    const report = {
      upstreams: [{ name: '暂存入库' }],
      pulled: 0,
      imported: 0,
      repaired: 0,
      beforeCandidates: Object.keys(this.state.candidates).length,
      ms: 0,
      items: []
    };
    const beforeIds = await this.#openJournal(report);
    const rows = [];
    for (const rec of list) {
      try {
        const sourceId = await this.#importRecord(rec);
        rec.imported = Boolean(sourceId);
        rec.sourceId = sourceId || '';
        rec.staged = false;
        this.state.candidates[rec.fp] = { ...rec };
        if (sourceId) {
          report.imported += 1;
          rows.push({ fp: rec.fp, name: rec.name, ok: true, sourceId });
        }
        delete all[rec.fp];
      } catch (err) {
        rows.push({ fp: rec.fp, name: rec.name, ok: false, error: err.message });
      }
    }
    report.ms = 0;
    await this.save();
    if (report.imported) await this.registry.save?.();
    await this.#closeJournal(beforeIds, report);
    await this.saveStaging();
    return { applied: report.imported, failed: rows.filter((r) => !r.ok).length, skipped: Object.keys(all).length, rows };
  }

  /**
   * 同步前留一份 repo.json 快照，并把当时的源 id 记下来。
   * 回滚时恢复候选/上游，再摘掉这次新增的源；比逐条改候选更可靠。
   */
  async #openJournal(report) {
    const beforeIds = new Set(this.registry.list().map((e) => e.id));
    // 先落盘一次，保证快照包含内存里的最新候选，而不是上一轮遗留的 repo.json
    await this.save();
    await fs.mkdir(this.snapshotDir, { recursive: true }).catch(() => {});
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const snapshotPath = path.join(this.snapshotDir, `${stamp}.json`);
    try {
      await fs.copyFile(this.file, snapshotPath);
    } catch {
      await fs.writeFile(snapshotPath, JSON.stringify(this.state, null, 2)).catch(() => {});
    }
    // 兼容旧路径：最近一次仍写一份，老版本回滚逻辑也能用
    await fs.copyFile(snapshotPath, this.journalSnapshot).catch(() => {});
    report.journal = {
      openedAt: new Date().toISOString(),
      beforeIds: beforeIds.size,
      snapshot: true,
      snapshotPath
    };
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
      ms: report.ms,
      snapshot: report.journal?.snapshotPath || this.journalSnapshot
    };
    this.journal.last = last;
    this.journal.history = [last, ...(this.journal.history || [])].slice(0, 10);
    await this.saveJournal();
    await this.#pruneSnapshots();
    report.journal.addedSourceIds = addedSourceIds.length;
  }

  async #pruneSnapshots(keep = 8) {
    try {
      const names = (await fs.readdir(this.snapshotDir)).filter((n) => n.endsWith('.json')).sort();
      for (const name of names.slice(0, Math.max(0, names.length - keep))) {
        await fs.unlink(path.join(this.snapshotDir, name)).catch(() => {});
      }
    } catch {
      /* 快照目录不存在时忽略 */
    }
  }

  /** 回滚最近一次同步：恢复同步前快照并删除本次新增的源。 */
  async rollbackLastSync() {
    const last = this.journal.last;
    if (!last) throw new Error('没有可回滚的同步记录');
    return this.rollbackSync(last.at);
  }

  /**
   * 回滚到某次同步之前。比“只回滚最后一次”多一步：
   * 目标之后的同步如果也新增过源，一并摘掉，避免旧快照恢复后留下孤儿源。
   */
  async rollbackSync(at) {
    if (this.syncing) throw new Error('同步进行中，不能回滚');
    const history = this.journal.history || [];
    let target = history.find((x) => x.at === at);
    // 兼容旧测试/旧版本：只写了 journal.last，没有 history
    if (!target && this.journal.last && this.journal.last.at === at) target = this.journal.last;
    if (!target) throw new Error(`找不到同步记录：${at || '（空）'}`);
    const later = history.length ? history.filter((x) => String(x.at) >= String(target.at)) : [target];
    const removeIds = new Set();
    for (const entry of later) for (const id of entry.addedSourceIds || []) removeIds.add(id);
    let removed = 0;
    for (const id of removeIds) {
      if (this.registry.get(id)) {
        this.registry.remove(id);
        this.gateway?.invalidate?.(id);
        removed += 1;
      }
    }
    await this.registry.save?.();
    const snapshot = target.snapshot || this.journalSnapshot;
    let restored = false;
    try {
      await fs.copyFile(snapshot, this.file);
      await this.load();
      restored = true;
    } catch {
      /* 快照丢失：只摘源，不回候选 */
    }
    const rolled = { ...target, rolledBackAt: new Date().toISOString(), removedSources: removed, restored };
    const keep = history.filter((x) => String(x.at) < String(target.at));
    this.journal.history = [rolled, ...keep].slice(0, 10);
    this.journal.last = this.journal.history.find((x) => x && !x.rolledBackAt) || null;
    await this.saveJournal();
    return { ok: true, removedSources: removed, restored, at: target.at, rolledBack: later.length };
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
   * @param {boolean} [opts.staging] 探活结果先落暂存，不直接入库；由 applyStaging 勾选入库
   */
  async sync({ id, force = false, deep = false, dryRun = false, staging = false, keyword = '测试', concurrency, repair } = {}) {
    const autoRepair = repair === undefined ? this.autoRepair : Boolean(repair);
    const stagedMode = Boolean(staging) && !dryRun;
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
      degraded: 0,
      imported: 0,
      watching: 0,
      staged: 0,
      repaired: 0,
      siteDown: 0,
      failed: 0,
      items: [],
      beforeCandidates
    };
    if (stagedMode) {
      this.staging = { version: 1, id: `stg-${started}`, at: new Date(started).toISOString(), records: {}, report: null };
    }
    const beforeIds = dryRun || stagedMode ? null : await this.#openJournal(report);

    try {
      const targets = this.state.upstreams.filter(
        (u) => u.enabled !== false && (!id || u.id === id)
      );
      const known = this.#knownEndpoints();
      const batchSeen = new Set();
      const pool = Number(concurrency) || Number(this.config.repo?.concurrency) || 4;
      const probeTimeout = Number(this.config.repo?.probeTimeout) || Number(this.config.probeTimeout) || undefined;
      // 本轮预测使用探活前的候选历史；同一条 fp 预测时再扣除自身旧样本。
      const qualityCtx = this.#qualityContext();

      for (const upstream of targets) {
        const stat = { id: upstream.id, name: upstream.name, url: upstream.url, ok: false, pulled: 0, duplicated: 0, dead: 0, degraded: 0, imported: 0, watching: 0, error: '' };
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
            const prev = this.state.candidates[identity.fp];
            const promotable = IMPORTABLE.has(probe.status);
            const prevPromotable = prev && (IMPORTABLE.has(prev.status) || prev.status === 'repaired');
            const streak = promotable ? (prevPromotable ? Math.min(99, Number(prev.streak) || 1) + 1 : 1) : 0;
            const record = {
              fp: identity.fp,
              endpointFp: identity.endpointFp,
              endpoint: identity.endpoint,
              // 来源通道：上游拉取。制源预览落库的记录是 origin:'intake'，
              // 管理台据此显示「上游 / 制源」徽标；老数据没有该字段时按 upstreamId 判定。
              origin: 'repo',
              origins: ['repo'],
              upstreamId: upstream.id,
              upstreamName: upstream.name,
              name: entry.name,
              engine: entry.engine,
              mediaType: entry.mediaType,
              group: entry.group || upstream.group || '仓库',
              status: probe.status,
              probe,
              streak,
              promotion: promotable ? (streak >= this.promoteAfter ? 'promoted' : 'watching') : 'rejected',
              imported: false,
              sourceId: '',
              firstSeen: prev?.firstSeen || new Date().toISOString(),
              // 制源候选统一用 firstSeenAt 命名；上游老数据只有 firstSeen，这里补同值。
              firstSeenAt: prev?.firstSeenAt || prev?.firstSeen || new Date().toISOString(),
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

            // V35：登录需求扁平化到记录顶层（候选列表会裁剪 entry.raw），
            // 并生成可复算的质量预测/晋级人工复核提示。预测只提示，不拦截。
            record.requiresLogin = Boolean(
              entry.raw?.loginUrl
                || entry.raw?.loginPage
                || entry.raw?.loginCheckJs
                || entry.requiresLogin
            );
            if (probe.status === DEGRADED_STATUS) {
              record.manualReview = this.#degradedReview(probe);
            }
            this.#attachPrediction(record, qualityCtx, { streak, promotable, prev });

            if (promotable && !dryRun) {
              if (stagedMode) {
                record.staged = true;
                // 暂存是人工确认入口：仍把所有可用项标成 wouldImport，观察态只影响自动入库。
                record.wouldImport = true;
                record.beforeStatus = beforeStatus.get(record.fp) || 'new';
                this.staging.records[record.fp] = record;
                report.staged += 1;
                report.items.push({
                  fp: record.fp,
                  name: record.name,
                  engine: record.engine,
                  mediaType: record.mediaType,
                  status: record.status,
                  beforeStatus: record.beforeStatus,
                  imported: false,
                  staged: true,
                  sourceId: '',
                  ms: probe.ms,
                  count: probe.count,
                  error: probe.error,
                  streak: record.streak,
                  promotion: record.promotion
                });
                continue;
              }
              if (streak < this.promoteAfter) {
                // 第一次探活通过先观察：上游错误页/缓存也可能返回可解析内容，连续通过才算稳定。
                record.promotion = 'watching';
                stat.watching = (stat.watching || 0) + 1;
                report.watching = (report.watching || 0) + 1;
              } else {
              try {
                const sourceId = await this.#importRecord(record);
                record.imported = Boolean(sourceId);
                record.sourceId = sourceId || '';
                record.promotion = sourceId ? 'promoted' : 'watching';
                if (sourceId) {
                  stat.imported += 1;
                  report.imported += 1;
                  known.add(identity.endpointFp);
                }
              } catch (err) {
                record.error = err.message;
                record.promotion = 'watching';
                this.logger?.warn('仓库入库失败', { name: entry.name, err: err.message });
              }
              }
            } else if (!promotable) {
              // api-degraded 是「站点可达、接口失败」的独立结论，不计入硬死源 dead；
              // 但它仍未通过自动入库白名单，streak=0、promotion=rejected，等人工判断。
              if (probe.status === DEGRADED_STATUS) {
                stat.degraded = (stat.degraded || 0) + 1;
                report.degraded += 1;
              } else {
                stat.dead += 1;
                report.dead += 1;
              }
              // 暂存模式不自动修：先让人看到这批里哪些失效，再决定是否修
              if (autoRepair && !dryRun && !stagedMode && probe.status === 'empty') {
                try {
                  const fixed = await this.#repairRecord(record, { keyword });
                  record.cause = fixed.cause || 'source';
                  record.repairNote = fixed.reason || '';
                  if (fixed.triage) record.triage = { cause: fixed.triage.cause, note: fixed.triage.note, confidence: fixed.triage.confidence };
                  if (fixed.ok) {
                    record.imported = true;
                    record.sourceId = fixed.sourceId;
                    record.status = 'repaired';
                    record.promotion = 'promoted';
                    record.streak = this.promoteAfter;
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

            if (record.promotionAdvice) {
              // 实际导入/晋级结果回写建议快照；建议本身从不参与分支判断。
              record.promotionAdvice.imported = Boolean(record.imported);
              record.promotionAdvice.finalPromotion = record.promotion;
            }

            if (stagedMode) {
              record.staged = true;
              record.wouldImport = false;
              record.beforeStatus = beforeStatus.get(identity.fp) || 'new';
              this.staging.records[identity.fp] = record;
              report.staged += 1;
            } else {
              this.state.candidates[identity.fp] = record;
            }
            report.items.push({
              fp: record.fp,
              name: record.name,
              engine: record.engine,
              mediaType: record.mediaType,
              status: record.status,
              beforeStatus: beforeStatus.get(record.fp) || 'new',
              imported: record.imported,
              staged: Boolean(record.staged),
              sourceId: record.sourceId,
              cause: record.cause || '',
              repaired: Boolean(record.repairedAt),
              streak: record.streak,
              promotion: record.promotion,
              ms: probe.ms,
              count: probe.count,
              error: probe.error,
              degraded: probe.status === DEGRADED_STATUS,
              qualityBand: record.quality?.band || '',
              qualityScore: record.quality?.score == null ? null : record.quality.score,
              reviewSuggested: Boolean(record.promotionAdvice?.suggestedManualReview)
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
      if (stagedMode) {
        this.staging.report = {
          at: report.startedAt,
          pulled: report.pulled,
          duplicated: report.duplicated,
          dead: report.dead,
          staged: report.staged,
          upstreams: report.upstreams.map((u) => u.name)
        };
        await this.saveStaging();
      }
      if (report.imported > 0) await this.registry.save?.();
      if (!dryRun && !stagedMode && beforeIds) await this.#closeJournal(beforeIds, report);
      // 本轮 report.watching 仍是「本次同步新进入观察」的上游条数；
      // watchingTotal/watchingByOrigin 是候选表当前全量口径，含制源预览落库的行。
      report.watchingTotal = this.#watchingBreakdown().total;
      report.watchingByOrigin = this.#watchingBreakdown();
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
      degraded: results.filter((r) => r.status === DEGRADED_STATUS).length,
      dead: results.filter((r) => ['dead', 'timeout'].includes(r.status)).length,
      items: results
    };
  }

  listCandidates({ status, imported, upstreamId, cause, limit = 200 } = {}) {
    const staged = Object.values(this.staging.records || {})
      .filter((c) => {
        if (status && c.status !== status) return false;
        if (imported !== undefined && Boolean(c.imported) !== Boolean(imported)) return false;
        if (upstreamId && c.upstreamId !== upstreamId) return false;
        if (cause && c.cause !== cause) return false;
        return true;
      })
      .map((c) => ({ ...c, staged: true, wouldImport: Boolean(c.wouldImport) }));
    const stagedFps = new Set(staged.map((c) => c.fp));
    const regular = Object.values(this.state.candidates)
      .filter((c) => !stagedFps.has(c.fp))
      .filter((c) => {
        if (status && c.status !== status) return false;
        if (imported !== undefined && Boolean(c.imported) !== Boolean(imported)) return false;
        if (upstreamId && c.upstreamId !== upstreamId) return false;
        if (cause && c.cause !== cause) return false;
        return true;
      });
    return [...staged, ...regular]
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)))
      .slice(0, limit)
      .map(({ entry, ...rest }) => rest);
  }

  /**
   * 候选列表 + 每条的入库质量预测/晋级提示。
   * 预测只读取候选、体检、访问统计，不发网络请求、不启动后台任务；
   * 历史聚合按「同一源同一自然日」去重，且每条候选预测时扣除自身样本。
   */
  listCandidatesWithQuality(filters = {}, evidence = null) {
    const rows = this.listCandidates(filters);
    if (!rows.length) return rows;
    const ctx = this.#qualityContext(evidence);
    for (const row of rows) {
      const { quality, features } = this.#predictFor(row, ctx, { excludeSelf: true });
      row.quality = quality;
      row.promotionAdvice = this.#promotionAdvice(row, quality, {
        streak: Number(row.streak) || 0,
        promotable: IMPORTABLE.has(row.status)
      });
      if (row.status === DEGRADED_STATUS && !row.manualReview) {
        row.manualReview = this.#degradedReview(row.probe);
      }
      // 旧版候选没有扁平化登录字段；entry.raw 已在列表接口裁剪，无法补算时保持 null。
      if (features.requiresLogin === true) row.requiresLogin = true;
      // 写回存储记录：以前这里只改列表返回的副本，`stats().qualityReview` 读的是
      // `state.candidates` 里持久化的字段，于是列表显示「75 条建议复核」而统计恒为 0。
      // 这里只写内存（下次 save() 自然落盘），不改判定逻辑，也不产生第二份口径。
      this.#rememberQuality(row);
    }
    return rows;
  }

  /** 把列表算出来的质量/晋级建议写回存储记录，供 stats() 与后续列表复用同一份结论。 */
  #rememberQuality(row) {
    if (!row || !row.fp) return;
    const rec = this.state.candidates[row.fp] || this.staging.records?.[row.fp];
    if (!rec) return;
    if (row.quality) rec.quality = row.quality;
    if (row.promotionAdvice) rec.promotionAdvice = row.promotionAdvice;
    if (row.manualReview && !rec.manualReview) rec.manualReview = row.manualReview;
  }

  /** 质量历史口径摘要（只读）；报告/排障用，不做定时刷新。 */
  qualitySummary(evidence = null) {
    const ctx = this.#qualityContext(evidence);
    const top = (dim, n = 10) => Object.entries(ctx.history[dim] || {})
      .map(([key, c]) => ({
        key,
        samples: c.samples,
        alive: c.alive,
        rate: c.rate == null ? null : Math.round(c.rate * 1000) / 10
      }))
      .sort((a, b) => b.samples - a.samples || a.key.localeCompare(b.key))
      .slice(0, n);
    return {
      generatedAt: new Date().toISOString(),
      counts: ctx.counts,
      thresholds: ctx.history.thresholds,
      global: {
        samples: ctx.history.global.samples,
        alive: ctx.history.global.alive,
        rate: ctx.history.global.rate == null ? null : Math.round(ctx.history.global.rate * 1000) / 10
      },
      statusCounts: ctx.history.statusCounts,
      topEngines: top('engine'),
      topHosts: top('host'),
      topDomains: top('domain'),
      accessSources: Object.keys(ctx.accessById).length
    };
  }

  /**
   * 组装预测上下文：仓库候选（含入库状态）+ 体检快照（按源/日去重）+
   * 访问日志单源成功率。访问日志是请求口径，不进存活率分母。
   */
  #qualityContext(evidenceArg = null) {
    const evidence = evidenceArg || this.qualityEvidence || {};
    const registryEntries = this.registry?.list?.() || [];
    const hostById = new Map();
    for (const entry of registryEntries) {
      const endpoint = canonicalEndpoint(entry);
      const url = entry.site || entry.url || endpoint;
      hostById.set(String(entry.id), parseHost(url).host);
    }

    const repoSamples = Object.values(this.state.candidates || {}).map((rec) => (
      sampleFromCandidate(rec, { host: hostById.get(String(rec.sourceId || rec.id)) || '' })
    ));

    const healthRaw = evidence.health;
    let healthRows = [];
    if (Array.isArray(healthRaw?.sources)) healthRows = healthRaw.sources;
    else if (healthRaw?.sources && typeof healthRaw.sources === 'object') {
      healthRows = Object.values(healthRaw.sources);
    }
    const healthSamples = healthRows.map((row) => sampleFromHealth(row, {
      host: hostById.get(String(row.id)) || '',
      engine: row.engine
    }));

    const merged = mergeDailySamples(repoSamples, healthSamples);
    const history = aggregateHistory(merged.samples, evidence.options || {});

    const accessRows = Array.isArray(evidence.access?.sources) ? evidence.access.sources : [];
    const accessById = Object.fromEntries(
      accessRows.map((a) => [String(a.id), a])
    );
    const healthById = Object.fromEntries(
      healthRows.map((r) => [String(r.id), r])
    );

    return {
      history,
      samples: merged.samples,
      hostById,
      accessById,
      healthById,
      counts: {
        repo: repoSamples.length,
        healthRaw: healthRows.length,
        merged: merged.samples.length,
        duplicates: merged.duplicates,
        eligible: history.eligible,
        excluded: history.excluded,
        engineCohorts: Object.keys(history.engine).length,
        hostCohorts: Object.keys(history.host).length,
        accessSources: accessRows.length
      }
    };
  }

  #predictFor(rec, ctx, { excludeSelf = true, excludeSample = null } = {}) {
    const selfSample = excludeSample || sampleFromCandidate(rec, {
      host: ctx.hostById?.get(String(rec.sourceId || rec.id)) || ''
    });
    const history = excludeSelf ? withoutSample(ctx.history, selfSample) : ctx.history;
    const features = featuresFromCandidate(rec, {
      accessById: ctx.accessById,
      healthById: ctx.healthById
    });
    const quality = predictSourceQuality(features, history);
    return { selfSample, features, quality };
  }

  #attachPrediction(record, ctx, { streak, promotable, prev = null } = {}) {
    // 同步时聚合基于旧候选表：若同一 fp 状态发生变化，扣除的是旧样本。
    const excludeSample = prev
      ? sampleFromCandidate(prev, { host: ctx.hostById?.get(String(prev.sourceId)) || '' })
      : null;
    const { quality, features } = this.#predictFor(record, ctx, {
      excludeSelf: true,
      excludeSample
    });
    record.quality = quality;
    if (features.requiresLogin === true) record.requiresLogin = true;
    record.promotionAdvice = this.#promotionAdvice(record, quality, { streak, promotable });
    return record;
  }

  #promotionAdvice(record, quality, { streak = 0, promotable = false } = {}) {
    const thresholdReached = Number(streak) >= this.promoteAfter;
    const manualReview = record.manualReview?.suggested === true;
    const suggested = quality?.review?.suggested === true || manualReview;
    const reasons = Array.isArray(quality?.reasons) ? [...quality.reasons] : [];
    if (manualReview && record.manualReview?.text) reasons.push(record.manualReview.text);
    return {
      version: 1,
      promoteAfter: this.promoteAfter,
      streak: Number(streak) || 0,
      thresholdReached,
      promotable: Boolean(promotable),
      // 仅表示“若本轮自动入库分支执行，是否已达到晋级阈值”；
      // 质量建议不参与该布尔值，也不会改变 promoteAfter。
      autoImportEligible: !record.imported && Boolean(promotable) && thresholdReached,
      suggestedManualReview: suggested,
      action: suggested ? 'manual-review' : 'none',
      reasonCodes: Array.from(new Set([
        ...(quality?.review?.reasonCodes || []),
        ...(manualReview ? [DEGRADED_STATUS] : [])
      ])),
      reasons,
      policy: QUALITY_ADVICE_POLICY
    };
  }

  #degradedReview(probe = {}) {
    const http = probe.http || {};
    const home = http.home || {};
    const media = http.media || {};
    const status = home.status || media.status || http.adapterHttpStatus || 0;
    const ms = home.ms || media.ms || probe.ms || 0;
    const host = home.host || media.host || '';
    const text = [
      `站点可达但接口失败：HTTP ${status || '状态未知'}${host ? `（${host}` : ''}${ms ? `，${ms}ms` : ''}）`,
      probe.error ? `接口错误：${String(probe.error).slice(0, 160)}` : '',
      '未通过自动入库（不自动晋级）；确认是接口规则临时故障时可人工入库或发起修复。'
    ].filter(Boolean).join('；');
    return {
      suggested: true,
      code: DEGRADED_STATUS,
      at: new Date().toISOString(),
      httpStatus: status,
      ms,
      host,
      text
    };
  }

  async importCandidate(fp, { manual = false, force = false } = {}) {
    const rec = this.state.candidates[fp];
    if (!rec) throw new Error(`候选不存在：${fp}`);
    if (rec.imported) return rec.sourceId;
    if (!rec.entry) throw new Error('候选缺少源内容，请重新同步上游');
    const isIntake = rec.origin === 'intake' || (!rec.upstreamId && Boolean(rec.planId));
    // 制源预览只做了「识别通过」，没有跑网络探活，状态是 pending；
    // 用户在候选表显式点入库属于人工确认，不能被上游探活白名单挡住。
    // api-degraded 仍算未通过自动晋级，但「人工确认入库」是显式覆盖：
    // 必须带 manual/force，且只对该状态放开；dead/timeout/empty 的旧拦截不变。
    const explicitDegraded = rec.status === DEGRADED_STATUS && (manual === true || force === true);
    if (!IMPORTABLE.has(rec.status) && !isIntake && !explicitDegraded) {
      throw new Error(`候选不可用（${rec.status}），不能入库`);
    }
    const sourceId = await this.#importRecord(rec);
    rec.imported = Boolean(sourceId);
    rec.sourceId = sourceId || '';
    rec.ignored = false;
    if (sourceId) {
      rec.promotion = 'promoted';
      rec.streak = Math.max(Number(rec.streak) || 0, this.promoteAfter);
      rec.importedAt = new Date().toISOString();
      if (explicitDegraded) {
        rec.manualImport = {
          at: rec.importedAt,
          reason: 'api-degraded 人工确认入库',
          httpStatus: rec.probe?.http?.home?.status
            || rec.probe?.http?.media?.status
            || rec.probe?.adapterHttpStatus
            || 0,
          ms: rec.probe?.ms || 0
        };
      }
    }
    await this.save();
    return sourceId;
  }

  /**
   * 制源预览落候选：与上游拉取共用 state.candidates 同一张表、同一套指纹/晋级阈值。
   *
   * 合并规则（fp 相同视为同一条）：
   *   - 新指纹：origin='intake'、status='pending'（尚未网络探活，不能伪造 alive）、
   *     streak=1，promotion 按 promoteAfter 判定；
   *   - 同一制源指纹重复预览：只累加 streak / 追加 planId，不新增行；
   *   - 已入库或已忽略：只追加制源计划关联，不翻入库/忽略状态；
   *   - 上游拉取记录（有 upstreamId 或 origin='repo'）：上游归属、探活结论、原始规则、
   *     firstSeen、sourceId 等既有字段一律不覆盖；制源信息写在 planId/intakePlanIds/
   *     intakeStreak 等独立字段里，两路来源各自留痕（origins 可同时含 repo/intake）。
   *
   * @param {{planId:string, items:object[], at?:string}} input
   */
  async recordIntakePreview({ planId, items = [], at = null } = {}) {
    if (!planId) throw new Error('制源候选落库缺少 planId');
    const ts = at || new Date().toISOString();
    const result = {
      planId,
      total: items.length,
      added: 0,
      updated: 0,
      linked: 0,
      ignored: 0,
      invalid: 0,
      fps: []
    };
    const ids = new Set();

    for (const card of items) {
      let prepared;
      let identity;
      try {
        prepared = prepareEntry(card?.entry || card);
        identity = identityOf(prepared);
      } catch {
        // 预览阶段的坏卡片本应在 errors 里；这里再兜一次，不拖垮整批落库。
        result.invalid += 1;
        continue;
      }
      const fp = identity.fp;
      result.fps.push(fp);
      ids.add(fp);
      const prev = this.state.candidates[fp];
      const isUpstream = Boolean(prev?.upstreamId) || prev?.origin === 'repo';
      const link = {
        planId,
        intakePlanIds: mergePlanIds(prev?.intakePlanIds, planId),
        lastIntakeAt: ts,
        // 同一条候选被两路命中时保留双来源徽标；不覆盖首次来源，只做并集。
        ...(prev
          ? { origins: Array.from(new Set([...(Array.isArray(prev.origins) ? prev.origins : []), 'intake'])) }
          : {})
      };

      // 已在源池（预览卡片标了 duplicateOf，或候选已入库）：只补计划关联与 sourceId。
      if (prev?.imported || card?.duplicateOf) {
        if (!prev) {
          this.state.candidates[fp] = this.#newIntakeRecord({
            fp, identity, prepared, planId, ts,
            sourceId: card.duplicateOf || '',
            imported: true
          });
          result.added += 1;
        } else {
          if (!prev.sourceId && card.duplicateOf) {
            prev.sourceId = card.duplicateOf;
            prev.imported = true;
            prev.promotion = 'promoted';
            prev.streak = Math.max(Number(prev.streak) || 0, this.promoteAfter);
          }
          Object.assign(prev, link);
          result.linked += 1;
        }
        continue;
      }

      // 用户明确忽略过：不因为再次预览而复活，也不覆盖任何字段。
      if (prev?.ignored) {
        result.ignored += 1;
        continue;
      }

      if (!prev) {
        this.state.candidates[fp] = this.#newIntakeRecord({ fp, identity, prepared, planId, ts });
        result.added += 1;
        continue;
      }

      // 上游拉取的候选：归属、探活结论、原始规则、firstSeen 等不覆盖；
      // 但连续识别的 streak 是计数器，观察中的行按同一晋级语义累加。
      if (isUpstream) {
        Object.assign(prev, link);
        prev.lastSeen = ts;
        prev.intakeStreak = Math.min(99, Number(prev.intakeStreak || 0) + 1);
        if (!prev.firstSeenAt && prev.firstSeen) prev.firstSeenAt = prev.firstSeen;
        const probeRejected = ['dead', 'timeout', 'empty'].includes(prev.status)
          || prev.promotion === 'rejected';
        // 硬失败还没被新的真实探活推翻：一次「能解析」的预览不足以把晋级计数翻成通过，
        // 只保留制源侧识别次数，等巡检/重探给出新结论。
        if (!probeRejected) {
          prev.streak = this.#nextIntakeStreak(prev);
          prev.promotion = prev.streak >= this.promoteAfter ? 'promoted' : 'watching';
        }
        result.updated += 1;
        continue;
      }

      // 制源自己的观察行：更新展示与最新规则，重复识别累加 streak。
      Object.assign(prev, link);
      prev.lastSeen = ts;
      if (prepared.name) prev.name = prepared.name;
      if (prepared.engine) prev.engine = prepared.engine;
      if (prepared.mediaType) prev.mediaType = prepared.mediaType;
      if (prepared.group) prev.group = prepared.group;
      prev.entry = { ...(prev.entry || {}), ...this.#intakeEntry(prepared) };

      if (!prev.probe) {
        // 尚未做过网络探活：连续识别通过即观察计数，阈值与上游 promoteAfter 完全一致。
        prev.streak = this.#nextIntakeStreak(prev);
        prev.promotion = prev.streak >= this.promoteAfter ? 'promoted' : 'watching';
      } else {
        // 已被巡检/同步探活过：结论以 probe 为准，识别次数只记在独立字段。
        prev.intakeStreak = Math.min(99, Number(prev.intakeStreak || 0) + 1);
      }
      result.updated += 1;
    }

    if (result.added || result.updated || result.linked) {
      await this.save();
    }
    result.fps = [...ids];
    return result;
  }

  #newIntakeRecord({ fp, identity, prepared, planId, ts, imported = false, sourceId = '' }) {
    const streak = imported ? this.promoteAfter : 1;
    return {
      fp,
      endpointFp: identity.endpointFp,
      endpoint: identity.endpoint,
      origin: 'intake',
      origins: ['intake'],
      upstreamId: '',
      upstreamName: '',
      name: prepared.name || '未命名源',
      engine: prepared.engine || '',
      mediaType: prepared.mediaType || '',
      group: prepared.group || '制源',
      // 制源预览只验证了能解析，没有搜索/播放探活；pending 表示等待巡检或人工确认。
      status: imported ? 'duplicate' : 'pending',
      probe: imported ? null : undefined,
      streak,
      promotion: imported || streak >= this.promoteAfter ? 'promoted' : 'watching',
      imported,
      sourceId,
      planId,
      intakePlanIds: [planId].filter(Boolean),
      firstSeen: ts,
      firstSeenAt: ts,
      lastSeen: ts,
      lastIntakeAt: ts,
      importedAt: imported ? ts : '',
      entry: this.#intakeEntry(prepared)
    };
  }

  #intakeEntry(prepared) {
    const {
      id, name, engine, mediaType, group, headers, url, raw, site,
      origin, by, fromUrl, generatedAt
    } = prepared;
    return {
      id, name, engine, mediaType, group,
      headers: headers || {},
      url,
      raw,
      site,
      ...(origin !== undefined ? { origin } : {}),
      ...(by !== undefined ? { by } : {}),
      ...(fromUrl !== undefined ? { fromUrl } : {}),
      ...(generatedAt !== undefined ? { generatedAt } : {})
    };
  }

  /** 制源连续识别计数：上一轮是硬失败/空结果时按「失败后首次通过」重置（同上游口径）。 */
  #nextIntakeStreak(prev) {
    const failed = prev.status === 'dead' || prev.status === 'timeout' || prev.status === 'empty';
    const continuous = !failed && (
      IMPORTABLE.has(prev.status)
      || prev.status === 'repaired'
      || prev.origin === 'intake'
      || prev.promotion === 'watching'
      || prev.promotion === 'promoted'
    );
    return continuous
      ? Math.min(99, Number(prev.streak) || 1) + 1
      : 1;
  }

  /**
   * 批量入库（按 planId）成功后回写候选：imported=true + sourceId + promoted。
   * 优先按指纹匹配；指纹算不出来时用卡片 id（候选 entry.id）/已存 sourceId 兜底，
   * 但只更新实际提交成功的行，绝不按 planId 批量误伤未勾选条目。
   */
  async markIntakeImported(planId, rows = []) {
    const byFp = new Map();
    const byCardId = new Map();
    const bySourceId = new Map();
    for (const row of rows) {
      if (!row) continue;
      if (row.fp) byFp.set(row.fp, row);
      if (row.cardId) byCardId.set(row.cardId, row);
      if (row.sourceId) bySourceId.set(row.sourceId, row);
    }

    let updated = 0;
    const ts = new Date().toISOString();
    for (const [fp, rec] of Object.entries(this.state.candidates)) {
      if (rec.imported && rec.sourceId) continue;
      let hit = byFp.get(fp);
      if (!hit && rec.entry?.id) hit = byCardId.get(rec.entry.id);
      if (!hit && rec.sourceId) hit = bySourceId.get(rec.sourceId);
      if (!hit?.sourceId) continue;

      rec.imported = true;
      rec.sourceId = hit.sourceId;
      rec.importedAt = ts;
      rec.importedPlanId = planId || rec.importedPlanId || '';
      rec.ignored = false;
      rec.promotion = 'promoted';
      rec.streak = Math.max(Number(rec.streak) || 0, this.promoteAfter);
      updated += 1;
    }
    if (updated) await this.save();
    return { updated, planId: planId || '' };
  }

  /** 观察中（未入库且 promotion=watching）的来源拆分：制源 / 上游。 */
  #watchingBreakdown(rows = Object.values(this.state.candidates)) {
    const out = { total: 0, intake: 0, repo: 0 };
    for (const c of rows) {
      if (c.imported || c.promotion !== 'watching') continue;
      out.total += 1;
      const isIntake = c.origin === 'intake'
        || (!c.upstreamId && (Boolean(c.planId) || (Array.isArray(c.intakePlanIds) && c.intakePlanIds.length > 0)));
      if (isIntake) out.intake += 1;
      else out.repo += 1;
    }
    return out;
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
    // 候选列表接口把 staging（上游同步待入库）也一起返回，统计要是只看常驻候选，
    // 就会出现「列表里有 75 条建议复核、统计写 0」的对不上。两处必须同一批记录。
    const staged = Object.values(this.staging.records || {});
    const byStatus = {};
    for (const c of all) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    // watching 是「未入库且仍在观察」的统一口径：上游同步与制源预览共用同一张表，
    // 这里按首次来源拆成 intake/repo，管理台和同步报告都能看到两路各有多少。
    const watchingByOrigin = this.#watchingBreakdown(all);
    return {
      upstreams: this.state.upstreams.length,
      candidates: all.length,
      imported: all.filter((c) => c.imported).length,
      watching: watchingByOrigin.total,
      watchingByOrigin,
      promoteAfter: this.promoteAfter,
      repaired: all.filter((c) => c.repairedAt).length,
      siteDown: all.filter((c) => c.cause === Cause.SITE).length,
      degraded: all.filter((c) => c.status === DEGRADED_STATUS).length,
      qualityReview: [...all, ...staged].filter(
        (c) => c.manualReview?.suggested === true || c.promotionAdvice?.suggestedManualReview === true
      ).length,
      byStatus,
      lastSync: this.state.upstreams.map((u) => u.lastSync).filter(Boolean).sort().pop() || '',
      syncing: this.syncing,
      autoSync: {
        enabled: Boolean(Number(this.config.repo?.autoSyncMinutes) > 0),
        failures: this.syncFailures,
        nextAt: this.nextSyncAt || null
      }
    };
  }

  // ---------------- 自动同步 ----------------

  startAutoSync() {
    const minutes = Number(this.config.repo?.autoSyncMinutes) || 0;
    if (minutes <= 0 || this.timer) return false;
    this.syncFailures = 0;
    this.#scheduleSync(minutes, this.syncGeneration);
    this.logger?.info('源仓库自动同步已开启', { minutes, nextAt: this.nextSyncAt });
    return true;
  }

  /**
   * 每轮重新排期：固定周期加抖动，连续整轮失败按 1/2/4/8 倍退避。
   * 不用 setInterval：上游全挂时不能还按原节奏继续打，且上一轮没跑完不能叠下一轮。
   */
  #scheduleSync(minutes, generation = this.syncGeneration) {
    if (generation !== this.syncGeneration) return;
    const pct = Number(this.config.repo?.autoSyncJitterPct ?? 0.1);
    const factor = Math.min(8, 2 ** Math.min(4, this.syncFailures));
    const delay = jitterDelay(minutes * 60_000 * factor, pct);
    this.nextSyncAt = Date.now() + delay;
    const timer = setTimeout(async () => {
      if (this.timer !== timer || generation !== this.syncGeneration) return;
      this.timer = null;
      let failed = true;
      try {
        const report = await this.sync({ deep: false });
        const ups = Array.isArray(report?.upstreams) ? report.upstreams : [];
        // 没有任何上游不算失败；有上游但一条都没拉通才是整轮失败。
        failed = !report || Boolean(report.error) || (ups.length > 0 && ups.every((u) => !u.ok));
        if (failed) this.logger?.warn('自动同步整轮失败，进入退避', { factor });
      } catch (err) {
        this.logger?.warn('自动同步失败', { err: err?.message || String(err) });
      } finally {
        this.syncFailures = failed ? Math.min(4, this.syncFailures + 1) : 0;
        if (generation === this.syncGeneration) this.#scheduleSync(minutes, generation);
      }
    }, delay);
    timer.unref?.();
    this.timer = timer;
  }

  stopAutoSync() {
    this.syncGeneration += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextSyncAt = 0;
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
    if (record.upstreamId) {
      entry.origin = `repo:${record.upstreamId}`;
    } else if (record.origin === 'intake') {
      // 制源候选的原始来源（预览时通常是 preview/ai）保留；没有再兜底 intake。
      entry.origin = entry.origin || 'intake';
    }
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

/** 候选上保留最近若干个制源计划 id，同指纹重复预览不丢历史关联。 */
function mergePlanIds(prev = [], planId) {
  if (!planId) return Array.isArray(prev) ? prev.slice(-20) : [];
  const next = Array.isArray(prev) ? prev.filter((id) => id !== planId) : [];
  next.push(planId);
  return next.slice(-20);
}
