/**
 * MV 聚合：完整 MV 优先，iTunes 官方试看兜底。
 *
 * 三个源各管一段，不互相冒充：
 * - B 站：搜索页 + 官方 playurl，拿到的是完整 MP4，适合华语/日韩 MV；
 * - 网易云：cloudsearch + mv/detail，返回完整 MP4，适合欧美与部分华语；
 * - iTunes：只有 previewUrl，明确标成「试看」，用来补封面与缺歌。
 *
 * B 站 API 在无 Cookie 时会 412，所以服务端请求统一带 `buvid3=0` 和
 * `Referer: https://www.bilibili.com/`；播放 CDN 还要 UA，代理层会补。
 */
import { AppError, ErrorCode } from '../core/errors.js';

const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const NETEASE_SEARCH = 'https://music.163.com/api/cloudsearch/pc';
const NETEASE_DETAIL = 'https://music.163.com/api/mv/detail';
const BILI_SEARCH = 'https://search.bilibili.com/all';
const BILI_VIEW = 'https://api.bilibili.com/x/web-interface/view';
const BILI_PLAYURL = 'https://api.bilibili.com/x/player/playurl';

const CACHE_TTL = 10 * 60_000;
const REQUEST_TIMEOUT = 15_000;
// 首页按批次轮换，避免「加载下一页」只是重复第一屏。
const FEED_BATCHES = [
  {
    ne: ['Taylor Swift', 'BTS', '邓紫棋', '林俊杰'],
    bi: ['周杰伦 官方MV', '林俊杰 官方MV', '邓紫棋 官方MV'],
    it: ['Dua Lipa', 'Billie Eilish', '米津玄師']
  },
  {
    ne: ['周杰伦', '陈奕迅', '孙燕姿', '五月天'],
    bi: ['陈奕迅 官方MV', '五月天 官方MV', '孙燕姿 官方MV'],
    it: ['Adele', 'Ed Sheeran', 'The Weeknd']
  },
  {
    ne: ['薛之谦', '张杰', '李荣浩', '毛不易'],
    bi: ['薛之谦 官方MV', '李荣浩 官方MV', '毛不易 官方MV'],
    it: ['Bruno Mars', 'Ariana Grande', 'Coldplay']
  },
  {
    ne: ['王菲', '张学友', '刘德华', '周深'],
    bi: ['周深 官方MV', '王菲 官方MV', '张学友 官方MV'],
    it: ['Michael Jackson', 'Queen', 'Maroon 5']
  },
  {
    ne: ['BLACKPINK', 'TWICE', '少女时代', '宇多田ヒカル'],
    bi: ['BLACKPINK 官方MV', 'TWICE 官方MV', '米津玄師 官方MV'],
    it: ['BLACKPINK', 'TWICE', 'Utada Hikaru']
  },
  {
    ne: ['蔡依林', '王力宏', '陶喆', '方大同'],
    bi: ['蔡依林 官方MV', '王力宏 官方MV', '陶喆 官方MV'],
    it: ['Jay Chou', 'JJ Lin', 'G.E.M.']
  }
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const BILI_HEADERS = {
  'user-agent': UA,
  referer: 'https://www.bilibili.com/',
  cookie: 'buvid3=0',
  'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
};
const NETEASE_HEADERS = {
  'user-agent': UA,
  referer: 'https://music.163.com/',
  accept: 'application/json'
};

// 不是 MV 正片的内容：访谈、花絮、现场、翻唱、教程、混剪等。
const MV_BAD = /访谈|采访|面对面|专访|对话|独家|问候|预告|花絮|幕后|排练|纪录片|现场|live|演唱会|音乐会|音乐节|舞台|翻唱|cover|教学|吉他|钢琴|伴奏|消音|和声|rewrite|remix|dj|串烧|混剪|合集|盘点|排行|top\s*\d|解说|reaction|测评|锐评|分析|乐评|片段|直拍|饭拍|翻跳|舞蹈|练习室|音高|调音|鬼畜|搞笑|模仿|清唱|口琴|小提琴|古筝|二胡|萨克斯|instrumental|karaoke|动态歌词|无损|修复|升频|8d|环绕|慢速|加速|tutorial/i;

const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value) {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 160) cache.delete(cache.keys().next().value);
}

