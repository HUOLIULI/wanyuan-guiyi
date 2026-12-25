/**
 * XMLTV / EPG：拉节目单、按频道名匹配、给管理台现在播/下一档与节目单。
 *
 * 边界：
 * - 只解析 XMLTV 的 channel/display-name 与 programme/title/desc；不下载台标、不执行任何内容。
 * - 节目单源和缓存分开存：epg.json 只放源地址（可随包），epg-cache.json 放解析结果（不随包）。
 * - 缓存只保留 now-24h ~ now+72h，单源最多 8 万条，避免 9MB 的 XML 把进程内存吃穿。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import iconv from 'iconv-lite';
import { DOMParser } from '@xmldom/xmldom';
import { writeJsonAtomic } from '../core/atomic.js';
import { fetchText } from '../core/safe-fetch.js';
import { conditionalHeaders, contentHash, isNotModified } from '../core/http-cache.js';
import { noteRefresh, refreshSummary } from '../core/refresh-history.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_BYTES = 24 * 1024 * 1024;
const MAX_PROGRAMMES = 80000;
const KEEP_BEFORE = 24 * 3600 * 1000;
const KEEP_AFTER = 72 * 3600 * 1000;
/** 超过 48 小时没刷新就标过期：定时作业 12 小时一轮，留 4 轮容错。 */
export const STALE_AFTER = 48 * 3600 * 1000;

/** 把「年月日时分秒 + 时区」换算成 epoch 毫秒；时区缺省按 +0800。 */
function epochFromParts(y, mo, d, h, mi, se, tz) {
  const sign = tz[0] === '-' ? -1 : 1;
  const digits = String(tz).replace(/[^0-9]/g, '');
  const off = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se)) - off * 60000;
}

/**
 * XMLTV 时间，兼容两种真实写法：
 * 1) 标准紧凑格式 YYYYMMDDHHmmss（可带秒、可带 +ZZZZ/-ZZZZ）；
 * 2) ISO8601 绝对时间 YYYY-MM-DDTHH:mm:ss[.sss][Z|+HH:MM|+HHMM]（部分国内/JSON 导出源在用）。
 * 无时区一律按 +0800（国内节目单的常见口径）；无法解析返回 0，由调用方跳过该档。
 */
export function parseXmltvTime(value) {
  const raw = String(value || '').trim();
  const compact = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{4})?$/.exec(raw);
  if (compact) {
    const [, y, mo, d, h, mi, se = '00', tz = '+0800'] = compact;
    return epochFromParts(y, mo, d, h, mi, se, tz);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(raw);
  if (iso) {
    const [, y, mo, d, h, mi, se = '00', tz = '+08:00'] = iso;
    return epochFromParts(y, mo, d, h, mi, se, tz === 'Z' ? '+00:00' : tz);
  }
  return 0;
}

/** 只用于匹配的台名归一：保留 CCTV-1 这类字母数字，去掉括号/后缀/清晰度。 */
export function normEpgName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/[（(\[【].*?[）)\]】]/g, '')
    .replace(/[\s\-_·:：,，.。/\\|]+/g, '')
    .replace(/(?:高清|超清|标清|蓝光|uhd|fhd|hd|sd)$/g, '')
    .trim();
}

function textOf(node, tag) {
  const list = node.getElementsByTagName(tag);
  return list?.[0]?.textContent?.trim() || '';
}

/** 把 gzip / 非 UTF-8 的 XMLTV 解成字符串；只认 XMLTV，不认 HTML 错误页。 */
export function decodeXmlBuffer(buffer) {
  let buf = buffer;
  if (buf?.[0] === 0x1f && buf?.[1] === 0x8b) {
    buf = zlib.gunzipSync(buf, { maxOutputLength: 64 * 1024 * 1024 });
  }
  const head = buf.subarray(0, 200).toString('latin1');
  const enc = /encoding\s*=\s*["']([^"']+)["']/i.exec(head)?.[1] || 'utf-8';
  return /^utf-?8$/i.test(enc) ? buf.toString('utf8') : iconv.decode(buf, enc);
}

/**
 * 解析 XMLTV。返回 {channels:[{id,names}], programmes:[{channel,start,stop,title,desc}]}。
 * 先按频道分组补齐 stop（XMLTV 有时只给 start），再按时间窗裁剪。
 */
