/**
 * IPTV 源管理：拉列表 → 解析 → 存 → 测速 → 排序输出。
 *
 * 和源仓库的区别：这里不做任何「转换」。直播列表就是 txt/m3u 两种文本，
 * 壳子和播放器认的就是这两个，转成 T4 反而多一跳、还丢分组和台标。
 * 这一层只干三件事：把多个上游合成一份、按实测速度排序、给出稳定地址。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from '../core/atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { parsePlaylist, groupItems, normalizeStreamUrl } from './parse.js';
import { buildCatchupUrl, canBuildCatchup } from './catchup.js';
import { probeStream, compareProbe, isFfmpegUrl } from './probe.js';
import { fetchText } from '../core/safe-fetch.js';
import { conditionalHeaders, contentHash, isNotModified } from '../core/http-cache.js';
import { noteRefresh, refreshSummary } from '../core/refresh-history.js';
import { EpgManager } from './epg.js';
import {
  categoryOf,
  findDuplicatePairs,
  pairKey
} from './name-sim.js';
import { buildHlsProxyUrl } from './hls-proxy.js';

const DEFAULT_PROXY_CONFIG = {
  // direct=直连；rewrite=仅列表重写（默认）；full=列表+分片全代理
  mode: 'rewrite',
  // 分片短 TTL 缓存默认关闭；开启后的内存上界见 getProxyConfig() 与交付报告
  segmentCache: false,
  cacheTtlMs: 15_000,
  cacheMaxBytes: 64 * 1024 * 1024,
  cacheMaxEntries: 256,
  maxSegmentBytes: 32 * 1024 * 1024,
  maxPlaylistBytes: 4 * 1024 * 1024,
  timeoutMs: 30_000,
  maxConcurrency: 8,
  signTtlMs: 7 * 24 * 3600 * 1000
};

const DEFAULT_DEDUPE = {
  // 高置信（同名归一一致/强包含）是否在批量刷新后自动落库合并。
  // 模糊命中永远只进待确认；所有合并可拆分。
  autoApply: true,
  thresholds: {
    auto: 0.9,
    confirmMin: 0.7,
    autoContainCoverage: 0.6,
    autoContainExtraLen: 4
  },
  ignored: {}, // pairKey -> { at }
  merges: {},  // 被合并频道 key -> { into, at, reason, score, name, group }
  aliases: {}   // 保留方 key -> [{ key, name, at, reason, score }]
};

const CHANNEL_LABELS = {
  central: '央视',
  satellite: '卫视',
  local: '地方',
  hkmo: '港澳台',
  other: '其他'
};

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function normalizeDedupe(d) {
  return {
    autoApply: d?.autoApply !== false,
    thresholds: { ...DEFAULT_DEDUPE.thresholds, ...(isPlainObject(d?.thresholds) ? d.thresholds : {}) },
    ignored: isPlainObject(d?.ignored) ? d.ignored : {},
    merges: isPlainObject(d?.merges) ? d.merges : {},
    aliases: isPlainObject(d?.aliases) ? d.aliases : {}
  };
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const PROBE_TTL = 6 * 3600 * 1000; // 6 小时内同一条线路不重复测

export class IptvManager {
  constructor({ configDir = 'config', logger = null, fetch = fetchText, allowPrivate = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    // 只给测试注入；生产固定走带 SSRF 校验的 fetchText
    this.fetch = fetch;
    // 本机/局域网订阅（自建 IPTV txt/m3u）必须靠显式开关放行：
    // 生产装配在 src/index.js 把 config.allowPrivate / server.allowPrivate 透传进来，
    // 默认 null → 一律按「不放行」走，SSRF 拦截保持原样。
    this.allowPrivate = allowPrivate === true || allowPrivate === false ? allowPrivate : null;
    this.file = path.join(configDir, 'iptv.json');
    this.state = {
      version: 2, sources: [], probes: {}, overrides: {},
      proxy: { ...DEFAULT_PROXY_CONFIG },
      dedupe: {
        ...DEFAULT_DEDUPE,
        thresholds: { ...DEFAULT_DEDUPE.thresholds },
        ignored: {}, merges: {}, aliases: {}
      },
      proxySecret: crypto.randomBytes(32).toString('hex')
    };
    this.task = null; // 后台测速任务
    this.syncing = new Map();
    // EPG 与本机订阅同一把尺子：显式开关直传，避免各自去猜配置
    this.epg = new EpgManager({ configDir, logger, allowPrivate: this.allowPrivate });
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.state = {
        version: data.version || 2,
        sources: Array.isArray(data.sources) ? data.sources : [],
        probes: data.probes && typeof data.probes === 'object' ? data.probes : {},
        overrides: data.overrides && typeof data.overrides === 'object' ? data.overrides : {},
        proxy: { ...DEFAULT_PROXY_CONFIG, ...(data.proxy && typeof data.proxy === 'object' ? data.proxy : {}) },
        dedupe: normalizeDedupe(data.dedupe),
        proxySecret: typeof data.proxySecret === 'string' && data.proxySecret.length >= 16
          ? data.proxySecret
          : crypto.randomBytes(32).toString('hex')
      };
    } catch {
      this.state = {
        version: 2, sources: [], probes: {}, overrides: {},
        proxy: { ...DEFAULT_PROXY_CONFIG },
        dedupe: normalizeDedupe(null),
        proxySecret: crypto.randomBytes(32).toString('hex')
      };
    }
    await this.migrate();
    await this.epg.load();
    return this;
  }

  /** 老数据自愈：早期解析把 "xxx.m3u8?" 的裸问号留下了，会让同一线路算成两条 */
  async migrate() {
    let dirty = false;
    if (!this.state.overrides || typeof this.state.overrides !== 'object') {
      this.state.overrides = {};
      dirty = true;
    }
    // 新增的代理/去重配置：缺字段补默认；非法值回退，不让坏 JSON 卡住启动。
    const proxy = this.state.proxy;
    if (!proxy || typeof proxy !== 'object' || proxy.mode === undefined) {
      this.state.proxy = { ...DEFAULT_PROXY_CONFIG };
      dirty = true;
    } else {
      if (!['direct', 'rewrite', 'full'].includes(proxy.mode)) { proxy.mode = DEFAULT_PROXY_CONFIG.mode; dirty = true; }
      for (const [k, v] of Object.entries(DEFAULT_PROXY_CONFIG)) {
        if (k === 'mode') continue;
        if (typeof v === 'boolean') {
          if (typeof proxy[k] !== 'boolean') { proxy[k] = v; dirty = true; }
        } else if (!Number.isFinite(Number(proxy[k]))) {
          proxy[k] = v; dirty = true;
        } else proxy[k] = Number(proxy[k]);
      }
    }
    const dedupe = this.state.dedupe;
    if (!dedupe || typeof dedupe !== 'object' || !dedupe.merges) {
      this.state.dedupe = normalizeDedupe(null);
      dirty = true;
    } else {
      const thresholds = { ...DEFAULT_DEDUPE.thresholds, ...(dedupe.thresholds || {}) };
      for (const [k, v] of Object.entries(DEFAULT_DEDUPE.thresholds)) {
        if (!Number.isFinite(Number(thresholds[k]))) thresholds[k] = v;
        else thresholds[k] = Number(thresholds[k]);
      }
      dedupe.thresholds = thresholds;
      for (const k of ['ignored', 'merges', 'aliases']) {
        if (!dedupe[k] || typeof dedupe[k] !== 'object' || Array.isArray(dedupe[k])) {
          dedupe[k] = {}; dirty = true;
        }
      }
      if (typeof dedupe.autoApply !== 'boolean') { dedupe.autoApply = true; dirty = true; }
    }
    if (!this.state.proxySecret || this.state.proxySecret.length < 16) {
      this.state.proxySecret = crypto.randomBytes(32).toString('hex');
      dirty = true;
    }
    for (const s of this.state.sources) {
      for (const it of s.items || []) {
        const fixed = normalizeStreamUrl(it.url);
        if (fixed && fixed !== it.url) {
          it.url = fixed;
          dirty = true;
        }
      }
    }
    if (dirty) {
      // 探针结果按 url 存，url 变了旧键就没用了
      const alive = new Set(this.state.sources.flatMap((s) => (s.items || []).map((i) => i.url)));
      for (const k of Object.keys(this.state.probes)) if (!alive.has(k)) delete this.state.probes[k];
      await this.save().catch(() => {});
    }
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  // ---------------- 源 ----------------

  listSources() {
    return this.state.sources.map((s) => this.sourceSummary(s));
  }

  sourceSummary(s) {
    const items = s.items || [];
    const names = new Set(items.map((i) => `${i.group}\u0000${i.name}`));
    const urls = items.map((i) => i.url);
    let ok = 0;
    let sum = 0;
    let best = null;
    for (const u of urls) {
      const p = this.state.probes[u];
      if (p?.ok) {
        ok += 1;
        if (Number.isFinite(p.kbps)) sum += p.kbps;
        if (!best || compareProbe({ probe: p }, { probe: best }) < 0) best = p;
      }
    }
    const speeds = urls.map((u) => this.state.probes[u]).filter((p) => p?.ok && Number.isFinite(p.kbps));
    return {
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: s.enabled !== false,
      kind: s.kind || 'auto',
      lastSync: s.lastSync || '',
      checkedAt: Number(s.checkedAt) || 0,
      error: s.error || '',
      ...refreshSummary(s),
      lines: urls.length,
      channels: names.size,
      probed: urls.filter((u) => this.state.probes[u]).length,
      alive: ok,
      avgKbps: speeds.length ? Math.round(speeds.reduce((a, p) => a + p.kbps, 0) / speeds.length) : null,
      bestKbps: best && Number.isFinite(best.kbps) ? best.kbps : null,
      health: sourceHealth(s, this.state.probes)
    };
  }

  find(id) {
    return this.state.sources.find((s) => s.id === id) || null;
  }

  /** 拉一个上游列表并解析；304 或内容没变时不覆盖现有频道；失败不写库 */
  async fetchUpstream(url, { timeout = 20000, etag = '', lastModified = '' } = {}) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new Error('地址必须是 http(s) 开头');
    // 订阅地址是用户输入，必须和「导入预览」同一把 SSRF 尺子：每一跳都查 DNS，
    // 重定向到 169.254.169.254 / 127.0.0.1 也要拦住。fetchText 自带大小上限。
    const res = await this.fetch(u, {
      headers: { 'User-Agent': UA, Accept: '*/*', ...conditionalHeaders({ etag, lastModified }) },
      timeout,
      maxBytes: 16 * 1024 * 1024,
      acceptHttpErrors: true,
      // 只有显式 allowPrivate===true 才放行私网；null/undefined 交给 fetchText 默认拦截
      ...(this.allowPrivate === true ? { allowPrivate: true } : {})
    });
    if (isNotModified(res)) return { notModified: true };
    if (Number(res.status) !== 200) throw new Error(`上游返回 HTTP ${res.status}`);
    const parsed = parsePlaylist(res.text, { baseUrl: res.url || u });
    if (!parsed.items.length) throw new Error('没解析出频道（不是 m3u，也不是 txt 分组格式）');
    return {
      ...parsed,
      notModified: false,
      hash: contentHash(res.buffer),
      etag: String(res.headers?.get?.('etag') || '').trim(),
      lastModified: String(res.headers?.get?.('last-modified') || '').trim()
    };
  }

  /** 上游把错误页当 200、或临时只给几条时，不能拿它覆盖几百个台。 */
  shrinkGuard(before, after) {
    const oldN = Number(before) || 0;
    const newN = Number(after) || 0;
    if (oldN >= 20 && newN < Math.max(5, Math.floor(oldN * 0.2))) {
      throw new Error(`上游频道数从 ${oldN} 骤减到 ${newN}，已保留旧频道表（可能返回了错误页）`);
    }
  }

  async addSource({ url, name = '', enabled = true } = {}) {
    const parsed = await this.fetchUpstream(url);
    const finalUrl = String(url).trim();
    // 同一地址重复添加就当刷新，别堆一堆一样的
    const exist = this.state.sources.find((s) => s.url === finalUrl);
    const id = exist?.id || `iptv-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const rec = {
      id,
      name: String(name || exist?.name || guessName(finalUrl)).trim(),
      url: finalUrl,
      enabled: enabled !== false,
      kind: parsed.kind,
      lastSync: new Date(now).toISOString(),
      checkedAt: now,
      etag: parsed.etag || '',
      lastModified: parsed.lastModified || '',
      hash: parsed.hash || '',
      error: '',
      errorAt: 0,
      failCount: 0,
      nextRetryAt: 0,
      history: [],
      items: parsed.items
    };
    noteRefresh(rec, { at: now, ok: true, lines: parsed.items.length });
    if (exist) Object.assign(exist, rec);
    else this.state.sources.push(rec);
    await this.save();
    this.logger?.info?.('IPTV 源已入库', { id, name: rec.name, lines: parsed.items.length, kind: parsed.kind });
    return this.sourceSummary(rec);
  }

  async refresh(id) {
    const s = this.find(id);
    if (!s) throw new Error(`IPTV 源不存在：${id}`);
    this.syncing.set(id, true);
    try {
      const parsed = await this.fetchUpstream(s.url, { etag: s.etag, lastModified: s.lastModified });
      const now = Date.now();
      s.lastSync = new Date(now).toISOString();
      s.checkedAt = now;
      s.error = '';
      s.errorAt = 0;
      const unchanged = parsed.notModified || (Boolean(s.hash) && parsed.hash === s.hash);
      if (!parsed.notModified) {
        s.etag = parsed.etag || s.etag || '';
        s.lastModified = parsed.lastModified || s.lastModified || '';
      }
      if (!unchanged) {
        this.shrinkGuard((s.items || []).length, parsed.items.length);
        s.items = parsed.items;
        s.kind = parsed.kind;
        s.hash = parsed.hash || '';
      }
      noteRefresh(s, { at: now, ok: true, unchanged, lines: (s.items || []).length });
      await this.save();
      return { ...this.sourceSummary(s), notModified: unchanged };
    } catch (err) {
      const at = Date.now();
      s.error = String(err.message || err);
      s.errorAt = at;
      noteRefresh(s, { at, ok: false, error: s.error });
      await this.save();
      throw err;
    } finally {
      this.syncing.delete(id);
    }
  }

  async refreshAll() {
    const out = [];
    for (const s of this.state.sources) {
      try {
        out.push(await this.refresh(s.id));
      } catch (err) {
        out.push({ id: s.id, error: String(err.message || err) });
      }
    }
    // 刷新后按阈值自动合并高置信同名/强包含对（模糊对只进待确认）。
    // 任何去重异常都不得影响订阅刷新主结果。
    await this.maybeAutoDedupe();
    return out;
  }

  async remove(id) {
    const idx = this.state.sources.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error(`IPTV 源不存在：${id}`);
    this.state.sources.splice(idx, 1);
    await this.save();
    return { removed: id };
  }

  async setEnabled(id, enabled) {
    const s = this.find(id);
    if (!s) throw new Error(`IPTV 源不存在：${id}`);
    s.enabled = Boolean(enabled);
    await this.save();
    return this.sourceSummary(s);
  }

  // ---------------- HLS 代理配置（V38 #13） ----------------

  /** 代理配置对外视图；密钥本身永不返回（只给 secretSet 布尔）。 */
  getProxyConfig() {
    const p = this.state.proxy || {};
    return {
      mode: ['direct', 'rewrite', 'full'].includes(p.mode) ? p.mode : DEFAULT_PROXY_CONFIG.mode,
      segmentCache: p.segmentCache === true,
      cacheTtlMs: Number(p.cacheTtlMs) || DEFAULT_PROXY_CONFIG.cacheTtlMs,
      cacheMaxBytes: Number(p.cacheMaxBytes) || DEFAULT_PROXY_CONFIG.cacheMaxBytes,
      cacheMaxEntries: Number(p.cacheMaxEntries) || DEFAULT_PROXY_CONFIG.cacheMaxEntries,
      maxSegmentBytes: Number(p.maxSegmentBytes) || DEFAULT_PROXY_CONFIG.maxSegmentBytes,
      maxPlaylistBytes: Number(p.maxPlaylistBytes) || DEFAULT_PROXY_CONFIG.maxPlaylistBytes,
      timeoutMs: Number(p.timeoutMs) || DEFAULT_PROXY_CONFIG.timeoutMs,
      maxConcurrency: Number(p.maxConcurrency) || DEFAULT_PROXY_CONFIG.maxConcurrency,
      signTtlMs: Number(p.signTtlMs) || DEFAULT_PROXY_CONFIG.signTtlMs,
      secretSet: Boolean(this.state.proxySecret)
    };
  }

  getProxySecret() {
    return this.state.proxySecret || '';
  }

  async setProxyConfig(patch = {}) {
    const cur = { ...DEFAULT_PROXY_CONFIG, ...(this.state.proxy || {}) };
    if (patch.mode !== undefined) {
      if (!['direct', 'rewrite', 'full'].includes(patch.mode)) {
        throw new Error('播放代理模式只能是 direct / rewrite / full');
      }
      cur.mode = patch.mode;
    }
    if (patch.segmentCache !== undefined) cur.segmentCache = Boolean(patch.segmentCache);
    const ranges = {
      cacheTtlMs: [1000, 3600_000],
      cacheMaxBytes: [1024 * 1024, 512 * 1024 * 1024],
      cacheMaxEntries: [16, 2000],
      maxSegmentBytes: [1024 * 1024, 256 * 1024 * 1024],
      maxPlaylistBytes: [256 * 1024, 16 * 1024 * 1024],
      timeoutMs: [5000, 120_000],
      maxConcurrency: [1, 32],
      signTtlMs: [3600_000, 30 * 86_400_000]
    };
    for (const [key, [lo, hi]] of Object.entries(ranges)) {
      if (patch[key] === undefined || patch[key] === null || patch[key] === '') continue;
      const n = Number(patch[key]);
      if (!Number.isFinite(n)) throw new Error(`${key} 必须是数字`);
      cur[key] = Math.min(hi, Math.max(lo, Math.floor(n)));
    }
    this.state.proxy = cur;
    await this.save();
    return this.getProxyConfig();
  }

  // ---------------- 频道模糊去重（V38 #19） ----------------

  getDedupeConfig() {
    const d = this.state.dedupe || {};
    return {
      autoApply: d.autoApply !== false,
      thresholds: { ...DEFAULT_DEDUPE.thresholds, ...(d.thresholds || {}) },
      ignored: Object.keys(d.ignored || {}).length,
      merges: Object.keys(d.merges || {}).length
    };
  }

  async setDedupeConfig(patch = {}) {
    const d = this.ensureDedupe();
    if (patch.autoApply !== undefined) d.autoApply = Boolean(patch.autoApply);
    if (patch.thresholds && typeof patch.thresholds === 'object') {
      const ranges = {
        auto: [0.5, 0.99],
        confirmMin: [0.3, 0.95],
        autoContainCoverage: [0.3, 0.95],
        autoContainExtraLen: [1, 12]
      };
      for (const [k, [lo, hi]] of Object.entries(ranges)) {
        if (patch.thresholds[k] === undefined) continue;
        const n = Number(patch.thresholds[k]);
        if (!Number.isFinite(n)) throw new Error(`阈值 ${k} 必须是数字`);
        d.thresholds[k] = Math.min(hi, Math.max(lo, n));
      }
    }
    await this.save();
    return this.getDedupeConfig();
  }

  /** 解析合并链的最终保留频道；带环保护，防止脏数据死循环。 */
  mergeRoot(key) {
    let cur = String(key || '');
    const seen = new Set();
    for (let i = 0; i < 32 && cur && !seen.has(cur); i += 1) {
      seen.add(cur);
      const next = this.state.dedupe?.merges?.[cur]?.into;
      if (!next) break;
      cur = next;
    }
    return cur;
  }

  ensureDedupe() {
    if (!this.state.dedupe || typeof this.state.dedupe !== 'object') {
      this.state.dedupe = {
        autoApply: true,
        thresholds: { ...DEFAULT_DEDUPE.thresholds },
        ignored: {}, merges: {}, aliases: {}
      };
    }
    const d = this.state.dedupe;
    d.thresholds = { ...DEFAULT_DEDUPE.thresholds, ...(d.thresholds || {}) };
    for (const k of ['ignored', 'merges', 'aliases']) {
      if (!d[k] || typeof d[k] !== 'object' || Array.isArray(d[k])) d[k] = {};
    }
    if (typeof d.autoApply !== 'boolean') d.autoApply = true;
    return d;
  }

  /** 扫描同分类疑似重复；只返回建议，不写合并状态。 */
  analyzeDedupe(opts = {}) {
    const d = this.ensureDedupe();
    // 已合并的频道线路会被归并到保留方，这里只扫当前有效频道（含手动隐藏的）。
    const channels = this.channels({ includeHidden: true });
    const thresholds = { ...d.thresholds, ...(opts.thresholds || {}) };
    const result = findDuplicatePairs(channels, {
      category: opts.category || '',
      group: opts.group || '',
      ...thresholds,
      ignored: d.ignored,
      mergedKeys: new Set(Object.keys(d.merges)),
      limit: opts.limit || 500
    });
    return {
      ...result,
      categoryLabels: CHANNEL_LABELS,
      autoApply: d.autoApply
    };
  }

  /** 已合并频道清单（管理台「已合并/可拆分」）。 */
  mergedList() {
    const d = this.ensureDedupe();
    const nameOf = new Map(
      this.channels({ includeHidden: true, includeMerged: true }).map((c) => [c.key, c])
    );
    return Object.entries(d.merges).map(([key, rec]) => ({
      key,
      name: rec.name || key,
      group: rec.group || '',
      into: rec.into,
      targetName: nameOf.get(rec.into)?.name || rec.into,
      at: rec.at || 0,
      reason: rec.reason || 'manual',
      score: rec.score == null ? null : rec.score,
      lineCount: this.countLinesForKey(key)
    }));
  }

  countLinesForKey(key) {
    const sha = String(key || '');
    let n = 0;
    for (const s of this.state.sources) {
      for (const it of s.items || []) {
        if (channelKey(it.name) === sha) n += 1;
      }
    }
    return n;
  }

  /**
   * 合并：不删任何原始线路/频道，只在 dedupe.merges 写指向关系，
   * 保留方 aliases 记录曾用名；拆分时按 key 还原。
   */
  async mergeChannels(sourceKey, targetKey, opts = {}) {
    const src = String(sourceKey || '').trim();
    const tgt = String(targetKey || '').trim();
    if (!src || !tgt) throw new Error('缺少合并双方的频道 key');
    const d = this.ensureDedupe();
    const all = this.channels({ includeHidden: true, includeMerged: true });
    const srcCh = all.find((c) => c.key === src);
    const root = this.mergeRoot(tgt);
    const tgtCh = all.find((c) => c.key === root);
    if (!srcCh) throw new Error(`待合并频道不存在或已被删除：${src}`);
    if (!tgtCh) throw new Error(`保留频道不存在或已被删除：${tgt}`);
    if (src === root) throw new Error('不能把频道合并到它自己');

    const now = Date.now();
    // 若源之前合并到别处，先从旧保留方的别名里摘掉，避免一条别名挂两个目标。
    const old = d.merges[src];
    if (old && old.into !== root) this.removeAlias(old.into, src);

    d.merges[src] = {
      into: root,
      at: now,
      reason: opts.reason || 'manual',
      score: opts.score == null ? null : Number(opts.score),
      name: srcCh.name,
      group: srcCh.group || ''
    };
    if (!Array.isArray(d.aliases[root])) d.aliases[root] = [];
    if (!d.aliases[root].some((a) => a.key === src)) {
      d.aliases[root].push({
        key: src, name: srcCh.name, at: now,
        reason: opts.reason || 'manual', score: opts.score == null ? null : Number(opts.score)
      });
    }
    delete d.ignored[pairKey(src, root)];
    if (opts.save !== false) await this.save();
    return {
      source: src, target: root,
      name: srcCh.name, targetName: tgtCh.name,
      aliases: d.aliases[root].map((a) => ({ ...a }))
    };
  }

  removeAlias(rootKey, sourceKey) {
    const list = this.state.dedupe?.aliases?.[rootKey];
    if (!Array.isArray(list)) return;
    const idx = list.findIndex((a) => a.key === sourceKey);
    if (idx >= 0) list.splice(idx, 1);
  }

  /** 拆分单个被合并频道；保留方别名同步移除。 */
  async unmerge(key, opts = {}) {
    const k = String(key || '').trim();
    const d = this.ensureDedupe();
    const rec = d.merges[k];
    if (!rec) throw new Error('这个频道没有处于合并状态');
    delete d.merges[k];
    this.removeAlias(rec.into, k);
    if (opts.save !== false) await this.save();
    return { key: k, into: rec.into, name: rec.name };
  }

  /** 一键拆分某个保留方名下的全部别名。 */
  async unmergeTarget(rootKey, opts = {}) {
    const root = String(rootKey || '').trim();
    const d = this.ensureDedupe();
    const keys = (d.aliases[root] || []).map((a) => a.key);
    for (const k of keys) {
      delete d.merges[k];
      this.removeAlias(root, k);
    }
    if (opts.save !== false) await this.save();
    return { target: root, split: keys.length, keys };
  }

  /** 忽略一对疑似重复（批量确认「不是重复」）。 */
  async ignorePair(a, b, opts = {}) {
    const d = this.ensureDedupe();
    const key = pairKey(a, b);
    d.ignored[key] = { at: Date.now(), reason: opts.reason || 'manual' };
    if (opts.save !== false) await this.save();
    return { pairKey: key, ignored: true };
  }

  /**
   * 批量处理疑似对。action=merge 时默认保留线路更多的一方；
   * action=ignore 时写入忽略表。单条失败收集到 errors，不影响其它条。
   */
  async applyDedupePairs(pairs, action = 'merge') {
    const list = Array.isArray(pairs) ? pairs : [];
    const d = this.ensureDedupe();
    const channels = this.channels({ includeHidden: true, includeMerged: true });
    const byKey = new Map(channels.map((c) => [c.key, c]));
    const merged = [];
    const ignored = [];
    const errors = [];
    for (const p of list) {
      // analyzeDedupe 的对是 {a:{key},b:{key}}；也兼容直接传字符串 key 的批量接口。
      const rawA = p.a ?? p.sourceKey ?? p.keyA ?? '';
      const rawB = p.b ?? p.targetKey ?? p.keyB ?? '';
      const a = typeof rawA === 'object' && rawA ? String(rawA.key || '') : String(rawA);
      const b = typeof rawB === 'object' && rawB ? String(rawB.key || '') : String(rawB);
      if (!a || !b) { errors.push({ pair: p, error: '缺少 a/b 频道 key' }); continue; }
      try {
        if (action === 'ignore') {
          await this.ignorePair(a, b, { save: false });
          ignored.push(pairKey(a, b));
        } else {
          const ca = byKey.get(a);
          const cb = byKey.get(b);
          const aLines = Array.isArray(ca?.lines) ? ca.lines.length : Number(ca?.lines) || 0;
          const bLines = Array.isArray(cb?.lines) ? cb.lines.length : Number(cb?.lines) || 0;
          // 线路多的一方作为保留目标；相同则保留 a。
          const [drop, keep] = aLines >= bLines ? [b, a] : [a, b];
          const r = await this.mergeChannels(drop, keep, {
            reason: 'batch', score: p.score ?? null, save: false
          });
          merged.push(r);
        }
      } catch (err) {
        errors.push({ a, b, error: String(err?.message || err) });
      }
    }
    if (merged.length || ignored.length) await this.save();
    return { action, merged, ignored, errors, count: merged.length + ignored.length };
  }

  /** 一键合并全部高置信对（模糊对不会被这里选中）。 */
  async applyAutoDedupe() {
    const scan = this.analyzeDedupe();
    const result = await this.applyDedupePairs(scan.auto, 'merge');
    return { ...result, scanned: scan.scanned, autoCandidates: scan.auto.length };
  }

  /** 批量刷新成功后的自动落库钩子；开关关闭或无高置信对时不写盘。 */
  async maybeAutoDedupe() {
    if (this.state.dedupe?.autoApply === false) return { skipped: true };
    try {
      const r = await this.applyAutoDedupe();
      return r;
    } catch (err) {
      this.logger?.warn?.('自动频道去重失败，不影响刷新结果', { err: String(err?.message || err) });
      return { skipped: true, error: String(err?.message || err) };
    }
  }

  /** 频道名 → 分类（管理台/接口复用同一套口径）。 */
  categoryOf(group) {
    return categoryOf(group);
  }

  // ---------------- 频道 ----------------

  /**
   * 人工编排：改名、改分组、换台标、置顶、隐藏。
   * 只改展示层，不碰上游 items，所以重拉列表不会把人工结果冲掉。
   */
  async overrideChannel(key, patch = {}) {
    const k = String(key || '').trim();
    if (!k) throw new Error('缺少频道 key');
    const current = this.channels({ includeHidden: true, includeMerged: true }).find((c) => c.key === k);
    if (!current) throw new Error(`频道不存在：${k}`);
    const cur = this.state.overrides?.[k] || {};
    const next = { ...cur };
    const rawName = current.name;

    if (patch.name !== undefined) {
      const v = String(patch.name || '').trim();
      if (!v) delete next.name;
      else {
        if (v.length > 80) throw new Error('频道名最长 80 个字符');
        if (normKey(v) !== normKey(rawName)) {
          const clash = this.channels({ includeHidden: true, includeMerged: true }).find((c) => c.key !== k && normKey(c.name) === normKey(v));
          if (clash) throw new Error(`已经有同名频道：${clash.name}`);
        }
        next.name = v;
      }
    }
    if (patch.group !== undefined) {
      const v = cleanGroup(patch.group);
      if (!v) delete next.group;
      else next.group = v;
    }
    if (patch.logo !== undefined) {
      const v = cleanLogo(patch.logo);
      if (!v) delete next.logo;
      else next.logo = v;
    }
    if (patch.order !== undefined) {
      const n = cleanOrder(patch.order);
      if (!n) {
        delete next.order;
        // 单条「取消置顶」同时退出拖拽序：否则 order 没了 manual 还在，
        // 下次拖拽会把这条当成普通频道重新编号，状态看起来像没清干净。
        delete next.manual;
      } else {
        next.order = n;
        // 单条「置顶」优先于拖拽序，避免同一行既显示置顶又参与普通拖拽。
        delete next.manual;
      }
    }
    if (patch.hidden !== undefined) {
      if (patch.hidden) next.hidden = true;
      else delete next.hidden;
    }
    if (patch.epgId !== undefined) {
      const v = String(patch.epgId || '').trim();
      if (!v) delete next.epgId;
      else {
        if (v.length > 200) throw new Error('EPG 频道 ID 最长 200 个字符');
        if (/[\u0000-\u001f]/.test(v)) throw new Error('EPG 频道 ID 含非法字符');
        next.epgId = v;
      }
    }
    if (patch.proxyMode !== undefined) {
      const v = String(patch.proxyMode || '').trim();
      if (!v) delete next.proxyMode;
      else {
        if (!['direct', 'rewrite', 'full'].includes(v)) {
          throw new Error('播放代理模式只能是 direct / rewrite / full');
        }
        next.proxyMode = v;
      }
    }

    if (!Object.keys(next).length) delete this.state.overrides[k];
    else this.state.overrides[k] = next;
    await this.save();
    const channel = this.channels({ includeHidden: true }).find((c) => c.key === k) || null;
    return { key: k, channel, override: this.state.overrides[k] || null };
  }

  /**
   * 批量编排：只支持分组、台标、隐藏、置顶/取消置顶、恢复默认。
   * 改名不批量做——同一名字套给多个台没有意义，也容易撞名。
   * 先校验所有 key 都存在，再一次性写入，避免半成功。
   */
  async overrideChannels(keys, patch = {}) {
    const list = [...new Set((Array.isArray(keys) ? keys : []).map((k) => String(k || '').trim()).filter(Boolean))];
    if (!list.length) throw new Error('缺少频道 key');
    if (list.length > 5000) throw new Error('一次最多编排 5000 个频道');
    const all = this.channels({ includeHidden: true });
    const byKey = new Map(all.map((c) => [c.key, c]));
    const missing = list.filter((k) => !byKey.has(k));
    if (missing.length) {
      const head = missing.slice(0, 3).join('、');
      throw new Error(`频道不存在：${head}${missing.length > 3 ? ` 等 ${missing.length} 个` : ''}`);
    }
    if (patch.name !== undefined) throw new Error('批量编排不支持改名，请逐条编辑');
    if (patch.order !== undefined) throw new Error('批量排序只支持置顶/取消置顶');

    const action = String(patch.action || '').trim();
    if (action && !['reset', 'top', 'untop'].includes(action)) throw new Error(`未知批量动作：${action}`);
    if (action === 'reset') {
      let cleared = 0;
      for (const k of list) {
        if (this.state.overrides?.[k]) {
          delete this.state.overrides[k];
          cleared += 1;
        }
      }
      if (cleared) await this.save();
      return { action, keys: list, updated: 0, cleared };
    }

    const hasGroup = patch.group !== undefined;
    const hasLogo = patch.logo !== undefined;
    const hasHidden = patch.hidden !== undefined;
    if (!action && !hasGroup && !hasLogo && !hasHidden) throw new Error('没有要执行的批量操作');
    const group = hasGroup ? cleanGroup(patch.group) : '';
    const logo = hasLogo ? cleanLogo(patch.logo) : '';
    if (hasHidden && typeof patch.hidden !== 'boolean') throw new Error('hidden 必须是 true/false');

    // 置顶按当前列表顺序编号，选了哪些就 1..N，保持用户眼前顺序。
    // 已置顶但没选中的频道整体顺延，避免与 1..N 撞号后靠测速决定谁在前。
    const seq = new Map();
    let rest = [];
    if (action === 'top') {
      const picked = new Set(list);
      list
        .map((k) => byKey.get(k))
        .sort((a, b) => (a.order || 9999) - (b.order || 9999) || compareChannel(a, b))
        .forEach((c, i) => seq.set(c.key, i + 1));
      rest = all
        .filter((c) => c.order && !picked.has(c.key))
        .sort((a, b) => (a.order || 9999) - (b.order || 9999) || compareChannel(a, b));
      rest.forEach((c, i) => seq.set(c.key, list.length + i + 1));
    }

    let updated = 0;
    for (const k of list) {
      const next = { ...(this.state.overrides?.[k] || {}) };
      if (action === 'untop') {
        delete next.order;
        delete next.manual;
      }
      if (action === 'top') {
        next.order = seq.get(k);
        delete next.manual;
      }
      if (hasGroup) {
        if (group) next.group = group;
        else delete next.group;
      }
      if (hasLogo) {
        if (logo) next.logo = logo;
        else delete next.logo;
      }
      if (hasHidden) {
        if (patch.hidden) next.hidden = true;
        else delete next.hidden;
      }
      if (!Object.keys(next).length) delete this.state.overrides[k];
      else this.state.overrides[k] = next;
      updated += 1;
    }
    if (rest.length) {
      for (const c of rest) {
        this.state.overrides[c.key] = { ...(this.state.overrides?.[c.key] || {}), order: seq.get(c.key) };
      }
    }
    await this.save();
    return { action: action || 'patch', keys: list, updated, cleared: 0, reordered: rest.length };
  }

  /**
   * 拖拽排序：把 key 放到 beforeKey 前面，beforeKey 为空表示放到末尾。
   * 置顶频道不参与普通拖拽（它们有独立的置顶序），但会保留在最前面；
   * 第一次拖动会把所有非置顶频道按当前顺序固化成 manual 序，之后以手动序为准。
   */
  async moveChannel(key, beforeKey = '') {
    const k = String(key || '').trim();
    const before = String(beforeKey || '').trim();
    if (!k) throw new Error('缺少频道 key');
    const all = this.channels({ includeHidden: true, includeMerged: true });
    const byKey = new Map(all.map((c) => [c.key, c]));
    const src = byKey.get(k);
    if (!src) throw new Error(`频道不存在：${k}`);
    if (src.order && !src.manual) throw new Error('置顶频道不参与拖拽，请先取消置顶');
    if (before === k) throw new Error('不能拖到自己前面');
    const target = before ? byKey.get(before) : null;
    if (before && !target) throw new Error(`目标频道不存在：${before}`);
    if (target?.order && !target.manual) throw new Error('不能拖到置顶频道前面，请先取消置顶');

    const movable = all.filter((c) => !(c.order && !c.manual));
    const from = movable.findIndex((c) => c.key === k);
    if (from < 0) throw new Error('频道不在可排序列表里');
    // 已经在这个位置：不写盘，也不把整张表无意义地重新编号。
    if ((before && movable[from + 1]?.key === before) || (!before && from === movable.length - 1)) {
      return { action: 'move', key: k, name: src.name, beforeKey: before, moved: false, from, to: from, updated: 0 };
    }

    const next = movable.filter((c) => c.key !== k);
    const to = before ? next.findIndex((c) => c.key === before) : next.length;
    if (to < 0) throw new Error(`目标频道不存在：${before}`);
    next.splice(to, 0, src);

    // 置顶序 1..N 不动，手动态接在它后面，避免两套排序互相覆盖。
    const pinnedMax = all.reduce((max, c) => (c.order && !c.manual ? Math.max(max, Number(c.order) || 0) : max), 0);
    if (pinnedMax + next.length > 9999) throw new Error('频道太多，手动排序序号会超过 9999');
    for (let i = 0; i < next.length; i += 1) {
      const c = next[i];
      const ov = { ...(this.state.overrides?.[c.key] || {}) };
      ov.order = pinnedMax + i + 1;
      ov.manual = true;
      this.state.overrides[c.key] = ov;
    }
    await this.save();
    return { action: 'move', key: k, name: src.name, beforeKey: before, moved: true, from, to, updated: next.length };
  }

  /** 清除所有拖拽序号，保留改名/分组/台标/置顶/隐藏。 */
  async resetManualOrder() {
    let cleared = 0;
    for (const [k, ov] of Object.entries(this.state.overrides || {})) {
      if (!ov?.manual) continue;
      const next = { ...ov };
      delete next.order;
      delete next.manual;
      if (Object.keys(next).length) this.state.overrides[k] = next;
      else delete this.state.overrides[k];
      cleared += 1;
    }
    if (cleared) await this.save();
    return { action: 'auto', cleared };
  }

  async clearOverride(key) {
    const k = String(key || '').trim();
    if (!k) throw new Error('缺少频道 key');
    const existed = Boolean(this.state.overrides?.[k]);
    if (existed) {
      delete this.state.overrides[k];
      await this.save();
    }
    return { key: k, cleared: existed };
  }

  /**
   * 合并所有启用源的频道。同名同组的线路并到一起（播放器按同名当多线路），
   * 每条线路带上最近一次测速结果。
   */
  channels({ sourceId = '', group = '', q = '', includeHidden = false, includeMerged = false } = {}) {
    const pools = new Map();
    // 每个原始台名（sha）来自哪些上游源；合并行在按源筛选时也要能判断归属。
    const rawSourceIds = new Map();
    // 去重合并后，被合并频道的线路归并到保留方；合并链可能有多跳，统一解析到根。
    const mergeRoots = new Map();
    for (const src of Object.keys(this.state.dedupe?.merges || {})) {
      mergeRoots.set(src, this.mergeRoot(src));
    }
    for (const s of this.state.sources) {
      if (s.enabled === false) continue;
      if (sourceId && s.id !== sourceId) continue;
      for (const it of s.items || []) {
        // iptv-org 这类列表分组写 "Undefined"，原样显示就是一堆 Undefined
        const grp = normalizeGroup(it.group);
        // 按台名合并，不按「分组+台名」：同名台在两个上游常常落在不同分组
        // （浙江卫视 既在「卫视频道」也在「浙江」），按分组分会出两张一模一样的卡。
        const rawSha = channelKey(it.name);
        if (!rawSourceIds.has(rawSha)) rawSourceIds.set(rawSha, new Set());
        rawSourceIds.get(rawSha).add(s.id);
        const key = mergeRoots.get(rawSha) || rawSha;
        if (!pools.has(key)) {
          pools.set(key, {
            key,
            group: grp, name: it.name, logo: it.logo || '', sourceIds: new Set(),
            lines: [], groups: new Map(), seq: pools.size
          });
        }
        const ch = pools.get(key);
        if (!ch.logo && it.logo) ch.logo = it.logo;
        ch.sourceIds.add(s.id);
        ch.groups.set(grp, (ch.groups.get(grp) || 0) + 1);
        if (!ch.lines.some((l) => l.url === it.url)) {
          ch.lines.push({
            url: it.url,
            probe: this.state.probes[it.url] || null,
            sourceId: s.id,
            tvgId: it.tvgId || '',
            // 回看声明跟着线路走：同名台换一个上游，模板可能完全不同
            catchup: it.catchup ? { ...it.catchup } : null
          });
        }
      }
    }

    let list = [...pools.values()].map((ch) => {
      ch.lines.sort(compareProbe);
      const best = ch.lines[0]?.probe || null;
      const ov = this.state.overrides?.[ch.key] || null;
      // 回看按「优先线路」的声明算：线路已按测速排过，取第一条带声明的
      const capLine = ch.lines.find((l) => l.catchup);
      const catchup = capLine
        ? { ...capLine.catchup, playable: canBuildCatchup(capLine.catchup, capLine.url) }
        : null;
      return {
        // 分组选「信息量最大的那个」：能进 央视频道/卫视频道 就不显示成「未分组」
        key: ch.key,
        group: ov?.group || pickGroup(ch.groups),
        seq: ch.seq,
        name: ov?.name || ch.name,
        logo: ov?.logo || ch.logo,
        order: Number(ov?.order) || 0,
        // manual=true 是拖拽产生的手动序；order 只负责置顶。两者分开，
        // 否则第一次拖拽就会把整张表变成「置顶」，徽章和语义都会乱。
        manual: Boolean(ov?.manual),
        hidden: Boolean(ov?.hidden),
        epgId: ov?.epgId || '',
        // 播放器要把 tvg-id 写回 M3U 才能对上 EPG；手工绑定的 epgId 优先
        tvgId: ov?.epgId || (ch.lines.find((l) => l.tvgId)?.tvgId || ''),
        catchup,
        proxyMode: ov?.proxyMode || '',
        // 保留方：被合并的曾用名；被合并方在 includeMerged 视图里另出一行（mergedInto 非空）。
        mergedInto: '',
        aliases: (this.state.dedupe?.aliases?.[ch.key] || []).map((a) => ({ ...a })),
        custom: Boolean(ov && (ov.name || ov.group || ov.logo || ov.epgId || ov.order || ov.manual || ov.hidden || ov.proxyMode)),
        sources: [...ch.sourceIds],
        lines: ch.lines,
        best,
        alive: ch.lines.filter((l) => l.probe?.ok).length,
        bestKbps: best && best.ok && Number.isFinite(best.kbps) ? best.kbps : null,
        bestTtfb: best && best.ok && Number.isFinite(best.ttfb) ? best.ttfb : null,
        health: channelHealth(ch.lines)
      };
    });

    // 已合并频道不产生独立线路池（其线路已归并到保留方），但管理台需要看到
    // 「谁被合到哪、可一键拆分」，这里补合成行；默认出口不返回（includeMerged=false）。
    if (includeMerged) {
      const rootName = new Map(list.map((c) => [c.key, c.name]));
      let seq = 0;
      for (const [src, rec] of Object.entries(this.state.dedupe?.merges || {})) {
        if (list.some((c) => c.key === src)) continue;
        if (sourceId) {
          const ids = rawSourceIds.get(src);
          if (!ids || !ids.has(sourceId)) continue;
        }
        list.push({
          key: src,
          group: rec.group || '未分组',
          seq: 100000 + seq++,
          name: rec.name || src,
          logo: '',
          order: 0,
          manual: false,
          hidden: true,
          epgId: '',
          tvgId: '',
          catchup: null,
          proxyMode: '',
          mergedInto: rec.into,
          mergedName: rootName.get(rec.into) || rec.into,
          aliases: [],
          custom: false,
          sources: [...(rawSourceIds.get(src) || [])],
          lines: [],
          best: null,
          alive: 0,
          bestKbps: null,
          bestTtfb: null,
          health: { state: 'merged', reason: 'merged' },
          isMerged: true,
          mergeReason: rec.reason || '',
          mergeScore: rec.score == null ? null : rec.score,
          mergedAt: rec.at || 0
        });
      }
    }

    // 合并行默认随「隐藏」一起藏起来；显式 includeMerged 时即使没勾显示隐藏也要可见，
    // 否则拆分入口在管理台里找不到。
    if (!includeHidden) {
      list = list.filter((c) => !c.hidden || (includeMerged && Boolean(c.mergedInto)));
    }
    // order 是人工置顶：有 order 的排前面（数值越小越靠前），其余按实测速度。
    list.sort((a, b) => (a.order || 9999) - (b.order || 9999) || compareChannel(a, b));
    if (group) list = list.filter((c) => c.group === group);
    if (q) {
      const k = String(q).toLowerCase();
      list = list.filter((c) => c.name.toLowerCase().includes(k) || c.group.toLowerCase().includes(k));
    }
    return list;
  }

  stats() {
    const srcs = this.state.sources;
    const all = this.channels({ includeHidden: true });
    const visible = all.filter((c) => !c.hidden);
    const lines = visible.reduce((n, c) => n + c.lines.length, 0);
    const aliveLines = visible.reduce((n, c) => n + c.alive, 0);
    const sourceHealthCounts = { healthy: 0, degraded: 0, dead: 0, unknown: 0, disabled: 0 };
    for (const s of srcs) sourceHealthCounts[sourceHealth(s, this.state.probes).state] += 1;
    return {
      sources: srcs.length,
      sourceCount: srcs.length,
      enabled: srcs.filter((s) => s.enabled !== false).length,
      channels: visible.length,
      hiddenChannels: all.length - visible.length,
      mergedChannels: Object.keys(this.state.dedupe?.merges || {}).length,
      customChannels: all.filter((c) => c.custom).length,
      groups: new Set(visible.map((c) => c.group)).size,
      lines,
      aliveLines,
      probed: Object.keys(this.state.probes).length,
      // 最后一条探针的时间：重启后 task 没了，但「上次什么时候测的」用户还是得知道
      lastProbeAt: Object.values(this.state.probes).reduce((n, p) => Math.max(n, p?.ts || 0), 0),
      sourceHealth: sourceHealthCounts,
      task: this.task ? { ...this.task } : null
    };
  }

  // ---------------- 测速 ----------------

  /**
   * 批量测速。默认只测还没测过或结果过期的线路，force 才全部重测。
   * background=true 时立刻返回，进度从 task 里读。
   */
  async probe({ ids = [], force = false, limit = 0, concurrency = 8, background = false, timeout = 4000 } = {}) {
    if (this.task?.running && !background) {
      // 已有一个在跑：别并发两批，串行叠加会把目标站打挂
      return { ...this.task, reused: true };
    }
    const urls = [];
    const seen = new Set();
    for (const s of this.state.sources) {
      if (s.enabled === false) continue;
      if (ids.length && !ids.includes(s.id)) continue;
      for (const it of s.items || []) {
        // ffmpeg 协议（rtmp/rtsp/...）用 HTTP 测不了，留在「未测」档，别记成死链
        if (isFfmpegUrl(it.url)) continue;
        if (seen.has(it.url)) continue;
        seen.add(it.url);
        if (!force) {
          const p = this.state.probes[it.url];
          if (p && Date.now() - (p.ts || 0) < PROBE_TTL) continue;
        }
        urls.push(it.url);
      }
    }
    const queue = limit > 0 ? urls.slice(0, limit) : urls;
    const task = {
      running: true,
      total: queue.length,
      done: 0,
      ok: 0,
      failed: 0,
      startedAt: Date.now(),
      finishedAt: 0,
      current: ''
    };
    this.task = task;

    const run = async () => {
      let cursor = 0;
      const workers = Array.from({ length: Math.max(1, Math.min(concurrency, 16)) }, async () => {
        while (cursor < queue.length) {
          const url = queue[cursor++];
          task.current = url;
          const res = await probeStream(url, { timeout });
          this.state.probes[url] = { ...res, ts: Date.now() };
          task.done += 1;
          if (res.ok) task.ok += 1;
          else task.failed += 1;
        }
      });
      await Promise.all(workers);
      task.running = false;
      task.finishedAt = Date.now();
      task.current = '';
      // 只留还在用的线路，删掉的源不要把探针数据一直堆在文件里
      const live = new Set();
      for (const s of this.state.sources) for (const it of s.items || []) live.add(it.url);
      for (const u of Object.keys(this.state.probes)) {
        if (!live.has(u)) delete this.state.probes[u];
        // 旧版本把 ffmpeg 协议记成「非 http(s) 地址」，升级后清掉
        else if (isFfmpegUrl(u) || this.state.probes[u]?.error === '非 http(s) 地址') delete this.state.probes[u];
      }
      await this.save();
      this.logger?.info?.('IPTV 测速完成', { total: task.total, ok: task.ok, failed: task.failed });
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

  probeStatus() {
    return this.task ? { ...this.task } : { running: false, total: 0, done: 0 };
  }

  // ---------------- 输出 ----------------

  /** order=speed 按实测速度，order=name 回到上游列表的原始台序 */
  ordered({ order = 'speed', sourceId = '', group = '' } = {}) {
    const list = this.channels({ sourceId, group });
    if (order !== 'name') return list.map((c) => ({ ...c, group: c.group }));
    return [...list].sort((a, b) => (a.order || 9999) - (b.order || 9999) || a.seq - b.seq).map((c) => ({ ...c, group: c.group }));
  }

  /**
   * 生成 txt（DIYP / TVBox 口径）。
   * order=speed：组内按最快线路速度降序（默认）；order=name：保持源里的原始顺序。
   */
  buildTxt({ order = 'speed', sourceId = '', group = '', only = '' } = {}) {
    const grouped = groupItems(this.ordered({ order, sourceId, group }));
    const blocks = [];
    for (const g of grouped) {
      const lines = [`${g.group},#genre#`];
      for (const ch of g.items) {
        // only=ok：只留实测能连的线路。公开源可用率一成多，壳子里翻十个死九个很难看，
        // 但也不能默认砍——用户还要拿备线兜底，所以做成显式开关。
        const list = only === 'ok' ? ch.lines.filter((l) => l.probe?.ok === true) : ch.lines;
        for (const l of list) lines.push(`${ch.name},${l.url}`);
      }
      if (lines.length > 1) blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n') + (blocks.length ? '\n' : '');
  }

  /**
   * 生成 m3u（Kodi / PotPlayer / 手机播放器口径）。
   * proxy 为 { base, mode, secret, ttlMs } 时，按「全局模式 + 单频道覆盖」把
   * http(s) 线路包成 /tv/hls.m3u8 代理地址；非 http 协议（rtmp 等）原样保留。
   * 不传 proxy 时行为与旧版完全一致（单元测试与手动导出不受影响）。
   * 回看模板（catchup-source）含 {start} 等占位符，无法预签名，保持原样不包裹。
   */
  buildM3u({ order = 'speed', sourceId = '', group = '', only = '', proxy = null } = {}) {
    const grouped = groupItems(this.ordered({ order, sourceId, group }));
    const out = ['#EXTM3U'];
    const wrapLine = (rawUrl, ch) => {
      if (!proxy?.base || !/^https?:/i.test(rawUrl)) return rawUrl;
      const mode = ch.proxyMode || proxy.mode || 'direct';
      if (mode === 'direct') return rawUrl;
      return buildHlsProxyUrl(proxy.base, rawUrl, mode, {
        secret: proxy.secret || '',
        ttlMs: proxy.ttlMs
      });
    };
    for (const g of grouped) {
      for (const ch of g.items) {
        const lines = only === 'ok' ? ch.lines.filter((l) => l.probe?.ok === true) : ch.lines;
        for (const l of lines) {
          const attrs = [`group-title="${g.group}"`];
          const tvgId = l.tvgId || ch.tvgId || '';
          if (tvgId) attrs.push(`tvg-id="${escAttr(tvgId)}"`);
          if (ch.logo) attrs.push(`tvg-logo="${ch.logo}"`);
          attrs.push(`tvg-name="${ch.name}"`);
          if (l.catchup && (l.catchup.type || l.catchup.source || l.catchup.days)) {
            attrs.push(`catchup="${escAttr(l.catchup.type || 'default')}"`);
            if (l.catchup.days) attrs.push(`catchup-days="${l.catchup.days}"`);
            if (l.catchup.source) attrs.push(`catchup-source="${escAttr(l.catchup.source)}"`);
          }
          out.push(`#EXTINF:-1 ${attrs.join(' ')},${ch.name}`);
          out.push(wrapLine(l.url, ch));
        }
      }
    }
    return out.join('\n') + '\n';
  }

  /**
   * 给某个频道的一档节目构造回看地址。
   * 只在模板语义明确、且节目在源声明的回看窗口内时返回；否则抛错让前端隐藏/提示，
   * 不返回「看起来能播」的假链接。
   */
  catchupUrl({ key, start, end, now = Date.now() } = {}) {
    const k = String(key || '').trim();
    if (!k) throw new Error('缺少频道 key');
    const startMs = Number(start);
    if (!Number.isFinite(startMs) || startMs <= 0) throw new Error('缺少有效的节目开始时间');
    const ch = this.channels({ includeHidden: true, includeMerged: true }).find((c) => c.key === k);
    if (!ch) throw new Error('频道不存在');
    if (!ch.catchup) throw new Error('这个频道没有声明回看');
    const line = ch.lines.find((l) => l.catchup && canBuildCatchup(l.catchup, l.url));
    if (!line) throw new Error('这个源的回看模板用了不支持的变量，只能原样导出给播放器');
    const windowMs =
      (Number(ch.catchup.back) || 0) * 3600 * 1000 || (Number(ch.catchup.days) || 0) * 86400 * 1000;
    if (windowMs > 0 && startMs < now - windowMs) throw new Error('这档节目超出源声明的回看天数');
    const url = buildCatchupUrl(line.catchup, { liveUrl: line.url, start: startMs, end, now });
    if (!url) throw new Error('回看地址构造失败，源的模板可能不完整');
    return {
      key: ch.key,
      name: ch.name,
      start: startMs,
      end: Number(end) || startMs + 3600 * 1000,
      days: ch.catchup.days || 0,
      url
    };
  }

  /** 目录页用：可选的分组清单 */
  groups(sourceId = '') {
    const map = new Map();
    for (const c of this.channels({ sourceId })) {
      map.set(c.group, (map.get(c.group) || 0) + 1);
    }
    return [...map.entries()].map(([name, count]) => ({ name, count }));
  }
}

