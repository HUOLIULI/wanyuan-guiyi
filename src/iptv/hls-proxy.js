/**
 * IPTV HLS 兼容代理核心（V38 #13）。
 *
 * 职责边界：
 *   - 播放列表（m3u8）里的相对/绝对子列表、分片、KEY、MAP 等 URI 改写；
 *   - 三种模式：direct（原样转发）、rewrite（仅播放列表走代理并改写，分片给绝对地址）、
 *     full（列表+分片+密钥全部经本服务转发，可选短 TTL 分片缓存）；
 *   - 安全：SSRF 每跳校验（复用 safe-fetch）、资源扩展名白名单 + 可选 HMAC 签名、
 *     超时与响应字节上限（超限即 cancel/抛错，不继续堆内存）、上游响应头白名单；
 *   - 错误统一为带 host 的可行动 JSON 错误（由 HTTP 层转成 {code,msg,data}）。
 *
 * 不做的事（见交付报告）：不做 DRM 解密/密钥获取绕过；不转发客户端 Range 头
 * （当前 /tv 出口的传输层只回写 Buffer，EXT-X-BYTERANGE 标签本身原样保留）；
 * 不支持 ffmpeg 协议（rtmp/rtsp 等）。
 */
import crypto from 'node:crypto';
import { AppError, ErrorCode } from '../core/errors.js';
import { fetchText } from '../core/safe-fetch.js';

export const HLS_PLAYLIST_EXTS = new Set(['m3u8', 'm3u']);

/**
 * 允许直接转发的 HLS 资源扩展名。
 * 比验收清单多保留了 .m3u（旧版播放列表）、.m4a/.mp3（音频分片）、
 * .vtt（字幕）、.bin（部分加密密钥的裸二进制形态）；这些都是 HLS 标准资源。
 * 其它扩展名（html/php/js/png 等）必须带有效 HMAC 签名，否则拒绝。
 */
export const HLS_MEDIA_EXTS = new Set([
  'ts', 'm4s', 'm4a', 'mp4', 'aac', 'mp3', 'key', 'bin', 'vtt', 'webvtt', 'mp2'
]);

const PLAYLIST_CT = 'application/vnd.apple.mpegurl; charset=utf-8';
const MEDIA_CT_BY_EXT = {
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
  m4s: 'video/mp4',
  mp4: 'video/mp4',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  mp3: 'audio/mpeg',
  key: 'application/octet-stream',
  bin: 'application/octet-stream',
  vtt: 'text/vtt; charset=utf-8',
  webvtt: 'text/vtt; charset=utf-8'
};

/** 上游响应允许透传给播放器的头；其余（Set-Cookie、Server、X-* 等）一律剥离。 */
const ALLOWED_UPSTREAM_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'cache-control',
  'last-modified',
  'etag',
  'expires'
]);

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PLAYLIST_BYTES = 4 * 1024 * 1024;
const DEFAULT_SEGMENT_BYTES = 32 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 15_000;
const DEFAULT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const DEFAULT_MAX_CONCURRENCY = 8;
const DEFAULT_SIGN_TTL_MS = 7 * 24 * 3600 * 1000;

