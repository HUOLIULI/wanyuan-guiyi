/**
 * 判断一条「播放地址」到底是能直接播的媒体，还是要壳子用浏览器/解析器打开的网页。
 *
 * 苹果 CMS 的 vod_play_url 里两种混着放：多数是 m3u8/mp4 直链，但也有一批站点给的是
 * 自己的播放页（`https://play.xxx.com/play/AbCd`，返回 HTML）。后者如果按直链交给壳子，
 * 表现就是点播放黑屏——得标成 parse=1 让壳子走内嵌播放器/嗅探。
 */

const MEDIA_EXT = /\.(m3u8|mp4|flv|mkv|avi|ts|mov|webm)(\?|#|$)/i;
const CACHE_TTL = 5 * 60_000;
const cache = new Map();

export function clearSniffCache() {
  cache.clear();
}

export function guessKind(url = '') {
  const s = String(url || '');
  if (!s) return 'unknown';
  if (/\.m3u8(\?|#|$)/i.test(s)) return 'm3u8';
  if (MEDIA_EXT.test(s)) return 'media';
  return 'unknown';
}

/**
 * @returns {'m3u8'|'media'|'page'|'unknown'}
 */
export async function sniffPlayable(url, { fetchImpl = fetch, timeout = 2500 } = {}) {
  const key = String(url || '');
  if (!key) return 'unknown';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.kind;

  const quick = guessKind(key);
  if (quick !== 'unknown') {
    cache.set(key, { kind: quick, at: Date.now() });
    return quick;
  }

  let kind = 'unknown';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetchImpl(key, {
      headers: { Range: 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0 wanyuan/sniff' },
      signal: ctl.signal,
      redirect: 'follow'
    });
    const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
    let head = '';
    if (res.body?.getReader) head = await readHead(res, 512);
    else head = await res.text().then((t) => t.slice(0, 512));
    if (/#EXTM3U/.test(head)) kind = 'm3u8';
    else if (/^(video|audio)\//.test(ct) || /ftyp|matroska|flv/i.test(head.slice(0, 64))) kind = 'media';
    else if (/text\/html/.test(ct) || /^\s*<(!doctype|html|head|body)/i.test(head)) kind = 'page';
    if (res.status >= 400) kind = 'unknown';
  } catch {
    kind = 'unknown';
  } finally {
    clearTimeout(timer);
  }
  if (kind !== 'unknown') cache.set(key, { kind, at: Date.now() });
  return kind;
}

async function readHead(res, n) {
  const reader = res.body.getReader();
  const { value } = await reader.read();
  try {
    await reader.cancel();
  } catch {
    /* 已经结束 */
  }
  if (!value) return '';
  return Buffer.from(value.subarray(0, n)).toString('utf8');
}
