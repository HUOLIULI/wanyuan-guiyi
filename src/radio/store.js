/**
 * 电台/广播存储：源、频道、探测结果与启停状态全部落在独立的 config/radio.json。
 *
 * 刻意不写进 src/iptv/store.js：电视直播和网络电台的导入形态、分组语义、
 * 失败处置（电台允许连续探测失败后自动停用）不同，混在一起会让 IPTV 的
 * 频道合并/回看/EPG 逻辑背上电台分支。
 *
 * 统一频道条目（对外导出的最小契约）：
 *   { id, name, group, logo, streams: [{ url, protocol }] }
 * 落盘时额外带 sourceId / addedAt / 启停状态 / 连续失败计数等运行字段，
 * 这些字段不影响播放器导入（m3u/txt 只取名称、分组、台标和地址）。
 *
 * 失败处理原则：探测失败只标注、计数，绝不自动删除；连续 N 轮失败才把频道
 * 置为停用，reason 复用 core/enabled-state 的既有枚举 `patrol`（巡检连续失败）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from '../core/atomic.js';
import { applyEnabledState, ENABLED_REASONS } from '../core/enabled-state.js';
import { fetchText } from '../core/safe-fetch.js';
import {
  parsePlaylist,
  groupItems,
  normalizeUrl,
  normalizeLogo,
  normalizeGroup,
  cleanName,
  normName,
  channelIdOf,
  isHttpUrl,
  isFfmpegScheme
} from './parse.js';
import {
  probeRadioStream,
  isProbeable,
  isFfmpegUrl,
  countsAsFailure,
  detectProtocol,
  PROBE_TTL_OK,
  PROBE_TTL_FAIL
} from './probe.js';

export const RADIO_FILE = 'radio.json';
export const MANUAL_SOURCE_ID = 'rdo-src-manual';
export const DEFAULT_AUTO_DISABLE_AFTER = 3;
const MAX_NAME = 120;
const MAX_ERRORS = 50;

export class RadioManager {
  constructor({
    configDir = 'config',
    logger = null,
    fetch = fetchText,
    probeStream = probeRadioStream,
    autoDisableAfter = DEFAULT_AUTO_DISABLE_AFTER,
    allowPrivate = false
  } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    this.allowPrivate = allowPrivate === true;
    // 测试可注入：不发真实网络请求（SSRF 校验仍在生产默认 fetchText 内）。
    this.fetch = fetch;
    this.probeStream = probeStream;
    this.file = path.join(configDir, RADIO_FILE);
    this.state = {
      version: 1,
      sources: [],
      channels: [],
      probes: {},
      settings: { autoDisableAfter: Number(autoDisableAfter) || 0 }
    };
    this.task = null;
    this._loaded = false;
  }

  async load() {
    let dirty = false;
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.state = {
        version: 1,
        sources: Array.isArray(data.sources) ? data.sources : [],
        channels: Array.isArray(data.channels) ? data.channels : [],
        probes: data.probes && typeof data.probes === 'object' ? data.probes : {},
        settings: {
          autoDisableAfter: Number(data.settings?.autoDisableAfter) || DEFAULT_AUTO_DISABLE_AFTER
        }
      };
    } catch {
      this.state = {
        version: 1,
        sources: [],
        channels: [],
        probes: {},
        settings: { autoDisableAfter: DEFAULT_AUTO_DISABLE_AFTER }
      };
      dirty = true;
    }

    // 历史数据可能缺 sourceIds / streams 字段，读侧补齐但不批量重写。
    for (const ch of this.state.channels) {
      if (!Array.isArray(ch.streams)) ch.streams = [];
      if (!Array.isArray(ch.sourceIds)) ch.sourceIds = [];
      if (!Number.isFinite(ch.failStreak)) ch.failStreak = 0;
      if (ch.enabled === undefined) ch.enabled = true;
      for (const st of ch.streams) {
        if (!st.protocol) st.protocol = detectProtocol(st.url);
      }
    }

    if (!this.state.sources.some((s) => s.id === MANUAL_SOURCE_ID)) {
      this.state.sources.unshift(manualSource());
      dirty = true;
    }
    this._loaded = true;
    if (dirty) await this.save().catch(() => {});
    return this;
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  // ---------------- 源（订阅/导入批次） ----------------

  listSources() {
    return this.state.sources.map((s) => this.sourceSummary(s));
  }

  sourceSummary(s) {
    const streamCount = this.state.channels.reduce(
      (n, ch) => n + ch.streams.filter((st) => st.sourceId === s.id).length,
      0
    );
    const channelCount = this.state.channels.filter((ch) => ch.sourceIds.includes(s.id)).length;
    return {
      id: s.id,
      name: s.name,
      kind: s.kind || 'unknown',
      url: s.url || '',
      builtin: Boolean(s.builtin),
      addedAt: Number(s.addedAt) || 0,
      lastImportAt: Number(s.lastImportAt) || 0,
      lastError: s.lastError || '',
      lastSummary: s.lastSummary || null,
      streamCount,
      channelCount
    };
  }

  findSource(id) {
    return this.state.sources.find((s) => s.id === id) || null;
  }

  /**
   * 拉取一个远程播放列表并导入；或直接导入粘贴的文本。
   * 同一 URL 的源重复添加时复用源记录（相当于刷新合并），不堆重复订阅。
   */
  async addSource({ url = '', name = '', text = '', kind = '', timeout = 20000 } = {}) {
    const finalUrl = String(url || '').trim();
    const hasText = String(text || '').trim().length > 0;
    let parsed;

    if (hasText) {
      parsed = parsePlaylist(text, { baseUrl: finalUrl });
    } else {
      if (!isHttpUrl(finalUrl)) throw new Error('电台订阅地址必须是 http(s) 开头');
      const res = await this.fetch(finalUrl, {
        headers: { 'User-Agent': RADIO_UA, Accept: '*/*' },
        timeout,
        maxBytes: 16 * 1024 * 1024,
        acceptHttpErrors: true,
        allowPrivate: this.allowPrivate
      });
      if (Number(res.status) !== 200) throw new Error(`上游返回 HTTP ${res.status}`);
      parsed = parsePlaylist(res.text || '', { baseUrl: res.url || finalUrl });
    }

    if (!parsed.items.length && !parsed.errors.length) {
      throw new Error('没解析出电台：内容为空或格式无法识别');
    }

    const now = Date.now();
    let source = finalUrl
      ? this.state.sources.find((s) => s.url === finalUrl)
      : this.state.sources.find((s) => s.id === textSourceId(text));
    if (!source) {
      source = {
        id: finalUrl ? `rdo-src-${hash8(finalUrl)}` : textSourceId(text),
        name: String(name || guessSourceName(finalUrl) || '电台文本导入').slice(0, 80),
        url: finalUrl,
        kind: parsed.kind === 'unknown' ? kind || 'text' : parsed.kind,
        builtin: false,
        addedAt: now,
        lastImportAt: 0,
        lastError: '',
        lastSummary: null
      };
      this.state.sources.push(source);
    } else if (name) {
      source.name = String(name).slice(0, 80);
    }

    const result = await this.importEntries(parsed.items, {
      sourceId: source.id,
      errors: parsed.errors
    });
    source.kind = parsed.kind === 'unknown' ? source.kind : parsed.kind;
    source.lastImportAt = now;
    source.lastSummary = {
      added: result.streamsAdded,
      duplicated: result.duplicated,
      failed: result.failed,
      channelsAdded: result.channelsAdded,
      at: now
    };
    // 有有效条目时清空历史错误；全失败保留原因，便于管理台提示。
    source.lastError = result.failed && !result.streamsAdded
      ? result.errors[0]?.reason || '导入失败'
      : '';

    await this.save();
    this.logger?.info?.('电台源已导入', {
      id: source.id,
      name: source.name,
      added: result.streamsAdded,
      duplicated: result.duplicated,
      failed: result.failed
    });
    return { source: this.sourceSummary(source), ...result };
  }

  /** 单条手动添加（写入内置「手动添加」源）。 */
  async addChannel({ name, url, group = '', logo = '' } = {}) {
    const entries = [{
      name,
      url,
      group,
      logo,
      raw: String(url || '')
    }];
    const result = await this.importEntries(entries, { sourceId: MANUAL_SOURCE_ID });
    if (!result.streamsAdded) {
      throw new Error(result.errors[0]?.reason || '电台添加失败');
    }
    const id = result.channelIds[0];
    return this.getChannel(id);
  }

  /** 删除一个导入源：摘掉它贡献的线路；没有任何线路的频道一并清理。 */
  async removeSource(id) {
    const source = this.findSource(id);
    if (!source) throw new Error(`电台源不存在：${id}`);
    if (source.builtin) throw new Error('内置的「手动添加」源不能删除；可逐条删除电台');

    let streamsRemoved = 0;
    let channelsPruned = 0;
    const removedUrls = new Set();
    for (const ch of this.state.channels) {
      const before = ch.streams.length;
      ch.streams = ch.streams.filter((st) => {
        if (st.sourceId !== id) return true;
        removedUrls.add(st.url);
        return false;
      });
      streamsRemoved += before - ch.streams.length;
      ch.sourceIds = ch.sourceIds.filter((sid) => sid !== id);
    }
    const keep = [];
    for (const ch of this.state.channels) {
      if (ch.streams.length) keep.push(ch);
      else channelsPruned += 1;
    }
    this.state.channels = keep;
    for (const u of removedUrls) delete this.state.probes[u];
    this.state.sources = this.state.sources.filter((s) => s.id !== id);
    await this.save();
    return { removed: id, streamsRemoved, channelsPruned };
  }

  // ---------------- 频道 ----------------

  /**
   * 合并导入条目。同名电台合并线路；同一 URL 全局去重（即使名称不同也不重复入库）。
   * @returns {object} added=新增线路数；channelsAdded=新增频道数；duplicated/failed/errors
   */
  async importEntries(entries, { sourceId = MANUAL_SOURCE_ID, errors: parseErrors = [] } = {}) {
    const now = Date.now();
    const byName = new Map();
    const urlToChannel = new Map();
    for (const ch of this.state.channels) {
      byName.set(normName(ch.name), ch);
      for (const st of ch.streams) urlToChannel.set(st.url, ch.id);
    }

    const errors = [...parseErrors].slice(0, MAX_ERRORS);
    const channelIds = [];
    let channelsAdded = 0;
    let streamsAdded = 0;
    let duplicated = 0;

    for (const entry of Array.isArray(entries) ? entries : []) {
      const rawUrl = String(entry.url || '');
      const url = normalizeUrl(rawUrl) || rawUrl.trim();
      const name = cleanName(entry.name) || '未命名电台';
      const group = normalizeGroup(entry.group);
      const logo = normalizeLogo(entry.logo);

      if (!url || (!isHttpUrl(url) && !isFfmpegScheme(url))) {
        errors.push({ line: entry.line || 0, raw: String(entry.raw || rawUrl).slice(0, 200), reason: '流地址无效或协议不支持' });
        continue;
      }
      if (name.length > MAX_NAME) {
        errors.push({ line: entry.line || 0, raw: name.slice(0, 200), reason: `电台名最长 ${MAX_NAME} 个字符` });
        continue;
      }

      // 同一 URL 已在任意频道：重复线路。
      if (urlToChannel.has(url)) {
        duplicated += 1;
        continue;
      }

      let ch = byName.get(normName(name));
      if (!ch) {
        ch = {
          id: channelIdOf(name),
          name,
          group,
          logo,
          sourceIds: [sourceId],
          streams: [],
          enabled: true,
          reason: '',
          by: '',
          at: 0,
          failStreak: 0,
          lastProbeAt: 0,
          lastError: '',
          addedAt: now,
          updatedAt: now
        };
        this.state.channels.push(ch);
        byName.set(normName(name), ch);
        channelsAdded += 1;
      } else {
        if (!ch.group || ch.group === '未分组') ch.group = group;
        if (!ch.logo && logo) ch.logo = logo;
        if (!ch.sourceIds.includes(sourceId)) ch.sourceIds.push(sourceId);
      }

      if (ch.streams.some((st) => st.url === url)) {
        duplicated += 1;
        continue;
      }

      const protocol = detectProtocol(url);
      ch.streams.push({ url, protocol, sourceId, addedAt: now });
      ch.updatedAt = now;
      urlToChannel.set(url, ch.id);
      if (!channelIds.includes(ch.id)) channelIds.push(ch.id);
      streamsAdded += 1;
    }

    // 错误可能比 MAX_ERRORS 多；截断但保留总数，管理台提示「另有 N 条」。
    const failed = errors.length;
    await this.save();
    return {
      sourceId,
      added: streamsAdded,
      streamsAdded,
      channelsAdded,
      duplicated,
      failed,
      errorTotal: failed,
      errors: errors.slice(0, MAX_ERRORS),
      channelIds
    };
  }

  findChannel(id) {
    return this.state.channels.find((c) => c.id === id) || null;
  }

  /** 对外视图（含协议、探测结果与启停状态）；不存在返回 null。 */
  getChannel(id) {
    const ch = this.findChannel(id);
    return ch ? this.channelView(ch) : null;
  }

  /** 启停唯一写入口：reason 复用 enabled-state 枚举；手动启用同时清零连续失败。 */
  async setEnabled(id, enabled, { by = 'admin' } = {}) {
    const ch = this.findChannel(id);
    if (!ch) throw new Error(`电台不存在：${id}`);
    const on = enabled !== false;
    applyEnabledState(ch, on, {
      by,
      at: Date.now(),
      reason: on ? undefined : ENABLED_REASONS.MANUAL
    });
    if (on) {
      ch.failStreak = 0;
      ch.lastError = '';
    }
    ch.updatedAt = Date.now();
    await this.save();
    return this.channelView(ch);
  }

  async removeChannel(id) {
    const idx = this.state.channels.findIndex((c) => c.id === id);
    if (idx < 0) throw new Error(`电台不存在：${id}`);
    const [removed] = this.state.channels.splice(idx, 1);
    for (const st of removed.streams) delete this.state.probes[st.url];
    await this.save();
    return { removed: id };
  }

  /**
   * 频道分页/搜索/分组/状态筛选。管理台表格与导出共用筛选口径。
   * status: ok | failed | unknown | disabled；enabled: true|false。
   */
  queryChannels({
    q = '',
    group = '',
    sourceId = '',
    status = '',
    enabled = '',
    page = 1,
    pageSize = 50
  } = {}) {
    const limit = Math.min(500, Math.max(1, Number(pageSize) || 50));
    const pageNo = Math.max(1, Number(page) || 1);
    const keyword = String(q || '').trim().toLowerCase();

    const all = this.state.channels
      .filter((ch) => {
        if (group && ch.group !== group) return false;
        if (sourceId && !ch.sourceIds.includes(sourceId)) return false;
        if (enabled === 'true' && ch.enabled === false) return false;
        if (enabled === 'false' && ch.enabled !== false) return false;
        if (status && this.channelStatus(ch) !== status) return false;
        if (keyword) {
          const hay = [ch.name, ch.group, ...ch.streams.map((s) => s.url)].join('\n').toLowerCase();
          if (!hay.includes(keyword)) return false;
        }
        return true;
      })
      .map((ch) => this.channelView(ch));

    all.sort((a, b) => {
      const rank = { ok: 0, unknown: 1, failed: 2, disabled: 3 };
      const ra = rank[a.status] ?? 9;
      const rb = rank[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      if (a.group !== b.group) return a.group.localeCompare(b.group, 'zh-Hans-CN');
      return a.name.localeCompare(b.name, 'zh-Hans-CN');
    });

    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const items = all.slice((pageNo - 1) * limit, pageNo * limit);

    // 分组计数不受 group/status 本身影响，切换分组时其它组仍可见。
    const groupMap = new Map();
    for (const ch of this.state.channels) {
      if (sourceId && !ch.sourceIds.includes(sourceId)) continue;
      if (enabled === 'true' && ch.enabled === false) continue;
      if (enabled === 'false' && ch.enabled !== false) continue;
      if (keyword) {
        const hay = [ch.name, ch.group].join('\n').toLowerCase();
        if (!hay.includes(keyword)) continue;
      }
      groupMap.set(ch.group, (groupMap.get(ch.group) || 0) + 1);
    }
    const groups = [...groupMap.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));

    return { items, total, page: pageNo, pageSize: limit, pages, groups };
  }

  stats() {
    let enabled = 0;
    let disabled = 0;
    let failed = 0;
    let probed = 0;
    let streams = 0;
    let lastProbeAt = 0;
    const groups = new Set();
    for (const ch of this.state.channels) {
      streams += ch.streams.length;
      groups.add(ch.group);
      if (ch.enabled === false) {
        disabled += 1;
        continue;
      }
      enabled += 1;
      const status = this.channelStatus(ch);
      if (status === 'failed') failed += 1;
      const ts = Math.max(0, ...ch.streams.map((s) => Number(this.state.probes[s.url]?.ts) || 0));
      if (ts) probed += 1;
      lastProbeAt = Math.max(lastProbeAt, ts);
    }
    return {
      sources: this.state.sources.length,
      channels: this.state.channels.length,
      enabled,
      disabled,
      failed,
      groups: groups.size,
      streams,
      probed,
      lastProbeAt,
      task: this.task ? { ...this.task } : null
    };
  }

  /** 分组清单（管理台筛选下拉）。 */
  groups({ q = '', sourceId = '', enabled = '' } = {}) {
    return this.queryChannels({ q, sourceId, enabled, page: 1, pageSize: 500 }).groups;
  }

  // ---------------- 探测 ----------------

  probeStatus() {
    return this.task ? { ...this.task } : { running: false, total: 0, done: 0 };
  }

  /**
   * 批量探测。默认跳过 TTL 内的结果；并发上限 16（调用方可调小）。
   * 失败不删频道；同一频道所有可探测线路本轮都失败时累加 failStreak，
   * 达到阈值且频道仍启用时自动停用（reason=patrol）。
   */
  async probe({
    ids = [],
    sourceId = '',
    force = false,
    limit = 0,
    concurrency = 8,
    timeout = 5000,
    background = false,
    autoDisableAfter
  } = {}) {
    if (this.task?.running && !background) {
      return { ...this.task, reused: true };
    }
    const threshold = Number.isFinite(Number(autoDisableAfter))
      ? Number(autoDisableAfter)
      : (Number(this.state.settings.autoDisableAfter) || 0);

    // 收集待探测 URL（去重），并记录它属于哪个频道。
    const queue = [];
    const urlChannel = new Map();
    const idSet = new Set(ids);
    for (const ch of this.state.channels) {
      if (ch.enabled === false) continue;
      if (idSet.size && !idSet.has(ch.id)) continue;
      if (sourceId && !ch.sourceIds.includes(sourceId)) continue;
      for (const st of ch.streams) {
        if (!isProbeable(st.url)) continue;
        if (!force) {
          const old = this.state.probes[st.url];
          if (old && Date.now() - (old.ts || 0) < ttlFor(old)) continue;
        }
        if (!urlChannel.has(st.url)) {
          urlChannel.set(st.url, ch.id);
          queue.push(st.url);
        }
      }
    }
    const list = limit > 0 ? queue.slice(0, limit) : queue;
    const task = {
      running: true,
      total: list.length,
      done: 0,
      ok: 0,
      failed: 0,
      skipped: 0,
      disabled: 0,
      startedAt: Date.now(),
      finishedAt: 0,
      current: '',
      error: ''
    };
    this.task = task;

    const run = async () => {
      const attempted = new Set();
      let cursor = 0;
      const workers = Array.from({ length: Math.max(1, Math.min(16, Number(concurrency) || 8)) }, async () => {
        while (cursor < list.length) {
          const url = list[cursor++];
          task.current = url;
          const result = await this.probeStream(url, {
            timeout,
            allowPrivate: this.allowPrivate
          });
          this.state.probes[url] = { ...result, ts: Date.now() };
          const chId = urlChannel.get(url);
          if (chId) attempted.add(chId);
          task.done += 1;
          if (result.ok === true) task.ok += 1;
          else if (result.ok === false) task.failed += 1;
          else task.skipped += 1;
        }
      });
      await Promise.all(workers);

      // 频道级连续失败计数与自动停用。
      for (const ch of this.state.channels) {
        if (!attempted.has(ch.id)) continue;
        const probeable = ch.streams.filter((s) => isProbeable(s.url));
        if (!probeable.length) continue;
        const results = probeable
          .map((s) => this.state.probes[s.url])
          .filter(Boolean);
        const hasSuccess = results.some((r) => r.ok === true);
        const hasNetworkFailure = results.some(countsAsFailure);
        const now = Date.now();

        if (hasSuccess) {
          ch.failStreak = 0;
          ch.lastError = '';
        } else if (hasNetworkFailure) {
          ch.failStreak = (Number(ch.failStreak) || 0) + 1;
          const worst = results.find((r) => countsAsFailure(r));
          ch.lastError = worst?.error || '探测失败';
          ch.lastProbeAt = now;
          if (
            threshold > 0 &&
            ch.enabled !== false &&
            ch.failStreak >= threshold
          ) {
            applyEnabledState(ch, false, {
              reason: ENABLED_REASONS.PATROL,
              by: 'radio-probe',
              at: now
            });
            task.disabled += 1;
          }
        }
      }

      task.running = false;
      task.finishedAt = Date.now();
      task.current = '';
      // 清理已删除线路的旧探测缓存。
      const live = new Set();
      for (const ch of this.state.channels) for (const st of ch.streams) live.add(st.url);
      for (const u of Object.keys(this.state.probes)) {
        if (!live.has(u)) delete this.state.probes[u];
      }
      await this.save();
      this.logger?.info?.('电台探测完成', {
        total: task.total,
        ok: task.ok,
        failed: task.failed,
        disabled: task.disabled
      });
    };

    if (background) {
      run().catch((err) => {
        task.running = false;
        task.error = String(err.message || err);
      });
      return { started: true, ...task };
    }
    await run();
    return { ...task };
  }

  // ---------------- 出口 ----------------

  /** 导出前的频道集合：默认只含启用频道；all=1 时包含已停用并显式标注。 */
  exportChannels({ group = '', sourceId = '', q = '', includeDisabled = false } = {}) {
    return this.queryChannels({
      group,
      sourceId,
      q,
      enabled: includeDisabled ? '' : 'true',
      page: 1,
      pageSize: 500
    }).items;
  }

  /** 单条线路的展示状态。 */
  lineStatus(ch, stream) {
    if (ch.enabled === false) return 'disabled';
    const p = this.state.probes[stream.url];
    if (p?.ok === true) return 'ok';
    if (p?.ok === false && p.kind !== 'private' && !p.skipped) return 'failed';
    return 'unknown';
  }

  /** 选择播放线路：优先探测成功且 TTFB 最低的；都没测过就取第一条。 */
  bestStream(ch) {
    const ranked = ch.streams
      .map((stream, index) => ({ stream, index, p: this.state.probes[stream.url] || null }))
      .sort((a, b) => {
        const rank = (x) => (x.p?.ok === true ? 0 : x.p?.ok === false ? 2 : 1);
        if (rank(a) !== rank(b)) return rank(a) - rank(b);
        const ta = Number(a.p?.ttfb);
        const tb = Number(b.p?.ttfb);
        return (Number.isFinite(ta) ? ta : 1e9) - (Number.isFinite(tb) ? tb : 1e9);
      });
    return ranked[0] || null;
  }

  /** /radio/play/<id> 的跳转目标；未知 id 404、已停用 403 由路由转成错误码。 */
  playStream(id, { index = -1 } = {}) {
    const ch = this.findChannel(id);
    if (!ch) {
      const err = new Error(`电台不存在：${id}`);
      err.code = 'RADIO_NOT_FOUND';
      err.statusCode = 404;
      throw err;
    }
    if (ch.enabled === false) {
      const err = new Error(`电台已停用：${ch.name}`);
      err.code = 'RADIO_DISABLED';
      err.statusCode = 403;
      throw err;
    }
    if (!ch.streams.length) {
      const err = new Error(`电台没有可用线路：${ch.name}`);
      err.code = 'RADIO_NO_STREAM';
      err.statusCode = 404;
      throw err;
    }
    let picked;
    if (Number.isInteger(index) && index >= 0 && index < ch.streams.length) {
      picked = { stream: ch.streams[index], index };
    } else {
      picked = this.bestStream(ch);
    }
    return {
      id: ch.id,
      name: ch.name,
      url: picked.stream.url,
      protocol: picked.stream.protocol,
      index: picked.index
    };
  }

  /**
   * 生成 M3U。失败/停用在 EXTINF 上用 radio-status 机器可读标注，
   * 同时在标题后追加中文后缀，方便不识别自定义属性的播放器用户看到。
   */
  buildM3u(opts = {}) {
    const channels = this.exportChannels(opts);
    const usePlay = opts.via === 'play' && opts.baseUrl;
    const out = ['#EXTM3U'];
    channels.forEach((ch) => {
      ch.streams.forEach((st, i) => {
        const status = this.lineStatus(ch, st);
        const p = this.state.probes[st.url];
        const title = displayTitle(ch.name, status);
        const attrs = [
          `group-title="${escAttr(ch.group)}"`,
          `tvg-name="${escAttr(ch.name)}"`
        ];
        if (ch.logo) attrs.push(`tvg-logo="${escAttr(ch.logo)}"`);
        attrs.push(`radio-status="${status}"`);
        if (status === 'failed' && p?.error) {
          attrs.push(`radio-error="${escAttr(String(p.error).slice(0, 160))}"`);
        }
        out.push(`#EXTINF:-1 ${attrs.join(' ')},${title}`);
        out.push(this.streamUrl(ch, st, i, usePlay, opts.baseUrl, opts.token));
      });
    });
    return out.join('\n') + '\n';
  }

  /** 生成 TXT（DIYP/TVBox 口径）：分组,#genre# 与 名称,地址。 */
  buildTxt(opts = {}) {
    const channels = this.exportChannels(opts);
    const usePlay = opts.via === 'play' && opts.baseUrl;
    const blocks = [];
    for (const group of groupItems(channels)) {
      const lines = [`${group.group},#genre#`];
      group.items.forEach((ch) => {
        ch.streams.forEach((st, i) => {
          const status = this.lineStatus(ch, st);
          lines.push(`${displayTitle(ch.name, status)},${this.streamUrl(ch, st, i, usePlay, opts.baseUrl, opts.token)}`);
        });
      });
      if (lines.length > 1) blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n') + (blocks.length ? '\n' : '');
  }

  streamUrl(ch, st, index, usePlay, baseUrl, token) {
    if (!usePlay) return st.url;
    const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/radio/play/${encodeURIComponent(ch.id)}?s=${index}`;
    return token ? `${url}&token=${encodeURIComponent(token)}` : url;
  }

  // ---------------- 视图聚合 ----------------

  channelView(ch) {
    const streams = ch.streams.map((st) => ({
      url: st.url,
      protocol: st.protocol,
      sourceId: st.sourceId || '',
      addedAt: st.addedAt || 0,
      probe: this.state.probes[st.url] || null
    }));
    const status = this.channelStatus({ ...ch, streams });
    const best = this.bestStream({ ...ch, streams });
    const lastProbeAt = streams.reduce((m, s) => Math.max(m, Number(s.probe?.ts) || 0), 0);
    return {
      id: ch.id,
      name: ch.name,
      group: ch.group,
      logo: ch.logo,
      streams,
      sourceIds: [...(ch.sourceIds || [])],
      enabled: ch.enabled !== false,
      reason: ch.reason || '',
      by: ch.by || '',
      at: Number(ch.at) || 0,
      failStreak: Number(ch.failStreak) || 0,
      lastProbeAt,
      lastError: ch.lastError || '',
      status,
      streamCount: streams.length,
      best: best?.stream?.url
        ? { url: best.stream.url, protocol: best.stream.protocol, probe: best.p }
        : null
    };
  }

  /** ok=至少一条线路成功；failed=可探测线路都明确失败；disabled=停用；其余 unknown。 */
  channelStatus(ch) {
    if (ch.enabled === false) return 'disabled';
    const probeable = ch.streams.filter((s) => isProbeable(s.url));
    if (!probeable.length) return 'unknown';
    const checked = probeable
      .map((s) => this.state.probes[s.url])
      .filter((p) => p && p.ok !== null && p.ok !== undefined);
    if (!checked.length) return 'unknown';
    if (checked.some((p) => p.ok === true)) return 'ok';
    if (checked.every((p) => p.ok === false && p.kind !== 'private')) return 'failed';
    return 'unknown';
  }
}

const RADIO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function ttlFor(probe) {
  return probe.ok === true ? PROBE_TTL_OK : PROBE_TTL_FAIL;
}

function displayTitle(name, status) {
  if (status === 'failed') return `${name}（探测失败）`;
  if (status === 'disabled') return `${name}（已停用）`;
  return name;
}

function escAttr(v) {
  return String(v ?? '')
    .replace(/[\r\n\t]/g, ' ')
    .replace(/"/g, '&quot;');
}

function manualSource() {
  const now = Date.now();
  return {
    id: MANUAL_SOURCE_ID,
    name: '手动添加',
    kind: 'manual',
    url: '',
    builtin: true,
    addedAt: now,
    lastImportAt: 0,
    lastError: '',
    lastSummary: null
  };
}

function hash8(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 8);
}

function textSourceId(text) {
  return `rdo-src-text-${hash8(text)}`;
}

function guessSourceName(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(base).replace(/\.(m3u8?|txt)$/i, '') || u.hostname;
  } catch {
    return '电台订阅';
  }
}
