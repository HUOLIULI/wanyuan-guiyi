/**
 * 外部接口探测：猫源/影视壳子常见的两种「配置」形态。
 *
 *   1. 纯 JSON：TVBox / CatVod 配置，sites[] + spider。
 *   2. PNG 内嵌 JSON：`/tv` 这类地址对 okhttp UA 返回一张 32×32 PNG，
 *      IEND 之后追加 `前缀**<base64>`，解码才是配置。它和 `.md5 + index.js`
 *      不是一回事：spider 通常是一枚 Android dex，Node 宿主跑不了。
 *
 * 这里只负责「把响应变成配置 + 判断运行时」，不启动任何东西。
 */
import { AppError, ErrorCode } from '../core/errors.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_UA = 'okhttp/3.15.3';

export function isPng(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG);
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

/** 从 PNG 尾部（IEND 之后）取 `**` 后面的 base64；没有就返回空。 */
export function decodePngPayload(buf) {
  if (!isPng(buf)) return null;
  const tailStart = buf.lastIndexOf(Buffer.from('IEND'));
  const tail = buf.subarray(tailStart >= 0 ? tailStart + 8 : 8).toString('latin1');
  const mark = tail.indexOf('**');
  if (mark < 0) return null;
  const b64 = tail
    .slice(mark + 2)
    .replace(/[^A-Za-z0-9+/=]/g, '')
    .replace(/=+$/, '');
  if (b64.length < 24) return null;
  try {
    const text = Buffer.from(b64, 'base64').toString('utf8');
    const json = JSON.parse(stripBom(text));
    return json && typeof json === 'object' ? json : null;
  } catch {
    return null;
  }
}

/** 解析响应体：JSON / PNG 内嵌 JSON / HTML 发布页。 */
export function parsePayload(buf, contentType = '') {
  const type = String(contentType || '').toLowerCase();
  if (isPng(buf)) {
    const json = decodePngPayload(buf);
    return { format: json ? 'png-config' : 'png-image', json };
  }
  const text = stripBom(Buffer.from(buf || '').toString('utf8')).trim();
  if (!text) return { format: 'empty', json: null, text: '' };
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const json = JSON.parse(text);
      return { format: Array.isArray(json) ? 'json-array' : 'json-config', json, text };
    } catch {
      return { format: 'bad-json', json: null, text };
    }
  }
  if (/^<!doctype\s+html|^<html[\s>]/i.test(text) || type.includes('text/html')) {
    return { format: 'homepage', json: null, text };
  }
  return { format: 'unknown', json: null, text };
}

/** 站点表归一：只保留能定位的 key + api，别把整份配置塞进每个条目。 */
export function normalizeSites(json = {}) {
  const list = Array.isArray(json?.sites) ? json.sites : [];
  const out = [];
  const seen = new Set();
  for (const site of list) {
    if (!site || typeof site !== 'object') continue;
    const key = String(site.key || '').trim();
    const api = String(site.api || '').trim();
    if (!key || !api || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      name: String(site.name || key).trim() || key,
      type: Number(site.type) || 0,
      api,
      // 原始配置是 0/1，归一化后的对象是 true/false；两种都要认，
      // 否则导出再导入会把 false 翻成 true（false !== 0 为真）。
      searchable: site.searchable !== 0 && site.searchable !== false,
      quickSearch: site.quickSearch !== 0 && site.quickSearch !== false,
      group: String(site.group || ''),
      ext: site.ext === undefined ? '' : site.ext
    });
  }
  return out;
}

export function normalizeLives(json = {}) {
  const list = Array.isArray(json?.lives) ? json.lives : [];
  return list
    .filter((x) => x && typeof x === 'object')
    .map((x) => ({
      name: String(x.name || x.key || '').trim(),
      type: Number(x.type) || 0,
      url: String(x.url || '').trim(),
      api: String(x.api || '').trim()
    }))
    .filter((x) => x.name || x.url || x.api);
}

/** `spider` 可能是 `https://…png;md5;hash` 或 `https://…/spider.jar`。 */
export function spiderUrlOf(value) {
  return String(value || '').split(';')[0].trim();
}

/**
 * 把已探测的外部接口导出成一份 TVBox / 影视仓可用的配置。
 *
 * 这些配置的 spider 是远程 dex，Node 猫源宿主执行不了，但 TVBox 自带 Android
 * 运行时，原样喂给壳子就能用。导出不复制 dex，只保留远程 spider + sites + lives，
 * 上游更新后壳子仍按自己的缓存策略拉取。
 */
