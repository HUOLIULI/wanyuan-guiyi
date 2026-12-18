/**
 * 音乐多平台适配层：把内置的 go-music-dl（/m/musicbox）翻译成前端能直接吃的 JSON。
 *
 * 为什么不让前端直接抓 musicbox 的 HTML：
 *   - HTML 是给人看的，字段顺序、class 名一改就全碎；
 *   - 封面、extra、时长都在 data-* 里，解析一次比每次搜索都解析稳；
 *   - 播放要先用 inspect 判 valid，再给 audio 一个带 Range 的本机地址。
 *
 * LX（Subsonic）仍是主库；这里只负责「LX 没有 / LX 出口挂了」时的多平台补位。
 */
import { AppError, ErrorCode } from '../core/errors.js';

const SOURCE_NAMES = {
  kuwo: '酷我',
  qq: 'QQ',
  migu: '咪咕',
  kugou: '酷狗',
  netease: '网易',
  bilibili: 'B站',
  qianqian: '千千',
  soda: '汽水'
};
const DEFAULT_SOURCES = ['kuwo', 'qq', 'migu', 'kugou', 'netease'];
const SEARCH_TIMEOUT = 12_000;
const INSPECT_TIMEOUT = 15_000;

function portOf(ctx) {
  const info = ctx.modules?.get?.('musicbox')?.statusInfo?.();
  return Number(info?.service?.port) || 0;
}