/** M3U 属性值转义：只处理会破坏引号结构的双引号，URL 里的 & 保持原样 */
function escAttr(v) {
  return String(v ?? '').replace(/"/g, '&quot;');
}

/**
 * 足够下结论吗：至少 5 条（不足 5 条则全测），且覆盖 5%。
 * 1000 条线路只测了 1 条就宣布「全失效」会误导，宁可先标样本不足。
 */
function samplesEnough(probed, total) {  if (!total || !probed) return false;
  return probed >= Math.min(5, total) && probed / total >= 0.05;
}

/**
 * 订阅级健康：只看可 HTTP 测速的线路，把「没测过」「测了全挂」「部分可用」「健康」
 * 分开。它是只读状态，不会自动停用订阅；停用仍然只由用户显式操作。
 *
 * 优先级：手动停用 > 拉取失败 > 无线路 > 不可测 > 冷启动 > 全失效 > 部分可用 > 健康。
 */
export function sourceHealth(source, probes = {}) {
  const lines = source?.items || [];
  const httpLines = lines.filter((it) => !isFfmpegUrl(it.url));
  const checked = httpLines.map((it) => probes[it.url]).filter(Boolean);
  const alive = checked.filter((p) => p.ok === true).length;
  const probed = checked.length;
  const at = Math.max(
    0,
    ...checked.map((p) => Number(p.ts) || 0),
    Number(source?.errorAt) || 0
  );
  const base = { state: 'unknown', reason: '', at, alive, probed, probeable: httpLines.length, ratio: 0 };
  if (source?.enabled === false) return { ...base, state: 'disabled', reason: 'manual_disabled' };
  if (source?.error) return { ...base, state: 'degraded', reason: 'refresh_failed' };
  if (!lines.length) return { ...base, state: 'unknown', reason: 'no_lines' };
  if (!httpLines.length) return { ...base, state: 'unknown', reason: 'unprobeable' };
  if (!probed) return { ...base, state: 'unknown', reason: 'cold' };
  const ratio = Math.round((alive / probed) * 100);
  if (!samplesEnough(probed, httpLines.length)) return { ...base, state: 'unknown', reason: 'insufficient_samples', ratio };
  if (!alive) return { ...base, state: 'dead', reason: 'all_lines_failed', ratio };
  if (ratio < 60) return { ...base, state: 'degraded', reason: 'partial_availability', ratio };
  return { ...base, state: 'healthy', reason: 'mostly_available', ratio };
}

/** 频道健康：把线路探测结果聚合到频道，状态口径与订阅一致。 */
export function channelHealth(lines = []) {
  const httpLines = lines.filter((l) => !isFfmpegUrl(l.url));
  const checked = httpLines.map((l) => l.probe).filter(Boolean);
  const alive = checked.filter((p) => p.ok === true).length;
  const probed = checked.length;
  const at = Math.max(0, ...checked.map((p) => Number(p.ts) || 0));
  const base = { state: 'unknown', reason: '', at, alive, probed, probeable: httpLines.length, ratio: 0 };
  if (!lines.length) return { ...base, state: 'unknown', reason: 'no_lines' };
  if (!httpLines.length) return { ...base, state: 'unknown', reason: 'unprobeable' };
  if (!probed) return { ...base, state: 'unknown', reason: 'cold' };
  const ratio = Math.round((alive / probed) * 100);
  if (!samplesEnough(probed, httpLines.length)) return { ...base, state: 'unknown', reason: 'insufficient_samples', ratio };
  if (!alive) return { ...base, state: 'dead', reason: 'all_lines_failed', ratio };
  if (ratio < 60) return { ...base, state: 'degraded', reason: 'partial_availability', ratio };
  return { ...base, state: 'healthy', reason: 'mostly_available', ratio };
}

/** 频道排序：最快的线路越靠前。全挂的沉底 */
export function compareChannel(a, b) {
  // 注意用 ?? 不用 ||：probe 为 null 是「没测过」，兜底成 {} 会被当成「测了不通」沉底
  const pa = a.lines?.[0]?.probe ?? null;
  const pb = b.lines?.[0]?.probe ?? null;
  return compareProbe({ probe: pa }, { probe: pb });
}

/** 分组名归一：占位值一律归到「未分组」，否则列表里会出现一排 Undefined */
export function normalizeGroup(raw) {
  const g = String(raw || '').trim();
  if (!g || /^(undefined|null|n\/?a|none|unknown|other)$/i.test(g)) return '未分组';
  return g;
}

function guessName(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(base).replace(/\.(txt|m3u|m3u8|json)$/i, '') || u.hostname;
  } catch {
    return 'IPTV 源';
  }
}

