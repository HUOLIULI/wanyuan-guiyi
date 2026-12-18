/**
 * 自动 JX 嗅探。
 *
 * 不是替代用户规则，而是兜底：绝大多数影视站的播放页都把真实地址放在
 * player_aaaa / iframe / 一段 JSON 里，壳子拿到的只是一个 HTML 地址。
 * 这里只做三件事：
 *   1. 页面里直接出现 m3u8/mp4 等媒体地址 → 取出来；
 *   2. 页面里的 `url=` 参数里套着编码过的媒体地址 → 逐层解码后取出；
 *   3. 页面里是 iframe → 跟一层，再重复 1/2。
 *
 * 不做 JS 逆向、不破解加密，也不访问内网；失败就返回 null，让壳子继续走自己的解析器。
 */

const MEDIA_RE = /(?:https?:)?\/\/[^\s"'<>\\]+?\.(?:m3u8|mp4|flv|mkv|m4v|ts)(?:\?[^\s"'<>\\]*)?/gi;
const RELATIVE_RE = /(?:^|["'(=\s])(\/[^\s"'<>\\]+?\.(?:m3u8|mp4|flv|mkv|m4v|ts)(?:\?[^\s"'<>\\]*)?)/gi;

export function decodeText(text = '') {
  return String(text || '')
    .replace(/\\u002f/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#x2f;/gi, '/')
    .replace(/&#47;/g, '/')
    .replace(/&quot;/gi, '"');
}

export function isMediaUrl(url = '') {
  return /^https?:\/\//i.test(String(url || '')) && /\.(m3u8|mp4|flv|mkv|m4v|ts)(?:[?#]|$)/i.test(String(url || ''));
}

/** 从一段页面/JSON/JS 文本里挑第一个像样的媒体地址。 */
export function pickMediaUrl(text = '', base = '') {
  const raw = decodeText(text);
  const candidates = [];

  // `?url=https%3A%2F%2F...m3u8` 优先级最高：外层页面地址本身就可能以 .m3u8 结尾，
  // 如果先跑全量正则，会把整个播放页 URL 当成媒体地址返回。
  for (const m of raw.matchAll(/(?:[?&]url=|["']url["']\s*:\s*["'])([^"'&\s<>]+)/gi)) {
    let value = m[1];
    for (let i = 0; i < 2; i += 1) {
      try {
        const next = decodeURIComponent(value);
        if (next === value) break;
        value = next;
      } catch {
        break;
      }
    }
    if (isMediaUrl(value)) return value;
  }

  for (const m of raw.matchAll(MEDIA_RE)) {
    let url = m[0];
    if (url.startsWith('//')) url = `https:${url}`;
    candidates.push(url);
  }
  for (const m of raw.matchAll(RELATIVE_RE)) candidates.push(m[1]);

  for (const candidate of candidates) {
    try {
      const url = new URL(candidate, base || undefined).toString();
      if (isMediaUrl(url)) return url;
    } catch {
      // 跳过坏地址，继续看下一个
    }
  }
  return '';
}

/** 页面里第一个 iframe 地址（只跟一层，避免解析器套娃）。 */
export function pickIframe(text = '', base = '') {
  const raw = decodeText(text);
  const m = /<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(raw);
  if (!m) return '';
  try {
    return new URL(m[1], base || undefined).toString();
  } catch {
    return '';
  }
}