async function fetchWithTimeout(url, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function httpJson(url, headers = {}) {
  const resp = await fetchWithTimeout(url, { headers });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

function decodeHtml(value) {
  return String(value || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      try {
        return Number.isFinite(n) ? String.fromCodePoint(n) : all;
      } catch {
        return all;
      }
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[code.toLowerCase()] || all;
  });
}

function norm(value) {
  return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function parseClock(value) {
  const m = String(value || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return 0;
  if (m[3]) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number(m[1]) * 60 + Number(m[2]);
}

function interleave(lists) {
  const out = [];
  const max = Math.max(0, ...lists.map((list) => list.length));
  for (let i = 0; i < max; i += 1) {
    for (const list of lists) {
      if (list[i]) out.push(list[i]);
    }
  }
  return out;
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const key = norm(item.artist) + '|' + norm(item.title).replace(/^官方mv/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}


function queryMatches(term, ...fields) {
  const q = String(term || '').toLowerCase().replace(/[\s\-_.·]/g, '');
  if (!q) return true;
  const hay = fields.filter(Boolean).join(' ').toLowerCase().replace(/[\s\-_.·]/g, '');
  if (hay.includes(q)) return true;
  const tokens = String(term || '').toLowerCase().split(/\s+/).map((t) => t.replace(/[\-_.·]/g, '')).filter((t) => t.length >= 2);
  return tokens.length > 0 && tokens.every((t) => hay.includes(t));
}


function preferArtist(list, term) {
  const q = String(term || '').toLowerCase().replace(/[\s\-_.·]/g, '');
  // 两字以内更可能是歌名（如「稻香」「晴天」），不能拿歌手匹配去砍结果。
  if (!q || q.length < 3) return list;
  const hits = list.filter((item) => item.artistFromTitle !== false && String(item.artist || '').toLowerCase().replace(/[\s\-_.·]/g, '').includes(q));
  return hits.length ? hits : list;
}


function rankByQuery(list, term) {
  const q = String(term || '').toLowerCase().replace(/[\s\-_.·]/g, '');
  if (!q) return list;
  return list.map((item, index) => {
    const title = String(item.title || '').toLowerCase().replace(/[\s\-_.·]/g, '');
    const artist = String(item.artist || '').toLowerCase().replace(/[\s\-_.·]/g, '');
    let score = 0;
    if (title === q) score += 6;
    else if (title.startsWith(q)) score += 4;
    else if (title.includes(q)) score += 2;
    if (artist === q) score += 3;
    else if (artist.includes(q)) score += 1;
    if (item.full) score += 0.5;
    return { item, index, score };
  }).sort((a, b) => b.score - a.score || a.index - b.index).map((x) => x.item);
}

/* ---------------- iTunes：只做试看兜底 ---------------- */

export function normalizeMv(item) {
  if (!item || !item.previewUrl || !item.trackId) return null;
  const cover = String(item.artworkUrl100 || '').replace(/\/100x100bb\.(jpg|png)$/i, '/600x600bb.$1');
  return {
    id: 'itunes-' + item.trackId,
    title: item.trackName || '未命名 MV',
    artist: item.artistName || '',
    album: item.collectionName || '',
    cover,
    duration: Math.round((Number(item.trackTimeMillis) || 0) / 1000),
    stream: item.previewUrl,
    pageUrl: item.trackViewUrl || '',
    releaseDate: item.releaseDate || '',
    genre: item.primaryGenreName || '',
    source: 'iTunes',
    kind: 'mv',
    mode: 'stream',
    full: false,
    preview: true,
    quality: '试看'
  };
}

async function searchItunes(term, limit, country = 'us', page = 1) {
  const key = `itunes|${country}|${limit}|${page}|${term}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const url = new URL(ITUNES_SEARCH);
  url.searchParams.set('term', term);
  url.searchParams.set('entity', 'musicVideo');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('offset', String((Math.max(1, page) - 1) * limit));
  url.searchParams.set('country', country);
  url.searchParams.set('lang', 'zh_cn');
  const resp = await fetchWithTimeout(url, {
    headers: { accept: 'application/json', 'user-agent': 'wanyuan-mv/2.0' }
  });
  if (!resp.ok) throw new Error(`iTunes HTTP ${resp.status}`);
  const data = await resp.json();
  const list = dedupe(preferArtist((Array.isArray(data?.results) ? data.results : []).filter((item) => queryMatches(term, item.trackName, item.artistName)).map(normalizeMv), term));
  cacheSet(key, list);
  return list;
}

/* ---------------- 网易云：完整 MV ---------------- */

export function normalizeNeteaseMv(item) {
  if (!item || !item.id || !item.name) return null;
  const title = String(item.name).trim();
  const duration = Math.round((Number(item.duration) || 0) / 1000);
  if (duration < 30 || duration > 1800) return null;
  if (MV_BAD.test(title)) return null;
  return {
    id: 'netease-' + item.id,
    title,
    artist: item.artistName || '',
    album: '',
    cover: item.cover || '',
    duration,
    stream: '',
    pageUrl: 'https://music.163.com/mv?id=' + item.id,
    releaseDate: item.publishTime || '',
    genre: '',
    source: '网易云',
    kind: 'mv',
    mode: 'play',
    playId: String(item.id),
    full: true,
    preview: false,
    quality: '高清'
  };
}

async function searchNetease(term, limit, page = 1) {
  const key = `netease|${limit}|${page}|${term}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const url = new URL(NETEASE_SEARCH);
  url.searchParams.set('s', term);
  url.searchParams.set('type', '1004');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('offset', String((Math.max(1, page) - 1) * limit));
  const data = await httpJson(url, NETEASE_HEADERS);
  const raw = data?.result?.mvs;
  const list = dedupe(preferArtist((Array.isArray(raw) ? raw : []).filter((item) => queryMatches(term, item.name, item.artistName)).map(normalizeNeteaseMv).filter(Boolean), term));
  cacheSet(key, list);
  return list;
}

async function resolveNetease(id, quality = '1080') {
  const url = new URL(NETEASE_DETAIL);
  url.searchParams.set('id', String(id));
  const data = await httpJson(url, NETEASE_HEADERS);
  const brs = data?.data?.brs || {};
  const order = String(quality) === '480' ? ['480', '240'] : ['1080', '720', '480', '240'];
  const picked = order.find((q) => brs[q]) || Object.keys(brs)[0];
  if (!picked) throw new AppError(ErrorCode.ENGINE_ERROR, '网易云这条 MV 没有返回播放地址', 502);
  return {
    id: 'netease-' + id,
    source: '网易云',
    url: brs[picked],
    quality: picked === '1080' ? '1080P' : picked + 'P',
    duration: Math.round((Number(data?.data?.duration) || 0) / 1000),
    title: data?.data?.name || '',
    pageUrl: 'https://music.163.com/mv?id=' + id,
    full: true
  };
}

/* ---------------- B 站：完整 MV ---------------- */

function biliTitleParts(raw, author) {
  const full = decodeHtml(raw).trim();
  let title = full;
  let artist = '';

  // 「【最伟大的作品 | 官方MV 】周杰伦 …」：方括号里是歌名，不是前缀噪音。
  const bracket = full.match(/^【([^】]+)】\s*(.*)$/);
  if (bracket && /官方\s*mv|mv/i.test(bracket[1])) {
    const label = bracket[1]
      .replace(/官方\s*mv/gi, '')
      .replace(/\bmv\b/gi, '')
      .replace(/[|｜].*$/, '')
      .trim();
    const rest = bracket[2].trim();
    if (label) title = label;
    if (rest) {
      const segs = rest.split(/\s+[-–—]\s+/).map((s) => s.trim()).filter(Boolean);
      if (segs.length > 1) {
        artist = segs[segs.length - 1];
        if (!label) title = segs.slice(0, -1).join(' - ').trim();
      } else {
        artist = rest.split(/\s+/)[0] || '';
        if (!label) title = rest;
      }
      if (artist && /《/.test(artist)) artist = artist.split('《')[0].trim();
      if (artist && /》/.test(artist)) artist = artist.split('》').pop().trim();
      if (artist && (artist.length > 24 || /官方|mv|高清|超清|4k|完整版|音乐视频/i.test(artist))) artist = '';
    }
    return { title: title || full, artist };
  }

  title = full.replace(/^【[^】]*】\s*/, '');
  // 只认「 - 歌手」这种明确后缀，不能把「官方｜4K超清」当歌手名。
  const segs = title.split(/\s+[-–—]\s+/).map((s) => s.trim()).filter(Boolean);
  artist = segs.length > 1 ? segs[segs.length - 1] : '';
  if (artist && (artist.length > 24 || /官方|mv|高清|超清|4k|完整版|音乐视频|版$/i.test(artist))) artist = '';
  if (artist) {
    const at = title.lastIndexOf(artist);
    if (at > 0) title = title.slice(0, at).replace(/[\s\-–—|｜]+$/, '').trim();
  }
  // 「G.E.M.邓紫棋《句号》」这种标题，书名号前就是歌手。
  if (!artist) {
    const beforeBook = title.split('《')[0].trim();
    if (beforeBook && beforeBook.length <= 24 && !/官方|mv|高清|超清|4k/i.test(beforeBook)) artist = beforeBook;
  }
  // 「稻香-周杰伦 官方MV」：去掉尾部标记后，再按无空格连字符拆一次。
  title = title.replace(/\s*官方\s*mv\s*$/i, '').trim();
  const dash = title.match(/^(.{1,48}?)\s*[-–—]\s*(.{1,24})$/);
  if (dash && !/mv|高清|超清|4k|版/i.test(dash[2])) {
    title = dash[1].trim();
    artist = dash[2].trim();
  }
  // 去掉标题末尾的「（官方｜4K超清）」技术标注，保留歌名本身。
  title = title.replace(/[（(]\s*官方[^）)]*[）)]\s*$/i, '').trim();
  return { title: title || full, artist };
}

export function parseBiliCards(html, limit = 12) {
  const chunks = String(html || '').split('<div class="bili-video-card"').slice(1);
  const out = [];
  for (const chunk of chunks) {
    const bvid = (chunk.match(/\/video\/(BV[0-9A-Za-z]{10})\//) || [])[1];
    const rawTitle = (chunk.match(/class="bili-video-card__info--tit"[^>]*title="([^"]+)"/) || [])[1];
    const author = decodeHtml((chunk.match(/class="bili-video-card__info--author"[^>]*>([^<]+)</) || [])[1] || '');
    const durationText = (chunk.match(/bili-video-card__stats__duration"[^>]*>([0-9:]+)</) || [])[1];
    if (!bvid || !rawTitle) continue;
    const duration = parseClock(durationText);
    if (duration < 60 || duration > 900) continue;
    const decodedTitle = decodeHtml(rawTitle);
    if (MV_BAD.test(decodedTitle)) continue;
    // 只留官方/高清完整版，避免把翻唱、现场、剪辑混进 MV 列表。
    const officialTitle = /官方\s*mv|官方|音乐视频|完整版/i.test(decodedTitle);
    const officialAuthor = /大家的音乐机|jvr|杰威尔|华纳|索尼|环球|滚石|相信音乐|gem鄧紫棋|gem邓紫棋|邓紫棋|周杰伦|林俊杰/i.test(author);
    if (!officialTitle && !officialAuthor) continue;
    // 官方账号发的不一定是 MV（可能是访谈/花絮），标题里没有 MV 标记就不收。
    if (!officialTitle && !/mv|音乐视频|官方/i.test(decodedTitle)) continue;
    const coverMatch = chunk.match(/<img[^>]+src="([^"]+)"[^>]*alt="/) || chunk.match(/<source[^>]+srcset="([^"]+)"/);
    let cover = coverMatch ? decodeHtml(coverMatch[1]).split('@')[0] : '';
    if (cover.startsWith('//')) cover = 'https:' + cover;
    const parts = biliTitleParts(decodedTitle, author);
    out.push({
      id: 'bili-' + bvid,
      title: parts.title,
      artist: parts.artist || author,
      artistFromTitle: Boolean(parts.artist),
      album: '',
      cover,
      duration,
      stream: '',
      pageUrl: 'https://www.bilibili.com/video/' + bvid + '/',
      releaseDate: '',
      genre: '',
      source: 'B站',
      kind: 'mv',
      mode: 'play',
      playId: bvid,
      full: true,
      preview: false,
      quality: '720P',
      uploader: author
    });
  }
  return out.slice(0, Math.max(1, Number(limit) || 12));
}

async function searchBiliPage(term, limit, page = 1) {
  const key = `bili|${limit}|${page}|${term}`;
  const hit = cacheGet(key);
  if (hit) return hit;
  const url = new URL(BILI_SEARCH);
  url.searchParams.set('keyword', term);
  if (page > 1) url.searchParams.set('page', String(page));
  const resp = await fetchWithTimeout(url, { headers: BILI_HEADERS });
  if (!resp.ok) throw new Error(`B站搜索 HTTP ${resp.status}`);
  const html = await resp.text();
  if (!html.includes('bili-video-card')) throw new Error('B站搜索没有返回视频卡片');
  const list = parseBiliCards(html, limit);
  cacheSet(key, list);
  return list;
}

async function searchBilibili(term, limit, page = 1) {
  // 只搜歌手名时，B 站结果里大量是现场/翻唱；再补一轮「歌手 + 官方MV」，
  // 两页并行后按官方条数收口，避免完整 MV 被淹没。
  const queries = /官方\s*mv/i.test(term) ? [term] : [term, term + ' 官方MV'];
  const pages = await Promise.all(queries.map((q) => searchBiliPage(q, Math.max(6, limit), page).catch(() => [])));
  // 过滤用的是歌手/歌名本身，不能把「官方MV」也算进关键词：
  // 解析后的标题常常只剩「Mojito」，带官方MV 反而会把正常卡全砍掉。
  const baseTerm = term.replace(/官方\s*mv/gi, '').trim() || term;
  return dedupe(preferArtist(interleave(pages).filter((item) => queryMatches(baseTerm, item.title, item.artistFromTitle ? item.artist : '')), baseTerm)).slice(0, Math.max(1, Number(limit) || 12));
}

async function biliJson(url) {
  const data = await httpJson(url, BILI_HEADERS);
  if (Number(data?.code) !== 0) throw new Error(data?.message || `B站接口错误 ${data?.code}`);
  return data.data;
}

function biliQuality(code) {
  const n = Number(code);
  if (n >= 80) return '1080P';
  if (n >= 64) return '720P';
  if (n >= 32) return '480P';
  if (n >= 16) return '360P';
  return '清晰';
}

async function resolveBilibili(bvid) {
  const viewUrl = new URL(BILI_VIEW);
  viewUrl.searchParams.set('bvid', bvid);
  const view = await biliJson(viewUrl);
  const cid = view?.cid || view?.pages?.[0]?.cid;
  if (!cid) throw new AppError(ErrorCode.ENGINE_ERROR, 'B站这条视频没有 cid', 502);
  const playUrl = new URL(BILI_PLAYURL);
  playUrl.searchParams.set('bvid', bvid);
  playUrl.searchParams.set('cid', String(cid));
  playUrl.searchParams.set('qn', '80');
  playUrl.searchParams.set('fnval', '1');
  playUrl.searchParams.set('fourk', '1');
  const play = await biliJson(playUrl);
  const url = play?.durl?.[0]?.url;
  if (!url) throw new AppError(ErrorCode.ENGINE_ERROR, 'B站这条视频没有返回完整播放地址', 502);
  return {
    id: 'bili-' + bvid,
    source: 'B站',
    url,
    quality: biliQuality(play?.quality),
    duration: Math.round(Number(view?.duration) || 0),
    title: view?.title || '',
    pageUrl: 'https://www.bilibili.com/video/' + bvid + '/',
    full: true
  };
}

export async function resolveMusicVideo({ id, quality = '1080' } = {}) {
  const raw = String(id || '').trim();
  if (!raw) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 MV id', 400);
  if (raw.startsWith('netease-')) return resolveNetease(raw.slice(8), quality);
  if (raw.startsWith('bili-')) return resolveBilibili(raw.slice(5));
  if (/^BV[0-9A-Za-z]{10}$/.test(raw)) return resolveBilibili(raw);
  throw new AppError(ErrorCode.BAD_REQUEST, '这条 MV 没有可解析的完整源', 400);
}

/* ---------------- 聚合 ---------------- */

export async function searchMusicVideos({ q, limit = 24, page = 1, country = 'us' } = {}) {
  const term = String(q || '').trim().slice(0, 80);
  if (!term) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索词', 400);
  const size = Math.max(1, Math.min(50, Number(limit) || 24));
  const pg = Math.max(1, Math.min(30, Number(page) || 1));
  const [ne, bi, it] = await Promise.allSettled([
    searchNetease(term, Math.min(16, size), pg),
    searchBilibili(term, Math.min(12, size), pg),
    searchItunes(term, Math.min(12, size), country === 'cn' ? 'cn' : 'us', pg)
  ]);
  const netease = ne.status === 'fulfilled' ? ne.value : [];
  const bilibili = bi.status === 'fulfilled' ? bi.value : [];
  const itunes = it.status === 'fulfilled' ? it.value : [];
  const merged = dedupe(interleave([netease, bilibili]).concat(itunes));
  // 搜歌手名时，跨平台只保留歌手匹配的条目；否则网易云会把标题里提到歌手的歌也带进来。
  const songs = rankByQuery(preferArtist(merged, term), term).slice(0, size);
  if (!songs.length) throw new AppError(ErrorCode.ENGINE_ERROR, 'MV 源暂时没有返回内容', 502);
  return {
    query: term,
    page: pg,
    hasMore: pg < 30 && (netease.length >= Math.min(8, size) || bilibili.length >= Math.min(6, size) || itunes.length >= Math.min(6, size)),
    songs,
    sources: { netease: netease.length, bilibili: bilibili.length, itunes: itunes.length },
    note: '完整 MV 优先；iTunes 条目为官方试看片段'
  };
}

/** 首屏：完整源与试看源并行取，按来源轮转，避免一屏全是同一平台。 */
export async function feedMusicVideos({ limit = 20, page = 1, country = 'us' } = {}) {
  const size = Math.max(1, Math.min(50, Number(limit) || 20));
  const pg = Math.max(1, Math.min(FEED_BATCHES.length, Number(page) || 1));
  const batch = FEED_BATCHES[(pg - 1) % FEED_BATCHES.length];
  const [ne, bi, it] = await Promise.all([
    Promise.all(batch.ne.map((term) => searchNetease(term, 4).catch(() => []))),
    Promise.all(batch.bi.map((term) => searchBilibili(term, 4).catch(() => []))),
    Promise.all(batch.it.map((term) => searchItunes(term, 4, country === 'cn' ? 'cn' : 'us').catch(() => [])))
  ]);
  const full = interleave([...ne, ...bi]);
  const preview = interleave(it);
  const songs = dedupe(full.concat(preview)).slice(0, size);
  if (!songs.length) throw new AppError(ErrorCode.ENGINE_ERROR, 'MV 源暂时没有返回内容', 502);
  return {
    query: '',
    page: pg,
    hasMore: pg < FEED_BATCHES.length,
    songs,
    sources: {
      netease: ne.reduce((n, list) => n + list.length, 0),
      bilibili: bi.reduce((n, list) => n + list.length, 0),
      itunes: it.reduce((n, list) => n + list.length, 0)
    },
    note: '完整 MV 优先；iTunes 条目为官方试看片段'
  };
}

export function registerMusicMv(router) {
  router.add('GET', '/api/v1/music/mv/search', async (req, url) => searchMusicVideos({
    q: url.searchParams.get('q') || url.searchParams.get('term') || '',
    limit: url.searchParams.get('limit') || 24,
    page: url.searchParams.get('page') || 1,
    country: url.searchParams.get('country') || 'us'
  }));

  router.add('GET', '/api/v1/music/mv/feed', async (req, url) => feedMusicVideos({
    limit: url.searchParams.get('limit') || 20,
    page: url.searchParams.get('page') || 1,
    country: url.searchParams.get('country') || 'us'
  }));

  router.add('GET', '/api/v1/music/mv/play', async (req, url) => resolveMusicVideo({
    id: url.searchParams.get('id') || url.searchParams.get('vid') || '',
    quality: url.searchParams.get('quality') || '1080'
  }));
}