export function parseXmltv(xml, { now = Date.now(), maxProgrammes = MAX_PROGRAMMES } = {}) {
  const src = String(xml || '').trim();
  if (!src) throw new Error('节目单是空的');
  // 不展开 DTD/实体：XMLTV 不需要，留着只会给实体膨胀留口子
  if (/<!DOCTYPE|<!ENTITY/i.test(src.slice(0, 8000))) throw new Error('XMLTV 里不允许 DOCTYPE / ENTITY');
  const doc = new DOMParser({ onError: () => {} }).parseFromString(src, 'text/xml');
  const root = doc?.documentElement;
  if (!root || String(root.nodeName || '').toLowerCase() !== 'tv') {
    throw new Error('不是 XMLTV（根节点应为 <tv>）');
  }

  const channels = [];
  const channelNodes = root.getElementsByTagName('channel');
  for (let i = 0; i < channelNodes.length; i += 1) {
    const node = channelNodes[i];
    const id = String(node.getAttribute('id') || '').trim();
    if (!id) continue;
    const names = [];
    const ds = node.getElementsByTagName('display-name');
    for (let j = 0; j < ds.length; j += 1) {
      const n = String(ds[j].textContent || '').trim();
      if (n) names.push(n);
    }
    channels.push({ id, names: [...new Set(names)] });
  }

  const byChannel = new Map();
  const programmeNodes = root.getElementsByTagName('programme');
  for (let i = 0; i < programmeNodes.length; i += 1) {
    const node = programmeNodes[i];
    const channel = String(node.getAttribute('channel') || '').trim();
    const start = parseXmltvTime(node.getAttribute('start'));
    if (!channel || !start) continue;
    let stop = parseXmltvTime(node.getAttribute('stop'));
    const title = textOf(node, 'title') || '未命名节目';
    const desc = textOf(node, 'desc').slice(0, 300);
    if (!stop || stop <= start) stop = start + 3600000;
    if (!byChannel.has(channel)) byChannel.set(channel, []);
    byChannel.get(channel).push({ channel, start, stop, title, desc });
  }

  const programmes = [];
  for (const rows of byChannel.values()) {
    rows.sort((a, b) => a.start - b.start || a.stop - b.stop);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      // 下一档开始时间就是上一档的 stop；只补「缺失/重叠」的 stop，别覆盖明确给出的值
      const next = rows[i + 1];
      if (next && next.start > row.start && (!row.stop || row.stop > next.start)) row.stop = next.start;
      if (row.stop > now - KEEP_BEFORE && row.start < now + KEEP_AFTER) programmes.push(row);
      if (programmes.length >= maxProgrammes) break;
    }
    if (programmes.length >= maxProgrammes) break;
  }

  if (!channels.length && !programmes.length) throw new Error('XMLTV 里没有频道或节目');
  return { channels, programmes };
}

/** 只有「够长且带数字/中文」的短名才允许前缀匹配，避免 CCTV 这种裸呼号吃掉 CCTV4K。 */
function canPrefix(a, b) {
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (short.length < 5) return false;
  if (!/[0-9\u4e00-\u9fa5]/.test(short)) return false;
  if (!long.startsWith(short)) return false;
  // CCTV+2 / CCTV2 这种加号分隔的变体不是同一个台
  return !/[+]/.test(long.slice(short.length, short.length + 1));
}

function cleanUrl(value) {
  const v = String(value || '').trim();
  if (!/^https?:\/\//i.test(v)) throw new Error('EPG 地址必须是 http(s) 开头');
  if (v.length > 1000) throw new Error('EPG 地址太长');
  return v;
}

function cleanName(value) {
  const v = String(value || '').trim();
  return v.slice(0, 80);
}

function guessName(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(base).replace(/\.(xml|xmltv|gz)$/i, '') || u.hostname;
  } catch {
    return 'EPG 节目单';
  }
}