export function extOf(url) {
  try {
    const pathname = new URL(String(url)).pathname;
    const m = /\.([a-z0-9]{1,8})$/i.exec(pathname);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

export function isPlaylistUrl(url, contentType = '') {
  if (HLS_PLAYLIST_EXTS.has(extOf(url))) return true;
  return /mpegurl/i.test(String(contentType || '')) || /vnd\.apple/i.test(String(contentType || ''));
}

/** 播放列表正文嗅探：BOM/空白后必须是 #EXTM3U（允许前面有少量空行）。 */
export function looksLikePlaylist(bufferOrText) {
  let text;
  if (Buffer.isBuffer(bufferOrText)) text = bufferOrText.toString('utf8', 0, Math.min(4096, bufferOrText.length));
  else text = String(bufferOrText || '').slice(0, 4096);
  text = text.replace(/^\uFEFF/, '').trimStart();
  return /^#EXTM3U/i.test(text) || /^#EXT-X-STREAM-INF/m.test(text);
}

/** 只保留白名单响应头；值统一转字符串，避免 Headers 对象/数组泄漏。 */
export function filterUpstreamHeaders(headers = {}) {
  const out = {};
  if (!headers) return out;
  const get = (k) => (typeof headers.get === 'function' ? headers.get(k) : headers[k]);
  for (const key of ALLOWED_UPSTREAM_HEADERS) {
    const value = get(key);
    if (value !== undefined && value !== null && value !== '') out[key] = String(value);
  }
  return out;
}

export function mediaContentType(url, upstreamContentType = '') {
  const ext = extOf(url);
  if (MEDIA_CT_BY_EXT[ext]) return MEDIA_CT_BY_EXT[ext];
  const ct = String(upstreamContentType || '').toLowerCase();
  // 错误页/文本/JSON/XML 不能当成媒体分片，宁可回退二进制让播放器报错。
  if (ct && !/text\/html|application\/json|application\/xml|text\/xml/.test(ct)) {
    return ct.split(';')[0].trim();
  }
  return 'application/octet-stream';
}

/**
 * HMAC 签名器：给「无白名单扩展名」的分片/密钥 URL 兜底鉴权。
 * 签名内容 = `${过期秒}\n${规范上游 URL}`；过期时间由调用方决定。
 */
export function createHlsSigner(secret) {
  const key = crypto.createHash('sha256').update(String(secret || '')).digest();
  return {
    sign(target, expSeconds) {
      return crypto
        .createHmac('sha256', key)
        .update(`${expSeconds}\n${target}`)
        .digest('base64url');
    },
    verify(target, expSeconds, sig, nowMs = Date.now()) {
      if (!secret || !expSeconds || !sig) return false;
      const exp = Number(expSeconds);
      if (!Number.isFinite(exp) || exp * 1000 <= nowMs) return false;
      const expected = Buffer.from(this.sign(target, exp), 'base64url');
      let actual;
      try {
        actual = Buffer.from(String(sig), 'base64url');
      } catch {
        return false;
      }
      if (actual.length !== expected.length) return false;
      return crypto.timingSafeEqual(actual, expected);
    }
  };
}

/** 生成自包含的代理地址（u 为原始上游 URL；m 为模式；有密钥时附 e/s）。 */
export function buildHlsProxyUrl(baseOrigin, target, mode = 'rewrite', {
  secret = '',
  ttlMs = DEFAULT_SIGN_TTL_MS,
  endpoint = '/tv/hls.m3u8'
} = {}) {
  const base = new URL(endpoint, baseOrigin);
  base.searchParams.set('u', target);
  base.searchParams.set('m', mode);
  if (secret) {
    const exp = Math.floor(Date.now() / 1000) + Math.floor(ttlMs / 1000);
    // 签名覆盖规范化后的上游 URL，与代理端 new URL(u).href 保持一致。
    let canonical = target;
    try { canonical = new URL(target).href; } catch { /* 非法 URL 保留原样，由代理端报错 */ }
    base.searchParams.set('e', String(exp));
    base.searchParams.set('s', createHlsSigner(secret).sign(canonical, exp));
  }
  return base.href;
}

/**
 * 把播放列表中的 URI 改写为可由本服务取回的绝对地址。
 *
 * @param {string} text 播放列表原文
 * @param {string} baseUrl 这份播放列表**最终**的绝对 URL（跟随重定向后）
 * @param {object} opts
 * @param {'direct'|'rewrite'|'full'} [opts.mode='rewrite']
 * @param {string} [opts.endpoint='/tv/hls.m3u8'] 代理端点路径
 * @param {string} [opts.secret] HMAC 密钥；配置后给代理地址签名
 * @param {number} [opts.signTtlMs] 签名有效期
 */
export function rewriteHlsPlaylist(text, baseUrl, opts = {}) {
  const mode = opts.mode === 'full' ? 'full' : opts.mode === 'direct' ? 'direct' : 'rewrite';
  const endpoint = opts.endpoint || '/tv/hls.m3u8';
  const secret = opts.secret || '';
  const signer = secret ? createHlsSigner(secret) : null;
  const signTtlMs = Number(opts.signTtlMs) || DEFAULT_SIGN_TTL_MS;

  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return String(text || '');
  }

  const resolveAbs = (raw) => {
    const abs = new URL(raw, base);
    // 很多分片/密钥不带 query，而鉴权参数在播放列表 URL 上；继承一次，
    // 与 src/core/hls.js 的既有行为保持一致（abs 自身有 query 时不覆盖）。
    if (!abs.search && base.search) abs.search = base.search;
    return abs.href;
  };

  const wrapProxy = (absHref) => {
    const exp = signer
      ? Math.floor(Date.now() / 1000) + Math.floor(signTtlMs / 1000)
      : 0;
    const params = new URLSearchParams();
    params.set('u', absHref);
    params.set('m', mode);
    // 外层请求显式开启分片缓存时，子清单/分片 URL 也必须带上；
    // 否则播放器请求分片时只剩全局默认开关，cache=1 会在第一层清单后失效。
    if (opts.cacheEnabled === true) params.set('cache', '1');
    if (signer) {
      params.set('e', String(exp));
      params.set('s', signer.sign(absHref, exp));
    }
    return `${endpoint}?${params.toString()}`;
  };

  const wrapUri = (raw) => {
    const uri = String(raw == null ? '' : raw).trim();
    if (!uri) return raw;
    if (/^data:/i.test(uri)) return uri;
    let absHref;
    try {
      absHref = resolveAbs(uri);
    } catch {
      return uri; // 非法相对地址原样保留，交给播放器报错，不伪造
    }
    if (mode === 'full') return wrapProxy(absHref);
    if (mode === 'direct') return absHref;
    // rewrite：只有子播放列表继续走代理（多级 m3u8 才能继续改写）；
    // 分片/KEY/MAP/字幕等媒体资源给绝对地址，播放器直连，不占服务带宽。
    if (HLS_PLAYLIST_EXTS.has(extOf(absHref))) return wrapProxy(absHref);
    return absHref;
  };

  const eol = /\r\n/.test(String(text)) ? '\r\n' : '\n';
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA / EXT-X-I-FRAME-STREAM-INF 等标签的 URI="..."
        return line.replace(/(URI=")([^"]*)(")/gi, (_m, head, uri, tail) => head + wrapUri(uri) + tail);
      }
      // 普通行：分片或子播放列表地址（EXT-X-BYTERANGE 是标签，不含 URI，天然原样保留）
      return wrapUri(trimmed);
    })
    .join(eol);
}

