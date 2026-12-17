/**
 * 播放页 → 直链。
 *
 * 站点自己的播放页长得都差不多：一个空 div + 一段内联脚本，脚本里写着
 * `const vid = '…/index.m3u8'`（或 `"url": "…m3u8"`、`source: '…mp4'`）。
 * 壳子拿到这种地址只有两条路：交给 exo 当直链播（一秒内 `t20 Source error`），
 * 或者开 webview 嗅探（慢，而且不一定嗅得到）。
 *
 * 既然我们服务端已经能拿到那个页面，就在这儿把地址抠出来直接给直链——壳子省一跳，
 * 也不用赌它的解析器。抠不出来再退回 parse=1。
 */
import { resolveUrl } from './text.js';

const MAX_BODY = 512 * 1024;

/** 常见的几种写死的播放地址。按可靠性从高到低排，先命中先返回。 */
const PATTERNS = [
  // 显式声明的播放源：url / src / file / vid / videoUrl 后面跟引号包起来的地址
  /(?:url|src|file|vid|videoUrl|video_url|playUrl|play_url|source)\s*[:=]\s*['"]([^'"\s]{8,500})['"]/gi,
  // 直接写出来的 m3u8 / mp4
  /['"]([^'"\s]{8,500}?\.(?:m3u8|mp4|flv)(?:\?[^'"\s]*)?)['"]/gi,
  // 兜底：哪儿冒出来的裸地址
  /(https?:\/\/[^\s'"<>\\]{8,500}?\.(?:m3u8|mp4|flv)(?:\?[^\s'"<>\\]*)?)/gi
];

function isPlayable(value) {
  const s = String(value || '').trim();
  if (!s || s.length > 600) return false;
  if (!/^(https?:)?\/\//i.test(s) && !s.startsWith('/')) return false;
  // 脚本里常把地址拼成变量前缀，命中这种半截的直接丢
  if (/[{}<>$]/.test(s)) return false;
  return /\.(m3u8|mp4|flv)(\?|$)/i.test(s);
}

/**
 * 从一段 HTML / 内联脚本里抠播放地址。
 * 纯函数，方便单测。
 */
export function extractPlayUrl(html, { baseUrl = '' } = {}) {
  const text = String(html || '');
  if (!text) return '';
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const raw = m[1];
      if (!isPlayable(raw)) continue;
      const abs = resolveUrl(baseUrl, raw);
      if (!abs) continue;
      return abs;
    }
  }
  return '';
}

const CACHE_TTL = 10 * 60_000;
const cache = new Map();

export function clearPlayPageCache() {
  cache.clear();
}

/**
 * 打开播放页找直链。
 * @returns {Promise<string>} 抠到返回绝对地址，抠不到返回空串（调用方退回 parse=1）
 */
export async function resolvePlayPage(url, { client, timeout = 8000, maxBody = MAX_BODY } = {}) {
  const pageUrl = String(url || '').trim();
  if (!/^https?:\/\//i.test(pageUrl)) return '';

  const hit = cache.get(pageUrl);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.url;

  let html = '';
  try {
    if (client?.request) {
      const res = await client.request(pageUrl, { timeout, retry: 0 });
      const body = res?.text || res?.body || '';
      html = String(body).slice(0, maxBody);
    } else {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      try {
        const res = await fetch(pageUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 10) wanyuan/playpage', Accept: 'text/html,*/*' },
          signal: ctl.signal,
          redirect: 'follow'
        });
        const ct = String(res.headers?.get?.('content-type') || '');
        // 直接就是媒体流，不用找了
        if (/^(video|audio)\//i.test(ct)) return pageUrl;
        html = (await res.text()).slice(0, maxBody);
      } finally {
        clearTimeout(timer);
      }
    }
  } catch {
    return '';
  }

  const found = extractPlayUrl(html, { baseUrl: pageUrl });
  if (found) cache.set(pageUrl, { url: found, at: Date.now() });
  return found;
}