/** 台名归一：只用于合并，不改变展示名 */
function normKey(name) {
  return String(name || '')
    .replace(/\s+/g, '')
    .replace(/[（(\[【].*?[）)\]】]/g, '')
    .toLowerCase();
}

/** 频道对外稳定 id：只由归一后的台名决定，重拉上游/改展示名都不会漂 */
function cleanGroup(value) {
  const v = String(value || '').trim();
  if (v.length > 40) throw new Error('分组名最长 40 个字符');
  return v;
}

function cleanLogo(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (v.length > 500 || !/^https?:\/\//i.test(v)) throw new Error('台标必须是 http(s) 地址');
  return v;
}

function cleanOrder(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 9999) throw new Error('置顶序号不能超过 9999');
  return Math.floor(n);
}

function channelKey(name) {
  return crypto.createHash('sha256').update(normKey(name)).digest('hex').slice(0, 12);
}

/** 一个台可能出现在多个分组里，挑最能说明问题的那个 */
const GROUP_RANK = ['央视频道', '卫视频道', '港澳台', '地方频道'];
function pickGroup(groups) {
  const list = [...groups.entries()].sort((a, b) => b[1] - a[1]);
  const named = list.filter(([g]) => g !== '未分组');
  if (!named.length) return '未分组';
  for (const want of GROUP_RANK) {
    const hit = named.find(([g]) => g === want);
    if (hit) return hit[0];
  }
  return named[0][0];
}