/** 分片短 TTL 缓存：LRU + 总字节/条目双上限，懒过期，不设后台定时器。 */
export class SegmentCache {
  constructor({
    ttlMs = DEFAULT_CACHE_TTL_MS,
    maxBytes = DEFAULT_CACHE_MAX_BYTES,
    maxEntries = DEFAULT_CACHE_MAX_ENTRIES,
    now = Date.now
  } = {}) {
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.maxBytes = Math.max(1, Number(maxBytes) || DEFAULT_CACHE_MAX_BYTES);
    this.maxEntries = Math.max(1, Number(maxEntries) || DEFAULT_CACHE_MAX_ENTRIES);
    this.now = now;
    this.map = new Map();
    this.bytes = 0;
    this.hits = 0;
  }

  get(key) {
    if (!this.ttlMs) return null;
    const entry = this.map.get(key);
    if (!entry) return null;
    if (this.now() - entry.at > this.ttlMs) {
      this.delete(key);
      return null;
    }
    // LRU：最近使用移到 Map 末尾。
    this.map.delete(key);
    this.map.set(key, entry);
    this.hits += 1;
    return entry;
  }

  set(key, buffer, meta = {}) {
    if (!this.ttlMs || !Buffer.isBuffer(buffer)) return false;
    if (buffer.length > this.maxBytes) return false; // 单分片超总上限就不缓存（仍可流式转发）
    if (this.map.has(key)) this.delete(key);
    while (this.bytes + buffer.length > this.maxBytes || this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.map.set(key, { buf: buffer, at: this.now(), ...meta });
    this.bytes += buffer.length;
    return true;
  }

  delete(key) {
    const entry = this.map.get(key);
    if (!entry) return;
    this.bytes -= entry.buf.length;
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
    this.bytes = 0;
  }

  stats() {
    return {
      entries: this.map.size,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      maxEntries: this.maxEntries,
      ttlMs: this.ttlMs,
      hits: this.hits
    };
  }
}

/** 进程级并发闸门：全代理时分片并发拉取有上限，避免弱网/手机端同时堆内存与 socket。 */
export function createConcurrencyGate(max = DEFAULT_MAX_CONCURRENCY) {
  let active = 0;
  const queue = [];
  const release = () => {
    active -= 1;
    const next = queue.shift();
    if (next) next();
  };
  return () => new Promise((resolve) => {
    const run = () => {
      active += 1;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        release();
      });
    };
    if (active < max) run();
    else queue.push(run);
  });
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname;
  } catch {
    return '';
  }
}