async function boxFetch(ctx, pathname, params = {}, timeout = SEARCH_TIMEOUT) {
  const port = portOf(ctx);
  if (!port) throw new AppError(ErrorCode.ENGINE_ERROR, '多平台音乐服务未在运行', 503);
  const url = new URL(`http://127.0.0.1:${port}/m/musicbox${pathname}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      for (const one of v) {
        if (one !== undefined && one !== null && one !== '') url.searchParams.append(k, String(one));
      }
    } else {
      url.searchParams.set(k, String(v));
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        accept: pathname === '/search' ? 'text/html' : 'application/json',
        'user-agent': 'wanyuan-musicbox/1.0'
      }
    });
    const text = await resp.text();
    if (!resp.ok) throw new Error(`musicbox HTTP ${resp.status}`);
    return { text, contentType: String(resp.headers.get('content-type') || '') };
  } catch (err) {
    if (err?.name === 'AbortError') throw new AppError(ErrorCode.ENGINE_ERROR, '多平台音乐服务超时', 504);
    throw new AppError(ErrorCode.ENGINE_ERROR, `多平台音乐服务不可用：${err.message}`, 503);
  } finally {
    clearTimeout(timer);
  }
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function attr(block, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(block);
  return m ? decodeEntities(m[1] ?? m[2] ?? '') : '';
}

/** 从搜索结果页的 <li class="song-card" data-*> 里提取结构化字段。 */
export function parseSongCards(html) {
  const out = [];
  const re = /<li\b[^>]*class\s*=\s*["'][^"']*\bsong-card\b[^"']*["'][^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const block = m[0];
    const source = attr(block, 'data-source');
    const id = attr(block, 'data-id');
    const name = attr(block, 'data-name');
    if (!source || !id || !name) continue;
    const extraRaw = attr(block, 'data-extra');
    let extra = {};
    try {
      extra = extraRaw ? JSON.parse(extraRaw) : {};
    } catch {
      extra = {};
    }
    out.push({
      id,
      source,
      sourceName: SOURCE_NAMES[source] || source,
      title: name,
      artist: attr(block, 'data-artist'),
      album: attr(block, 'data-album'),
      duration: Number(attr(block, 'data-duration')) || 0,
      cover: attr(block, 'data-cover'),
      extra
    });
  }
  return out;
}

function streamPathOf(song) {
  const q = new URLSearchParams();
  q.set('stream', '1');
  q.set('id', song.id);
  q.set('source', song.source);
  q.set('name', song.title || '');
  q.set('artist', song.artist || '');
  if (song.album) q.set('album', song.album);
  if (song.cover) q.set('cover', song.cover);
  q.set('extra', JSON.stringify(song.extra || {}));
  return `/m/musicbox/download?${q.toString()}`;
}

function trackOf(song) {
  return {
    ...song,
    provider: 'musicbox',
    id: `box_${song.source}_${song.id}`,
    boxId: song.id,
    streamPath: streamPathOf(song)
  };
}

export async function searchMusicBox(ctx, { q, limit = 20, sources = DEFAULT_SOURCES } = {}) {
  const keyword = String(q || '').trim();
  if (!keyword) return { online: true, songs: [] };
  let src = (Array.isArray(sources) ? sources : String(sources || '').split(','))
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean);
  if (!src.length || src.includes('all')) src = DEFAULT_SOURCES;
  const { text } = await boxFetch(ctx, '/search', {
    q: keyword,
    type: 'song',
    sources: (src.length ? src : DEFAULT_SOURCES),
    page_size: Math.max(1, Math.min(50, Number(limit) || 20))
  }, SEARCH_TIMEOUT);
  return { online: true, songs: parseSongCards(text).slice(0, Math.max(1, Number(limit) || 20)).map(trackOf) };
}

function norm(text) {
  return String(text || '').toLowerCase().replace(/[\s（）()【】\[\]·・,，&/+-]/g, '');
}

/** 同名同歌手优先；找不到精确匹配时允许「歌名包含」的现场版/翻唱，但排在后面。 */
function scoreCandidate(song, name, artist) {
  const n = norm(name);
  const a = norm(artist);
  const sn = norm(song.title);
  const sa = norm(song.artist);
  let score = 0;
  let titleHit = false;
  if (sn === n) { score += 100; titleHit = true; }
  else if (sn.includes(n) || n.includes(sn)) { score += 45; titleHit = true; }
  if (a && sa === a) score += 60;
  else if (a && (sa.includes(a) || a.includes(sa))) score += 25;
  if (/live|伴奏|翻唱|dj|remix/i.test(song.title)) score -= 20;
  // 同一首歌多平台都有时，优先直链更稳的酷我/QQ/咪咕；只做小幅加权，不压过标题/歌手匹配。
  score += ({ kuwo: 12, qq: 10, migu: 8, kugou: 4, netease: 2 })[song.source] || 0;
  return { score, titleHit };
}

export async function resolveMusicBox(ctx, { name, artist, prefer = DEFAULT_SOURCES, limit = 8 } = {}) {
  const title = String(name || '').trim();
  if (!title) throw new AppError(ErrorCode.BAD_REQUEST, '缺少歌名 name', 400);
  const q = [title, String(artist || '').trim()].filter(Boolean).join(' ');
  let src = (Array.isArray(prefer) ? prefer : String(prefer || '').split(','))
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean);
  if (!src.length || src.includes('all')) src = DEFAULT_SOURCES;
  const { songs } = await searchMusicBox(ctx, {
    q,
    limit: Math.max(8, Math.min(30, Number(limit) || 8)),
    sources: src.length ? src : DEFAULT_SOURCES
  });
  const ranked = songs
    .map((song) => ({ song, ...scoreCandidate(song, title, artist) }))
    .filter((x) => x.titleHit && x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  for (const { song } of ranked) {
    try {
      const { text } = await boxFetch(ctx, '/inspect', {
        id: song.boxId,
        source: song.source,
        name: song.title,
        artist: song.artist,
        extra: JSON.stringify(song.extra || {})
      }, INSPECT_TIMEOUT);
      const info = JSON.parse(text);
      if (info && info.valid && info.url) {
        return { ...song, valid: true, bitrate: info.bitrate || '', size: info.size || '', resolvedUrl: info.url };
      }
    } catch {
      /* 单个平台解析失败就试下一个 */
    }
  }
  throw new AppError(ErrorCode.NOT_FOUND, '多平台都没有解析到可播地址', 404);
}

export function registerMusic(router, ctx) {
  router.add('GET', '/api/v1/music/status', async () => {
    const port = portOf(ctx);
    return { online: Boolean(port), port, sources: DEFAULT_SOURCES.map((id) => ({ id, name: SOURCE_NAMES[id] || id })) };
  });

  router.add('GET', '/api/v1/music/search', async (req, url) => searchMusicBox(ctx, {
    q: url.searchParams.get('q') || url.searchParams.get('keywords') || '',
    limit: url.searchParams.get('limit') || 20,
    sources: url.searchParams.get('sources') || ''
  }));

  router.add('GET', '/api/v1/music/resolve', async (req, url) => resolveMusicBox(ctx, {
    name: url.searchParams.get('name') || url.searchParams.get('title') || '',
    artist: url.searchParams.get('artist') || '',
    prefer: url.searchParams.get('prefer') || '',
    limit: url.searchParams.get('limit') || 8
  }));
}