export class EpgManager {
  constructor({ configDir = 'config', logger = null, fetch = fetchText, allowPrivate = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    // 只给测试注入：生产固定走带 SSRF 校验的 fetchText
    this.fetch = fetch;
    // null=尚未从隔离配置解析；true/false 为显式注入（测试或未来 store 透传）。
    // 生产装配目前只把 allowPrivate 传给 gateway/导入器（见 src/index.js），
    // IptvManager 构造（src/iptv/store.js）未透传，因此这里兜底读全局 sources.json。
    this.allowPrivate = allowPrivate === true || allowPrivate === false ? allowPrivate : null;
    this.file = path.join(configDir, 'epg.json');
    this.cacheFile = path.join(configDir, 'epg-cache.json');
    this.state = { version: 1, sources: [] };
    this.cache = { version: 1, updatedAt: 0, sources: {} };
    this.index = null;
    this.indexAt = 0;
    this.matchCache = new Map();
    this.syncing = new Map();
  }

  async load() {
    try {
      const data = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.state = { version: 1, sources: Array.isArray(data.sources) ? data.sources : [] };
    } catch {
      this.state = { version: 1, sources: [] };
    }
    try {
      const data = JSON.parse(await fs.readFile(this.cacheFile, 'utf8'));
      this.cache = {
        version: 1,
        updatedAt: Number(data.updatedAt) || 0,
        sources: data.sources && typeof data.sources === 'object' ? data.sources : {}
      };
    } catch {
      this.cache = { version: 1, updatedAt: 0, sources: {} };
    }
    return this;
  }

  async saveSources() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  async saveCache() {
    await fs.mkdir(this.configDir, { recursive: true });
    this.cache.updatedAt = Date.now();
    await writeJsonAtomic(this.cacheFile, this.cache, { backup: false });
  }

  listSources(now = Date.now()) {
    return this.state.sources.map((s, i) => {
      const c = this.cache.sources[s.id];
      const updatedAt = Number(c?.updatedAt) || 0;
      // checkedAt 是「最近一次确认上游没变」的时间；304 不该让节目数据看起来又新了
      const checkedAt = Number(s.checkedAt) || updatedAt;
      const ageMs = checkedAt ? Math.max(0, now - checkedAt) : 0;
      return {
        id: s.id,
        name: s.name,
        url: s.url,
        priority: i + 1,
        enabled: s.enabled !== false,
        lastSync: s.lastSync || '',
        error: s.error || '',
        channels: c?.channels?.length || 0,
        programmes: c?.programmes?.length || 0,
        updatedAt,
        checkedAt,
        ...refreshSummary(s, now),
        ageHours: checkedAt ? Math.floor(ageMs / 3600000) : null,
        // 停用的源不参与匹配，也不该在面板上催刷新
        stale: s.enabled !== false && (!checkedAt || Boolean(s.error) || ageMs > STALE_AFTER)
      };
    });
  }

  /** 源自己是否新鲜；优先级只在这个前提下讨论「谁先上」。 */
  isFresh(source, now = Date.now()) {
    const c = this.cache.sources[source.id];
    const updatedAt = Number(c?.updatedAt) || 0;
    return Boolean(updatedAt) && !source.error && now - updatedAt <= STALE_AFTER;
  }

  stats(now = Date.now()) {
    const list = this.listSources(now);
    return {
      sources: list.length,
      enabled: list.filter((s) => s.enabled).length,
      stale: list.filter((s) => s.stale).length,
      channels: list.reduce((n, s) => n + s.channels, 0),
      programmes: list.reduce((n, s) => n + s.programmes, 0),
      updatedAt: Math.max(0, ...list.map((s) => s.updatedAt || 0))
    };
  }

  /**
   * 解析本机/局域网 EPG 源的私网放行开关。与 src/index.js 的口径一致：
   * 顶层 allowPrivate 或 server.allowPrivate 为 true；兼容旧配置里 server 是 JSON 字符串。
   * 解析失败（文件不存在等）默认不放行，保持 SSRF 安全。结果只解析一次。
   */
  async resolveAllowPrivate() {
    if (this.allowPrivate === true || this.allowPrivate === false) return this.allowPrivate;
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.configDir, 'sources.json'), 'utf8'));
      const parseMaybe = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
      const server = parseMaybe(raw.server) || {};
      this.allowPrivate = raw.allowPrivate === true || server.allowPrivate === true;
    } catch {
      this.allowPrivate = false;
    }
    return this.allowPrivate;
  }

  async fetchXml(url, { etag = '', lastModified = '' } = {}) {
    const allowPrivate = await this.resolveAllowPrivate();
    const res = await this.fetch(cleanUrl(url), {
      headers: {
        'User-Agent': UA,
        Accept: 'application/xml,text/xml,*/*',
        ...conditionalHeaders({ etag, lastModified })
      },
      timeout: 30000,
      maxBytes: MAX_BYTES,
      // 304 不是错误；默认分支会把它当失败
      acceptHttpErrors: true,
      // 仅在显式 allowPrivate 时放行 127.0.0.1/内网 EPG 地址
      allowPrivate
    });
    if (isNotModified(res)) return { notModified: true };
    if (Number(res.status) !== 200) {
      // 用独立字段带上游真实状态码：刷新退避分类（gone/blocked/5xx）只认它，
      // 避免把网络层 AppError 的 502 误当成真实上游 HTTP 状态。
      const err = new Error(`节目单上游返回 HTTP ${res.status}`);
      err.httpStatus = Number(res.status);
      throw err;
    }
    const parsed = parseXmltv(decodeXmlBuffer(res.buffer));
    return {
      ...parsed,
      notModified: false,
      hash: contentHash(res.buffer),
      etag: String(res.headers?.get?.('etag') || '').trim(),
      lastModified: String(res.headers?.get?.('last-modified') || '').trim()
    };
  }

  async addSource({ url, name = '' } = {}) {
    const finalUrl = cleanUrl(url);
    const parsed = await this.fetchXml(finalUrl);
    const exist = this.state.sources.find((s) => s.url === finalUrl);
    const id = exist?.id || `epg-${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    const rec = {
      id,
      name: cleanName(name || exist?.name || guessName(finalUrl)),
      url: finalUrl,
      enabled: exist ? exist.enabled !== false : true,
      lastSync: new Date(now).toISOString(),
      checkedAt: now,
      etag: parsed.etag || '',
      lastModified: parsed.lastModified || '',
      hash: parsed.hash || '',
      error: '',
      failCount: 0,
      nextRetryAt: 0,
      history: []
    };
    noteRefresh(rec, { at: now, ok: true, channels: parsed.channels.length, programmes: parsed.programmes.length });
    if (exist) Object.assign(exist, rec);
    else this.state.sources.push(rec);
    this.cache.sources[id] = { channels: parsed.channels, programmes: parsed.programmes, updatedAt: now };
    this.index = null;
    this.matchCache.clear();
    await this.saveSources();
    await this.saveCache();
    this.logger?.info?.('EPG 已入库', { id, name: rec.name, channels: parsed.channels.length, programmes: parsed.programmes.length });
    return this.listSources().find((s) => s.id === id);
  }

  async refresh(id) {
    const s = this.state.sources.find((x) => x.id === id);
    if (!s) throw new Error(`EPG 源不存在：${id}`);
    if (this.syncing.get(id)) throw new Error('这个 EPG 正在刷新，稍后再试');
    this.syncing.set(id, true);
    try {
      const parsed = await this.fetchXml(s.url, { etag: s.etag, lastModified: s.lastModified });
      const now = Date.now();
      s.lastSync = new Date(now).toISOString();
      s.checkedAt = now;
      s.error = '';
      s.etag = parsed.etag || s.etag || '';
      s.lastModified = parsed.lastModified || s.lastModified || '';
      // 304，或上游 200 但内容哈希没变：都只更新「确认时间」，不动节目缓存
      const unchanged = parsed.notModified || (Boolean(s.hash) && parsed.hash === s.hash);
      if (!unchanged) {
        s.hash = parsed.hash || '';
        this.cache.sources[id] = { channels: parsed.channels, programmes: parsed.programmes, updatedAt: now };
        this.index = null;
        this.matchCache.clear();
      }
      const c = this.cache.sources[id];
      noteRefresh(s, {
        at: now,
        ok: true,
        unchanged,
        channels: c?.channels?.length || 0,
        programmes: c?.programmes?.length || 0
      });
      await this.saveSources();
      if (!unchanged) await this.saveCache();
      return { ...this.listSources().find((x) => x.id === id), notModified: unchanged };
    } catch (err) {
      const at = Date.now();
      s.error = String(err.message || err);
      s.errorAt = at;
      // 把上游 HTTP 状态交给统一退避：404/410=gone、其它 4xx=blocked/transient、5xx=12h 阶梯。
      // 网络/DNS 类错误没有 httpStatus，按 0 走网络失败阶梯（refresh-history 约定）。
      const httpStatus = Number(err?.httpStatus) || 0;
      noteRefresh(s, { at, ok: false, error: s.error, httpStatus });
      await this.saveSources();
      throw err;
    } finally {
      this.syncing.delete(id);
    }
  }

  async setEnabled(id, enabled) {
    const s = this.state.sources.find((x) => x.id === id);
    if (!s) throw new Error(`EPG 源不存在：${id}`);
    s.enabled = Boolean(enabled);
    this.index = null;
    this.matchCache.clear();
    await this.saveSources();
    return this.listSources().find((x) => x.id === id);
  }

  async remove(id) {
    const i = this.state.sources.findIndex((x) => x.id === id);
    if (i < 0) throw new Error(`EPG 源不存在：${id}`);
    this.state.sources.splice(i, 1);
    delete this.cache.sources[id];
    this.index = null;
    this.matchCache.clear();
    await this.saveSources();
    await this.saveCache();
    return { id, removed: true };
  }

  /** 上移/下移节目单源：数组顺序就是优先级，排前面的先用。 */
  async move(id, direction) {
    const i = this.state.sources.findIndex((x) => x.id === id);
    if (i < 0) throw new Error(`EPG 源不存在：${id}`);
    const j = direction === 'up' ? i - 1 : i + 1;
    if (direction !== 'up' && direction !== 'down') throw new Error('只能 up 或 down');
    if (j < 0 || j >= this.state.sources.length) {
      return { id, moved: false, priority: i + 1, sources: this.listSources() };
    }
    const [row] = this.state.sources.splice(i, 1);
    this.state.sources.splice(j, 0, row);
    this.index = null;
    this.matchCache.clear();
    await this.saveSources();
    return { id, moved: true, from: i + 1, to: j + 1, sources: this.listSources() };
  }

  /** 缓存里所有启用源的频道名索引；带源 id 与顺序，后面按优先级选源。 */
  buildIndex() {
    if (this.index && Date.now() - this.indexAt < 60000) return this.index;
    const entries = [];
    this.state.sources.forEach((s, rank) => {
      if (s.enabled === false) return;
      const cache = this.cache.sources[s.id];
      for (const ch of cache?.channels || []) {
        for (const name of ch.names || []) {
          const n = normEpgName(name);
          if (n) entries.push({ id: ch.id, name, n, sourceId: s.id, sourceName: s.name, rank });
        }
        const idn = normEpgName(ch.id);
        if (idn) entries.push({ id: ch.id, name: ch.names?.[0] || ch.id, n: idn, sourceId: s.id, sourceName: s.name, rank });
      }
    });
    this.index = entries;
    this.indexAt = Date.now();
    return entries;
  }

  /**
   * 返回所有候选频道身份，按源优先级排序。
   * 显式 epgId/tvgId 优先；否则只收最高分（完全同名 > 短名前缀）的候选，
   * 避免「CCTV-1 综合」同时被 CCTV1 和 CCTV4K 这类近似名抢走。
   */
  candidates(name = '', epgId = '', tvgId = '') {
    const wantId = String(epgId || tvgId || '').trim();
    const out = [];
    const seen = new Set();
    const push = (e) => {
      const k = `${e.sourceId}\u0000${e.id}`;
      if (seen.has(k)) return;
      seen.add(k);
      out.push(e);
    };
    const all = this.buildIndex();
    if (wantId) {
      for (const e of all) if (e.id === wantId) push(e);
      return out.sort((a, b) => a.rank - b.rank);
    }
    const target = normEpgName(name);
    if (!target) return [];
    const scored = [];
    for (const e of all) {
      const score = e.n === target ? 100 : (canPrefix(e.n, target) ? 80 : 0);
      if (score) scored.push({ ...e, score });
    }
    const best = Math.max(0, ...scored.map((e) => e.score));
    if (best < 80) return [];
    for (const e of scored) if (e.score === best) push(e);
    return out.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  }

  /** 兼容旧调用：只返回最优先的候选。 */
  match(name, epgId = '', tvgId = '') {
    const cacheKey = `${name}\u0000${epgId}\u0000${tvgId}`;
    if (this.matchCache.has(cacheKey)) return this.matchCache.get(cacheKey);
    const hit = this.candidates(name, epgId, tvgId)[0];
    const result = hit ? { id: hit.id, name: hit.name } : null;
    this.matchCache.set(cacheKey, result);
    return result;
  }

  /**
   * 一个频道只用「优先级最高、且真有节目」的那一个源，不在两个源之间拼接节目表。
   * 这样 now/next 不会一半来自 A、一半来自 B；A 没这个台或没数据时才落到 B。
   * 过期的源排在新鲜源之后；全部过期时才用旧的，至少不空白。
   */
  resolveProgrammes(channel, at = Date.now()) {
    const wasArray = Array.isArray(channel);
    let list = wasArray ? channel : this.candidates('', channel);
    if (!wasArray && !list.length) {
      // 频道条目里没有这个 id，但缓存里有节目：仍按源顺序兜底
      list = this.state.sources.map((s, rank) => ({ id: String(channel || ''), sourceId: s.id, sourceName: s.name, rank }));
    }
    if (!list.length) return { rows: [], channel: null, fresh: false };
    const sourceById = new Map(this.state.sources.map((s) => [s.id, s]));
    const seenCandidates = new Set();
    const usable = [];
    for (const c of list.slice().sort((a, b) => a.rank - b.rank)) {
      const key = `${c.sourceId}\u0000${c.id}`;
      if (seenCandidates.has(key)) continue;
      seenCandidates.add(key);
      const source = sourceById.get(c.sourceId);
      if (!source || source.enabled === false) continue;
      const cache = this.cache.sources[c.sourceId];
      const rows = (cache?.programmes || []).filter(
        (p) => p.channel === c.id && p.stop > at - KEEP_BEFORE && p.start < at + KEEP_AFTER
      );
      if (!rows.length) continue;
      usable.push({ channel: c, rows, fresh: this.isFresh(source, at) });
    }
    if (!usable.length) return { rows: [], channel: null, fresh: false };
    const picked = usable.find((x) => x.fresh) || usable[0];
    const rows = picked.rows.slice().sort((a, b) => a.start - b.start || a.stop - b.stop);
    const seen = new Set();
    return {
      channel: picked.channel,
      fresh: picked.fresh,
      rows: rows.filter((p) => {
        const k = `${p.start}|${p.title}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      })
    };
  }

  /** 兼容旧调用：只要节目行。 */
  programmesFor(channel, at = Date.now()) {
    return this.resolveProgrammes(channel, at).rows;
  }

  nowNext(rows, at = Date.now()) {
    let now = null;
    let next = null;
    for (const p of rows) {
      if (p.start <= at && p.stop > at) now = p;
      if (p.start > at) { next = p; break; }
    }
    return {
      now: now ? { title: now.title, start: now.start, stop: now.stop } : null,
      next: next ? { title: next.title, start: next.start, stop: next.stop } : null
    };
  }

  /** 给频道列表补 epg 字段；没匹配到就不加噪音，前端按 null 处理。 */
  decorate(channels = [], at = Date.now()) {
    if (!this.state.sources.some((s) => s.enabled !== false)) return channels;
    const cache = new Map();
    for (const c of channels) {
      // 手工 epgId 优先；没有就用 M3U 的 tvg-id 自动对齐（V29）
      const cands = this.candidates(c.name, c.epgId, c.tvgId);
      const key = cands.map((x) => `${x.sourceId}:${x.id}`).join(',') || `none:${c.name}`;
      if (!cache.has(key)) cache.set(key, this.resolveProgrammes(cands, at));
      const res = cache.get(key);
      if (!res.rows.length) { c.epg = null; continue; }
      c.epg = {
        id: res.channel.id,
        name: res.channel.name,
        sourceId: res.channel.sourceId,
        sourceName: res.channel.sourceName,
        ...this.nowNext(res.rows, at),
        total: res.rows.length
      };
    }
    return channels;
  }

  guide({ name = '', epgId = '', tvgId = '', at = Date.now() } = {}) {
    const cands = this.candidates(name, epgId, tvgId);
    const res = this.resolveProgrammes(cands, at);
    const hit = res.channel || cands[0] || null;
    if (!hit) return { channelId: '', channelName: '', programmes: [], now: null, next: null, total: 0 };
    const rows = res.rows;
    return {
      channelId: hit.id,
      channelName: hit.name,
      sourceId: hit.sourceId,
      sourceName: hit.sourceName,
      candidates: cands.length,
      programmes: rows.map((p) => ({ start: p.start, stop: p.stop, title: p.title, desc: p.desc || '' })),
      ...this.nowNext(rows, at),
      total: rows.length
    };
  }
}