function hlsError(status, code, message, extra = {}) {
  return new AppError(code, message, status, extra);
}

/**
 * 代理一个 HLS 资源。
 *
 * @param {string} rawUrl 上游绝对地址（来自 ?u=）
 * @param {object} opts
 * @returns {Promise<{status:number,type:string,body:Buffer,headers:object,
 *   upstreamHost:string,fromCache:boolean,playlist:boolean}>}
 */
export async function proxyHlsResource(rawUrl, opts = {}) {
  const mode = ['direct', 'rewrite', 'full'].includes(opts.mode) ? opts.mode : 'rewrite';
  const secret = opts.secret || '';
  const signer = secret ? createHlsSigner(secret) : null;
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const playlistBytes = Number(opts.maxPlaylistBytes) || DEFAULT_PLAYLIST_BYTES;
  const segmentBytes = Number(opts.maxSegmentBytes) || DEFAULT_SEGMENT_BYTES;
  const cacheEnabled = opts.cacheEnabled === true && mode === 'full';
  const cache = opts.cache || new SegmentCache({
    ttlMs: opts.cacheTtlMs,
    maxBytes: opts.cacheMaxBytes,
    maxEntries: opts.cacheMaxEntries
  });
  const gate = opts.gate || createConcurrencyGate(Number(opts.maxConcurrency) || DEFAULT_MAX_CONCURRENCY);
  const logger = opts.logger || null;
  const lookup = opts.lookup || null;
  const fetchImpl = opts.fetchImpl || fetch;
  const allowPrivate = opts.allowPrivate === true;

  const targetText = String(rawUrl || '').trim();
  if (!targetText) {
    throw hlsError(400, ErrorCode.BAD_REQUEST, '缺少上游地址 u', { reason: 'missing_url' });
  }

  let target;
  try {
    target = new URL(targetText);
  } catch {
    throw hlsError(400, ErrorCode.BAD_REQUEST, '上游地址不是合法 URL', { reason: 'invalid_url' });
  }
  if (!/^https?:$/.test(target.protocol)) {
    throw hlsError(400, ErrorCode.PROXY_BLOCKED, '只允许代理 http/https 的 HLS 资源', {
      reason: 'bad_protocol', host: target.hostname
    });
  }
  const host = target.hostname;

  // 资源类型闸门：白名单扩展名，或携带有效签名（签名 URL 可覆盖无扩展名的分片/密钥）。
  const ext = extOf(target.href);
  // e/s 是代理外层查询参数（?u=...&e=...&s=...），同时兼容把它们写在 u 内的形式。
  const signExp = opts.signExp ?? target.searchParams.get('e');
  const signature = opts.signature ?? target.searchParams.get('s');
  const signed = signer
    ? signer.verify(target.href, signExp, signature, opts.now?.() || Date.now())
    : false;
  const hasSignature = Boolean(signExp && signature);
  if (signer && hasSignature && !signed) {
    logger?.warn?.('HLS 代理签名校验失败', { host, reason: 'invalid_signature' });
    throw hlsError(403, ErrorCode.FORBIDDEN, 'HLS 资源签名无效或已过期', {
      host,
      reason: 'invalid_signature'
    });
  }

  const allowedExt = HLS_PLAYLIST_EXTS.has(ext) || HLS_MEDIA_EXTS.has(ext);
  if (!allowedExt && !signed) {
    logger?.warn?.('HLS 代理拒绝非白名单资源', { host, ext: ext || '(无扩展名)', reason: 'extension_not_allowed' });
    throw hlsError(403, ErrorCode.PROXY_BLOCKED,
      `不允许转发该类资源（.${ext || '未知扩展名'}）；分片/密钥需在播放列表中由本服务生成签名地址`,
      { host, reason: 'extension_not_allowed', ext });
  }

  const isPlaylistExt = HLS_PLAYLIST_EXTS.has(ext);
  const maxBytes = isPlaylistExt ? playlistBytes : segmentBytes;
  const cacheKey = target.href;

  if (cacheEnabled) {
    const hit = cache.get(cacheKey);
    if (hit) {
      return {
        status: 200,
        type: MEDIA_CT_BY_EXT[ext] || 'application/octet-stream',
        body: hit.buf,
        headers: filterUpstreamHeaders(hit.headers),
        upstreamHost: host,
        fromCache: true,
        playlist: false
      };
    }
  }

  const release = await gate();
  let upstream;
  try {
    try {
      upstream = await fetchText(target.href, {
        timeout: timeoutMs,
        maxBytes,
        acceptHttpErrors: true,
        lookup,
        fetchImpl,
        allowPrivate
      });
    } catch (err) {
      if (err instanceof AppError) {
        if (err.code === ErrorCode.UPSTREAM_TIMEOUT || /timed out|timeout|aborted/i.test(err.message || '')) {
          logger?.warn?.('HLS 代理超时', { host, reason: 'timeout' });
          throw hlsError(504, ErrorCode.UPSTREAM_TIMEOUT, `拉取上游超时（${host}）`, {
            host, reason: 'timeout'
          });
        }
        // SSRF/重定向/超字节上限等：保留原 code/status，但补上 host 便于日志归因。
        const blockedByPrivateNetwork = err.code === ErrorCode.PROXY_BLOCKED
          || /内网|私网|非公网|loopback|private (?:ip|address)|(?:127\.0\.0\.1|::1)/i.test(err.message || '');
        const reason = err.extra?.reason
          || (blockedByPrivateNetwork ? 'private_address_blocked' : 'fetch_error');
        logger?.warn?.('HLS 代理请求失败', { host, code: err.code, status: err.status, reason });
        throw hlsError(err.status || 502, err.code || ErrorCode.UPSTREAM_HTTP,
          `${err.message || '上游请求失败'}（${host}）`, { host, reason, ...(err.extra || {}) });
      }
      logger?.warn?.('HLS 代理请求异常', { host, err: String(err?.message || err) });
      throw hlsError(502, ErrorCode.UPSTREAM_HTTP, `拉取上游失败（${host}）：${err?.message || err}`, {
        host, reason: 'network_error'
      });
    }

    const finalUrl = upstream.url || target.href;
    if (upstream.status >= 400) {
      logger?.warn?.('HLS 代理上游错误状态', { host, status: upstream.status, reason: 'upstream_http' });
      throw hlsError(502, ErrorCode.UPSTREAM_HTTP,
        `上游返回 HTTP ${upstream.status}（${host}），无法播放`, {
          host, upstreamStatus: upstream.status, reason: 'upstream_http'
        });
    }

    const playlist = isPlaylistUrl(finalUrl, upstream.contentType) ||
      (isPlaylistExt && looksLikePlaylist(upstream.buffer));

    if (playlist) {
      // 扩展名/CT 都说是播放列表，正文却不是 m3u（常见于鉴权失败返回 HTML）。
      if (!looksLikePlaylist(upstream.buffer)) {
        logger?.warn?.('HLS 代理收到非播放列表内容', {
          host, contentType: upstream.contentType, reason: 'not_playlist'
        });
        throw hlsError(502, ErrorCode.UPSTREAM_HTTP,
          `上游地址不是有效的 M3U 播放列表（${host}），可能鉴权失败或地址已失效`, {
            host, reason: 'not_playlist', contentType: upstream.contentType
          });
      }
      const rewritten = rewriteHlsPlaylist(upstream.text, finalUrl, {
        mode,
        secret,
        signTtlMs: opts.signTtlMs,
        endpoint: opts.endpoint,
        cacheEnabled
      });
      const playlistHeaders = filterUpstreamHeaders(upstream.headers);
      // 清单 URI 已被改写，正文长度/范围与上游原始字节不再一致；
      // 透传旧 Content-Length 会让 HTTP 层按旧长度截断改写结果。
      delete playlistHeaders['content-length'];
      delete playlistHeaders['content-range'];
      return {
        status: 200,
        type: PLAYLIST_CT,
        body: Buffer.from(rewritten, 'utf8'),
        headers: playlistHeaders,
        upstreamHost: host,
        fromCache: false,
        playlist: true
      };
    }

    const type = mediaContentType(finalUrl, upstream.contentType);
    const headers = filterUpstreamHeaders(upstream.headers);
    if (cacheEnabled && upstream.status === 200 && upstream.buffer.length <= segmentBytes) {
      cache.set(cacheKey, upstream.buffer, { headers, contentType: type });
    }
    return {
      status: upstream.status || 200,
      type,
      body: upstream.buffer,
      headers,
      upstreamHost: host,
      fromCache: false,
      playlist: false
    };
  } finally {
    release();
  }
}
