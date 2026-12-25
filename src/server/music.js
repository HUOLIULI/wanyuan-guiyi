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
import { detectMusicContainerIssue } from '../core/music-open.js';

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
const ALL_SOURCES = ['kuwo', 'qq', 'migu', 'kugou', 'netease'];
// 自动搜索/换源跳过咪咕：它的搜索接口会挂到 20s 以上，手动点“咪咕”仍可单独试。
const DEFAULT_SOURCES = ['kuwo', 'qq', 'kugou', 'netease'];
const SEARCH_TIMEOUT = 12_000;
const INSPECT_TIMEOUT = 15_000;
const LYRIC_TIMEOUT = 12_000;

function lyricUsable(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  // musicbox / LX 有时会回一句英文提示或「纯音乐」，别把它当成歌词渲染。
  return !/lyrics?\s+not\s+found|not\s+found\s+in\s+library|no\s+lyrics|纯音乐|instrumental/i.test(s);
}

async function fetchJson(url, timeout = LYRIC_TIMEOUT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/json', 'user-agent': 'wanyuan-lyrics/1.0' }
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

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

export function streamPathOf(song) {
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

export async function searchMusicBox(ctx, { q, limit = 20, page = 1, sources = DEFAULT_SOURCES } = {}) {
  const keyword = String(q || '').trim();
  if (!keyword) return { online: true, songs: [], page: 1, hasMore: false };
  const per = Math.max(1, Math.min(50, Number(limit) || 20));
  const pg = Math.max(1, Number(page) || 1);
  let src = (Array.isArray(sources) ? sources : String(sources || '').split(','))
    .map((x) => String(x || '').trim().toLowerCase())
    .filter(Boolean);
  if (!src.length || src.includes('all')) src = DEFAULT_SOURCES;
  // 上游 /search 一次返回各平台的全部结果（其 page_size 参数并不参与截断）。
  // 想要第 N 页就先把前 N 页一次取回，再在本机切片，避免“翻页等于重搜”造成重复行。
  // 多取一页做预判：只取 per*pg 时，第 1 页刚好满页却无法判断后面还有没有，
  // 前端会误以为只有一页。多要一页只用于 hasMore，不展示。
  const { text } = await boxFetch(ctx, '/search', {
    q: keyword,
    type: 'song',
    sources: (src.length ? src : DEFAULT_SOURCES),
    page_size: Math.min(300, per * (pg + 1))
  }, SEARCH_TIMEOUT);
  const all = parseSongCards(text).map(trackOf);
  const start = (pg - 1) * per;
  const songs = all.slice(start, start + per);
  return { online: true, songs, page: pg, pageSize: per, total: all.length, hasMore: start + per < all.length };
}

/** 推荐歌单：musicbox 的 /recommend 是服务端渲染页，卡片 URL 里已经带齐
 *  cover/creator/id/link，解析成 JSON 后前端就能直接展示和点开。 */
const REC_TTL = 10 * 60_000;
const recCache = new Map();

function playlistFromOnclick(raw, base) {
  let text = String(raw || '').trim();
  if (!text) return null;
  text = text.replace(/\\u([0-9a-fA-F]{4})/g, function (_, hex) { return String.fromCharCode(parseInt(hex, 16)); }).replace(/\\\//g, '/');
  const m = /navigateTo\(\s*['"]([^'"]+)['"]/.exec(text);
  if (!m) return null;
  let u;
  try { u = new URL(m[1], base || 'http://musicbox.local'); } catch { return null; }
  const id = u.searchParams.get('id') || '';
  const name = u.searchParams.get('name') || '';
  if (!id || !name) return null;
  const source = u.searchParams.get('source') || '';
  return {
    id,
    name,
    source,
    sourceName: SOURCE_NAMES[source] || source || '推荐',
    cover: u.searchParams.get('cover') || '',
    creator: u.searchParams.get('creator') || '',
    link: u.searchParams.get('link') || '',
    // 详情请求必须把上游页给的参数原样带回去，少一个 cover 就会被上游当非法链接。
    query: Object.fromEntries(u.searchParams.entries())
  };
}

export function parseRecommendCards(html) {
  const out = [];
  const seen = new Set();
  const re = /<div\b[^>]*class\s*=\s*["'][^"']*\bplaylist-card\b[^"']*["'][^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const one = playlistFromOnclick(attr(m[0], 'onclick'));
    if (!one || seen.has(one.source + '|' + one.id)) continue;
    seen.add(one.source + '|' + one.id);
    out.push(one);
  }
  return out;
}

export async function recommendMusicBox(ctx, { limit = 12, sources = DEFAULT_SOURCES, refresh = false } = {}) {
  const per = Math.max(1, Math.min(36, Number(limit) || 12));
  const src = (Array.isArray(sources) ? sources : String(sources || '').split(','))
    .map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  const key = `${per}|${src.join(',') || 'default'}`;
  const hit = recCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < REC_TTL) return { online: true, playlists: hit.items.slice(0, per), cached: true };
  const { text } = await boxFetch(ctx, '/recommend', {
    sources: (src.length ? src : DEFAULT_SOURCES)
  }, SEARCH_TIMEOUT);
  const all = parseRecommendCards(text);
  recCache.set(key, { at: Date.now(), items: all });
  return { online: true, playlists: all.slice(0, per), total: all.length };
}

export async function playlistMusicBox(ctx, { source, id, name, cover, creator, link } = {}) {
  if (!source || !id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少歌单 source/id', 400);
  const { text } = await boxFetch(ctx, '/playlist', { source, id, name, cover, creator, link }, SEARCH_TIMEOUT);
  const songs = parseSongCards(text);
  return { online: true, source, id, name: name || '', songs, total: songs.length };
}

/** 歌词：musicbox 的 /lyric 直接回 LRC 文本，前端按时间轴渲染。
 *  extra 必须原样带回，部分平台（QQ/酷狗）缺它就拿不到歌词。 */
export async function lyricsMusicBox(ctx, { id, source, name, artist, album, extra } = {}) {
  if (!source || !id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少歌曲 source/id', 400);
  let parsed = {};
  if (extra) {
    try {
      parsed = typeof extra === 'string' ? JSON.parse(extra) : extra;
    } catch {
      parsed = {};
    }
  }
  const { text } = await boxFetch(ctx, '/lyric', {
    id,
    source,
    name: name || '',
    artist: artist || '',
    album: album || '',
    extra: JSON.stringify(parsed || {})
  }, INSPECT_TIMEOUT);
  return {
    online: true,
    provider: 'musicbox',
    source,
    id,
    format: /\[\d{1,2}:\d{2}/.test(text) ? 'lrc' : 'text',
    lrc: String(text || '').trim()
  };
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

/**
 * LRCLIB：免费、无需登录的公共歌词库，中文歌覆盖不错，还能直接给逐行时间轴。
 * 作为当前平台之外最稳定的公共兜底，专门解决「换源能播但歌词空着」。
 */
export async function lyricsLrclib({ name, artist, album, duration } = {}) {
  const title = String(name || '').trim();
  if (!title) throw new AppError(ErrorCode.BAD_REQUEST, '缺少歌名 name', 400);
  const picks = [];
  const queries = [];
  const q1 = new URL('https://lrclib.net/api/search');
  q1.searchParams.set('track_name', title);
  if (artist) q1.searchParams.set('artist_name', String(artist).trim());
  queries.push(q1);
  const q2 = new URL('https://lrclib.net/api/search');
  q2.searchParams.set('q', [title, String(artist || '').trim()].filter(Boolean).join(' '));
  queries.push(q2);
  for (const url of queries) {
    let rows = [];
    try {
      rows = await fetchJson(url);
    } catch {
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || row.instrumental) continue;
      const text = row.syncedLyrics || row.plainLyrics || '';
      if (!lyricUsable(text)) continue;
      const n = norm(title);
      const a = norm(artist);
      const rn = norm(row.trackName || row.name);
      const ra = norm(row.artistName);
      let score = 0;
      let titleHit = false;
      if (rn === n) { score += 100; titleHit = true; }
      else if (rn.includes(n) || n.includes(rn)) { score += 45; titleHit = true; }
      if (!titleHit) continue;
      if (a && ra === a) score += 60;
      else if (a && (ra.includes(a) || a.includes(ra))) score += 25;
      if (row.syncedLyrics) score += 20;
      if (album && norm(row.albumName) === norm(album)) score += 15;
      const d = Number(row.duration) || 0;
      const want = Number(duration) || 0;
      if (d && want) {
        const diff = Math.abs(d - want);
        if (diff <= 3) score += 25;
        else if (diff <= 10) score += 10;
        else if (diff > 90) score -= 25;
      }
      picks.push({ score, row, text: row.syncedLyrics || row.plainLyrics });
    }
    if (picks.length) break;
  }
  picks.sort((x, y) => y.score - x.score);
  const best = picks[0];
  if (!best) throw new AppError(ErrorCode.NOT_FOUND, 'LRCLIB 没有匹配歌词', 404);
  return {
    online: true,
    provider: 'lrclib',
    source: 'lrclib',
    id: String(best.row.id || ''),
    title: best.row.trackName || best.row.name || title,
    artist: best.row.artistName || artist || '',
    album: best.row.albumName || album || '',
    format: best.row.syncedLyrics ? 'lrc' : 'text',
    lrc: String(best.text || '').trim()
  };
}

/**
 * 统一歌词兜底：先试当前平台，再 LRCLIB，最后按同名曲目扫其他平台。
 * 任何单条渠道失败都不会让整次请求失败，只有全部渠道都空才 404。
 */
export async function lyricsAny(ctx, { id, source, name, artist, album, duration, extra } = {}) {
  const title = String(name || '').trim();
  if (!title) throw new AppError(ErrorCode.BAD_REQUEST, '缺少歌名 name', 400);
  const errors = [];
  if (id && source) {
    try {
      const got = await lyricsMusicBox(ctx, { id, source, name: title, artist, album, extra });
      if (lyricUsable(got.lrc)) return got;
      errors.push('当前平台无歌词');
    } catch (err) {
      errors.push(`当前平台：${err.message}`);
    }
  }
  try {
    return await lyricsLrclib({ name: title, artist, album, duration });
  } catch (err) {
    errors.push(`LRCLIB：${err.message}`);
  }
  try {
    const { songs } = await searchMusicBox(ctx, {
      q: [title, String(artist || '').trim()].filter(Boolean).join(' '),
      limit: 12,
      sources: DEFAULT_SOURCES
    });
    const ranked = (songs || [])
      .map((song) => ({ song, ...scoreCandidate(song, title, artist) }))
      .filter((x) => x.titleHit && x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);
    for (const { song } of ranked) {
      if (id && source && song.source === source && String(song.boxId || song.id || '').includes(String(id))) continue;
      try {
        const got = await lyricsMusicBox(ctx, {
          id: song.boxId || song.id,
          source: song.source,
          name: song.title,
          artist: song.artist,
          album: song.album,
          extra: song.extra ? JSON.stringify(song.extra) : ''
        });
        if (lyricUsable(got.lrc)) return got;
      } catch {
        /* 单个平台失败继续下一个 */
      }
    }
  } catch (err) {
    errors.push(`多平台：${err.message}`);
  }
  throw new AppError(ErrorCode.NOT_FOUND, `多个渠道都没有歌词${errors.length ? `（${errors.slice(0, 3).join('；')}）` : ''}`, 404);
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
  const failed = [];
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
        // 加密容器/不支持格式：不 return，继续下一个候选，把原因累计到最终错误里，
        // 否则会退化成一句笼统的 MUSIC_NOT_FOUND（V53 缺陷 D2）。
        try {
          assertPlayableContainer(info);
        } catch (err) {
          failed.push({ source: song.source, code: err.code, reason: err.message });
          continue;
        }
        return { ...song, valid: true, bitrate: info.bitrate || '', size: info.size || '', resolvedUrl: info.url };
      }
    } catch {
      /* 单个平台解析失败就试下一个 */
    }
  }
  if (failed.length) {
    // 全部候选都因为加密/格式被拒：返回可行动的错误，而不是「没找到」。
    throw new AppError(failed[0].code, `${failed[0].reason}（已尝试 ${failed.length} 个候选音源）`, 415, { failed });
  }
  throw new AppError(ErrorCode.NOT_FOUND, '多平台都没有解析到可播地址', 404);
}

/**
 * 加密/DRM 容器与不支持格式的「拿到就拒绝」判据。
 *
 * 为什么必须在服务端拦：上游 Go 模块对 `.mgg`/`.mflac` 这类酷我加密容器会返回
 * `valid:true` + 直链 + HTTP 200/206，字节能下载但没有音频魔数，ffprobe/ffmpeg 直接
 * `Invalid data found`。如果照着 valid 就下发，前端会得到「看起来成功、实际播不了」的
 * 假可播地址（V45 实测），而歌名兜底还会在第一个加密候选处停止，不再尝试下一个平台。
 *
 * 策略：识别到加密容器 → 抛 MUSIC_ENCRYPTED_CONTAINER(415) 让调用方换源；不做任何解密
 * （DRM/版权边界）。识别到不支持格式 → MUSIC_UNSUPPORTED_FORMAT(415)。
 */
function containerIssueOf(info = {}) {
  const issue = detectMusicContainerIssue({
    url: info.url,
    directUrl: info.directUrl,
    message: info.msg || info.message,
    ext: info.ext,
    format: info.format,
    contentType: info.contentType
  });
  return issue;
}

function assertPlayableContainer(info = {}) {
  const issue = containerIssueOf(info);
  if (!issue) return null;
  const url = String(info.url || info.directUrl || '');
  if (issue.kind === 'encrypted') {
    throw new AppError('MUSIC_ENCRYPTED_CONTAINER',
      `音源返回加密容器（${issue.marker || 'encrypted'}），不做解密，请换音源`, 415, { url, reason: issue.reason });
  }
  throw new AppError('MUSIC_UNSUPPORTED_FORMAT',
    `音源返回不支持的格式（${issue.marker || 'unsupported'}）`, 415, { url, reason: issue.reason });
}

const COPYRIGHT_HINT_RE = /版权|会员|付费|vip|无权限|无权|未授权|下架|copyright|license|forbidden/i;

/**
 * 按「音源 + 歌曲 id」解析可播地址。与 resolveMusicBox（按歌名搜索+匹配）互补：
 * 开放 API 拿到的是稳定 id，不应再靠歌名模糊搜索。
 * 返回的 streamPath 是本机 musicbox 转发地址（带 Range），directUrl 是上游临时直链。
 */
export async function inspectMusicBox(ctx, song = {}) {
  const source = String(song.source || '').trim().toLowerCase();
  const id = String(song.id || '').trim();
  if (!source || !id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 source 与 id', 400);
  let extra = song.extra;
  if (typeof extra === 'string') {
    try { extra = extra ? JSON.parse(extra) : {}; } catch { extra = {}; }
  } else if (!extra || typeof extra !== 'object') {
    extra = {};
  }
  const { text } = await boxFetch(ctx, '/inspect', {
    id,
    source,
    name: song.name || song.title || '',
    artist: song.artist || '',
    album: song.album || '',
    extra: JSON.stringify(extra)
  }, INSPECT_TIMEOUT);
  let info;
  try {
    info = JSON.parse(text);
  } catch {
    throw new AppError(ErrorCode.PARSE_ERROR, '音乐源返回了无法解析的播放信息', 502);
  }
  if (!info || info.valid !== true || !info.url) {
    const reason = String(info?.msg || info?.message || '当前音源没有返回可用播放地址');
    if (COPYRIGHT_HINT_RE.test(reason)) {
      // 用独立 code，开放接口据此把「无版权/需会员」和「源挂了/超时」分开。
      throw new AppError('MUSIC_NO_COPYRIGHT', reason, 403);
    }
    throw new AppError(ErrorCode.NOT_FOUND, reason, 404);
  }
  // valid:true + 加密容器 = 假可播：显式音源路径也拒绝并给 415，由调用方决定是否换源。
  assertPlayableContainer(info);
  return {
    id,
    source,
    sourceName: SOURCE_NAMES[source] || source,
    title: song.title || song.name || '',
    artist: song.artist || '',
    album: song.album || '',
    duration: Number(info.duration || song.duration) || 0,
    bitrate: info.bitrate || '',
    size: info.size || '',
    directUrl: String(info.url || ''),
    streamPath: streamPathOf({
      id,
      source,
      title: song.title || song.name || '',
      artist: song.artist || '',
      album: song.album || '',
      cover: song.cover || '',
      extra
    })
  };
}

export function registerMusic(router, ctx) {
  router.add('GET', '/api/v1/music/status', async () => {
    const port = portOf(ctx);
    const lxInfo = ctx.modules?.get?.('music')?.statusInfo?.();
    const lxPort = lxInfo?.service?.port;
    return {
      online: Boolean(port),
      port,
      // 前端“手动换源”只认这一份清单：LX 是完整曲库，musicbox 是跨平台兜底，
      // 每个平台单独可点，避免把“自动换源”做成盲盒。
      providers: [
        { id: 'lx', name: '同步曲库', kind: 'library', online: Boolean(lxPort) },
        ...ALL_SOURCES.map((id) => ({ id, name: SOURCE_NAMES[id] || id, kind: 'platform', online: Boolean(port) }))
      ],
      sources: ALL_SOURCES.map((id) => ({ id, name: SOURCE_NAMES[id] || id }))
    };
  });

  router.add('GET', '/api/v1/music/search', async (req, url) => searchMusicBox(ctx, {
    q: url.searchParams.get('q') || url.searchParams.get('keywords') || '',
    limit: url.searchParams.get('limit') || 20,
    page: url.searchParams.get('page') || 1,
    sources: url.searchParams.get('sources') || ''
  }));

  router.add('GET', '/api/v1/music/recommend', async (req, url) => recommendMusicBox(ctx, {
    limit: url.searchParams.get('limit') || 12,
    sources: url.searchParams.get('sources') || '',
    refresh: String(url.searchParams.get('refresh') || '') === '1'
  }));

  router.add('GET', '/api/v1/music/playlist', async (req, url) => playlistMusicBox(ctx, {
    source: url.searchParams.get('source') || '',
    id: url.searchParams.get('id') || '',
    name: url.searchParams.get('name') || '',
    cover: url.searchParams.get('cover') || '',
    creator: url.searchParams.get('creator') || '',
    link: url.searchParams.get('link') || ''
  }));

  router.add('GET', '/api/v1/music/resolve', async (req, url) => resolveMusicBox(ctx, {
    name: url.searchParams.get('name') || url.searchParams.get('title') || '',
    artist: url.searchParams.get('artist') || '',
    prefer: url.searchParams.get('prefer') || '',
    limit: url.searchParams.get('limit') || 8
  }));

  router.add('GET', '/api/v1/music/lyrics', async (req, url) => lyricsMusicBox(ctx, {
    id: url.searchParams.get('id') || '',
    source: url.searchParams.get('source') || '',
    name: url.searchParams.get('name') || '',
    artist: url.searchParams.get('artist') || '',
    album: url.searchParams.get('album') || '',
    extra: url.searchParams.get('extra') || ''
  }));

  router.add('GET', '/api/v1/music/lyrics/any', async (req, url) => lyricsAny(ctx, {
    id: url.searchParams.get('id') || '',
    source: url.searchParams.get('source') || '',
    name: url.searchParams.get('name') || '',
    artist: url.searchParams.get('artist') || '',
    album: url.searchParams.get('album') || '',
    duration: url.searchParams.get('duration') || '',
    extra: url.searchParams.get('extra') || ''
  }));
}