export function tvboxConfigOf(endpoint = {}) {
  const spider = String(endpoint.spider || '').trim();
  if (!spider || !/^https?:\/\//i.test(spiderUrlOf(spider))) return null;
  // 保留已归一化条目里的 type / api / ext；不按原始 0/1 再解释一遍。
  const sites = (endpoint.sites || [])
    .filter((s) => s && String(s.key || '').trim() && String(s.api || '').trim())
    .map((s) => ({
      key: String(s.key).trim(),
      name: String(s.name || s.key).trim(),
      type: Number(s.type) || 0,
      api: String(s.api).trim(),
      searchable: s.searchable !== 0 && s.searchable !== false,
      quickSearch: s.quickSearch !== 0 && s.quickSearch !== false,
      group: String(s.group || ''),
      ext: s.ext === undefined ? '' : s.ext
    }));
  if (!sites.length) return null;
  const lives = normalizeLives({ lives: endpoint.lives || [] });
  return {
    spider,
    sites,
    ...(lives.length ? { lives } : {})
  };
}

/**
 * 判断 spider 运行时要什么。
 * 不下载整个包：取前 4KB 足够看到 ZIP 头 / JS 头；dex 包本身就是 ZIP。
 */
export async function detectSpider(spider, { timeout = 12_000 } = {}) {
  const url = spiderUrlOf(spider);
  if (!url) return { kind: 'none', url: '', reason: '配置没有 spider，站点多半是内置 HTTP 接口' };
  if (/\.js(\?|$)/i.test(url)) return { kind: 'js', url, reason: 'JS bundle，可交给 Node 猫源宿主' };
  if (/\.(jar|dex|apk)(\?|$)/i.test(url)) return { kind: 'dex', url, reason: 'Android dex / jar，Node 猫源宿主不能执行' };
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': DEFAULT_UA, Range: 'bytes=0-4095' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeout)
    });
    if (!res.ok) return { kind: 'unknown', url, reason: `spider 拉取失败 HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004') {
      // ZIP：有 classes.dex 就是 Android 包；有 index.js 才是 JS
      const text = buf.toString('latin1');
      if (text.includes('classes.dex')) return { kind: 'dex', url, reason: 'ZIP 内含 classes.dex，需 Android 运行时' };
      if (text.includes('index.js') || text.includes('.js')) return { kind: 'js', url, reason: 'ZIP 内含 JS，可交给 Node 猫源宿主' };
      return { kind: 'zip', url, reason: 'ZIP 包，未识别出 JS/dex' };
    }
    const text = buf.toString('utf8');
    if (/^\s*(var|let|const|function|import|export|"use strict")/.test(text)) {
      return { kind: 'js', url, reason: 'JS 源码，可交给 Node 猫源宿主' };
    }
    return { kind: 'unknown', url, reason: 'spider 不是可识别的 JS/dex' };
  } catch (err) {
    return { kind: 'unknown', url, reason: `spider 探测失败：${String(err?.message || err).slice(0, 80)}` };
  }
}

/** 探测一个外部接口：拉取、解配置、点数、判运行时。 */
export async function probeEndpoint(endpoint, { timeout = 20_000 } = {}) {
  const url = String(endpoint?.url || '').trim();
  if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '外部接口缺少 url', 400);
  const started = Date.now();
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(Number(timeout) || 20_000)
    });
  } catch (err) {
    return fail(endpoint, `拉取失败：${String(err?.message || err).slice(0, 120)}`, started);
  }
  const buf = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
  if (!res.ok) return fail(endpoint, `HTTP ${res.status}`, started, { status: res.status });
  const parsed = parsePayload(buf, res.headers.get('content-type'));
  if (!parsed.json) {
    const reason =
      parsed.format === 'homepage'
        ? '返回的是发布页 / 导航页，不是可执行接口'
        : parsed.format === 'png-image'
          ? 'PNG 里没有找到配置数据'
          : `未解析出配置（${parsed.format}）`;
    return {
      ...fail(endpoint, reason, started),
      status: parsed.format === 'homepage' ? 'info' : 'bad',
      format: parsed.format,
      httpStatus: res.status
    };
  }
  const json = parsed.json;
  if (!Array.isArray(json.sites)) {
    return {
      ...fail(endpoint, 'JSON 里没有 sites[]，不是猫源 / TVBox 配置', started),
      format: parsed.format,
      httpStatus: res.status
    };
  }
  const sites = normalizeSites(json);
  const lives = normalizeLives(json);
  const spider = await detectSpider(json.spider);
  const compatible = spider.kind === 'js';
  const siteTypes = {};
  for (const s of sites) siteTypes[s.type] = (siteTypes[s.type] || 0) + 1;
  return {
    id: endpoint.id,
    ok: sites.length > 0,
    status: sites.length ? (compatible ? 'ok' : 'warn') : 'bad',
    format: parsed.format,
    httpStatus: res.status,
    name: endpoint.name,
    role: endpoint.role || '',
    url,
    spider: spider.url,
    spiderKind: spider.kind,
    spiderReason: spider.reason,
    compatible,
    runtime: compatible ? 'node-js' : spider.kind === 'dex' ? 'android-dex' : 'unknown',
    siteCount: sites.length,
    liveCount: lives.length,
    siteTypes,
    sites,
    lives,
    ms: Date.now() - started,
    checkedAt: new Date().toISOString(),
    error: ''
  };
}

function fail(endpoint, error, started, extra = {}) {
  return {
    id: endpoint.id,
    ok: false,
    status: 'bad',
    format: '',
    httpStatus: extra.status || 0,
    name: endpoint.name,
    role: endpoint.role || '',
    url: endpoint.url,
    spider: '',
    spiderKind: '',
    spiderReason: '',
    compatible: false,
    runtime: 'unknown',
    siteCount: 0,
    liveCount: 0,
    siteTypes: {},
    sites: [],
    lives: [],
    ms: Date.now() - started,
    checkedAt: new Date().toISOString(),
    error
  };
}
