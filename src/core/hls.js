/**
 * HLS 播放列表改写。
 *
 * 为什么需要：壳子（DSPlayer）把 m3u8 交给播放器后，播放器自己按 base 拼相对路径。
 * 一旦地址上挂了鉴权 query 或代理前缀，拼出来的分片地址就丢了那些参数，变成
 * `/unified-proxy/proxy/x.m3u8` 这种 404 —— 现象是「视频黑屏但第一帧能加载」。
 *
 * 处理办法：代理 m3u8 时把里面的**相对路径**全部改写成走代理的绝对地址，
 * 分片、密钥（EXT-X-KEY）、初始化段（EXT-X-MAP）、子播放列表都能取到；
 * 本来就是绝对地址的原样保留，不多绕一跳（用户要的「少一跳」）。
 */

import { proxyPathPrefix } from './proxy-path.js';

const MAX_RECENT_BASES = 8;
const recentBases = [];

/** 记下最近代理过的播放列表地址，供「裸相对路径」请求兜底。 */
export function rememberBase(absoluteUrl) {
  if (!/^https?:\/\//i.test(String(absoluteUrl || ''))) return;
  let base;
  try {
    base = new URL(absoluteUrl).href;
  } catch {
    return;
  }
  const at = recentBases.indexOf(base);
  if (at >= 0) recentBases.splice(at, 1);
  recentBases.unshift(base);
  if (recentBases.length > MAX_RECENT_BASES) recentBases.length = MAX_RECENT_BASES;
}

/** 最近代理过的播放列表地址（最近的在前）。 */
export function recentPlaylistBases() {
  return recentBases.slice();
}

/**
 * 判断一个目标是不是播放列表。扩展名优先，其次看上游 content-type
 * （有些接口地址不带 .m3u8 后缀，只能靠响应头认）。
 */
export function isPlaylist(target, contentType = '') {
  return (
    /\.m3u8(\?|#|$)/i.test(String(target || '')) ||
    /mpegurl/i.test(String(contentType || '')) ||
    /vnd\.apple/i.test(String(contentType || ''))
  );
}

/**
 * 把播放列表里的 URI 改写成 `<prefix>?url=<绝对地址>`。
 *
 * @param {string} text      播放列表原文
 * @param {string} baseUrl   这份播放列表自身的绝对地址（相对 URI 以它为基准）
 * @param {string} prefix    代理端点，如 `/proxy` 或 `/unified-proxy/proxy`
 * @param {object} [opts]
 * @param {boolean} [opts.rewriteAbsolute] 连绝对地址也一起重写（上游要 Referer 时才需要）
 * @param {string} [opts.token] 路径式 token；有 token 时相对地址写成 `/proxy/<token>/...`
 */
export function rewritePlaylist(text, baseUrl, prefix, { rewriteAbsolute = false, token = '' } = {}) {
  const source = String(text || '');
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return source;
  }

  const basePrefix = proxyPathPrefix(prefix, token);
  const wrap = (uri) => {
    const raw = String(uri || '').trim();
    if (!raw) return uri;
    if (/^data:/i.test(raw)) return uri;
    if (!rewriteAbsolute && /^https?:\/\//i.test(raw)) return uri;
    let abs;
    try {
      abs = new URL(raw, base);
    } catch {
      return uri;
    }
    // 分片常靠 query 里的签名/令牌鉴权，相对路径没带就继承播放列表自身的 query
    if (!abs.search && base.search) abs.search = base.search;
    if (!rewriteAbsolute) {
      // 相对地址走「自包含」路径形态：token 和绝对地址都在路径里，
      // 播放器丢 query 也不会裂，且不依赖全局 recentBases（多路同时播放不会串片）
      return `${basePrefix}/${encodeURIComponent(abs.href)}`;
    }
    return `${basePrefix}?url=${encodeURIComponent(abs.href)}`;
  };

  return source
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // 标签内的 URI="..."：EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA / EXT-X-I-FRAME-STREAM-INF
        return line.replace(/(URI=")([^"]*)(")/g, (_m, head, uri, tail) => head + wrap(uri) + tail);
      }
      // 普通行就是分片或子播放列表地址
      return wrap(trimmed);
    })
    .join('\n');
}

/** 播放列表里的分片数，给诊断用。 */
export function countSegments(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return t && !t.startsWith('#');
    }).length;
}
