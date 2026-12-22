/**
 * 多聚三合一（duoju）→ TVBox CMS 适配层。
 *
 * 为什么需要这一层：duoju 的影院 / 剧场是自家 JSON（/api/cinema/*、/api/theatre/*），
 * 壳子和 T4 只认 CMS 的 ac=list / ac=detail。这里把两套接口翻译成同一种 CMS 口径，
 * 让它们在总源池里能像普通影视源一样被体检、搜索、导出。
 *
 *   GET /duoju/cms/cinema?ac=list&t=CHANNEL_USK&pg=1
 *   GET /duoju/cms/cinema?ac=detail&ids=cinema:60216
 *   GET /duoju/cms/theatre?ac=list&t=weiguan&pg=1
 *   GET /duoju/cms/theatre?ac=detail&ids=theatre:weiguan:110000098669613481
 *
 * 只做影视；阅读 / 听书 / 音乐仍走 duoju 自己的页面（它们不是 CMS 视频模型）。
 * 上游不可达时返回空列表而不是 500：壳子对 500 的处理是「源坏了」。
 */
import { AppError, ErrorCode } from '../../core/errors.js';
import { baseUrlOf } from '../http.js';

const UPSTREAM_TIMEOUT = 12_000;
const CINEMA_SOURCE = 'renren';
const THEATRE_DEFAULT = 'weiguan';
const CACHE_TTL = 12_000;
const CLASS_TTL = 60_000;
const cache = new Map();
const classCache = new Map();
const CACHE_MAX = 256;

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_TTL) {
    cache.delete(key);
    return null;
  }
  return hit.data;
}

function cacheSet(key, data) {
  if (cache.size >= CACHE_MAX) {
    for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_TTL) cache.delete(k);
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  cache.set(key, { at: Date.now(), data });
}

function duojuPort(ctx) {
  const mod = ctx.modules?.get?.('duoju');
  return Number(mod?.statusInfo?.()?.service?.port) || 0;
}

function tokenSuffix(ctx) {
  return ctx.config?.token ? `&token=${encodeURIComponent(ctx.config.token)}` : '';
}

async function duojuGet(ctx, pathname, params = {}, timeout = UPSTREAM_TIMEOUT) {
  const port = duojuPort(ctx);
  if (!port) throw new AppError(ErrorCode.ENGINE_ERROR, '多聚三合一服务未在运行', 503);
  const url = new URL(`http://127.0.0.1:${port}${pathname}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    const text = await resp.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`上游返回的不是 JSON（HTTP ${resp.status}）`);
    }
    if (!resp.ok) throw new Error(data?.error || `上游 HTTP ${resp.status}`);
    if (data && data.ok === false) throw new Error(data.error || '上游返回失败');
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** 相对图片/播放地址换到主服务前缀；只放行 http(s)、magnet 和站内相对路径。 */
function mediaURL(raw, base, ctx) {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (value.startsWith('/')) return `${base}/m/duoju${value}${value.includes('?') ? '&' : '?'}token=${encodeURIComponent(ctx.config?.token || '')}`;
  return /^(https?:\/\/|magnet:)/i.test(value) ? value : '';
}

function rowOf(item, kind, base, ctx, platform = '') {
  const id = kind === 'theatre' ? `theatre:${platform}:${item.id}` : `cinema:${item.id}`;
  return {
    vod_id: id,
    vod_name: item.title || item.name || '',
    vod_pic: mediaURL(item.cover, base, ctx),
    vod_remarks: item.remarks || item.subtitle || item.meta || '',
    vod_content: item.desc || item.intro || '',
    type_name: kind === 'theatre' ? platform : '影院',
  };
}

function parseCinemaType(raw) {
  const t = String(raw || '').trim();
  if (!t || t === 'all') return 'CHANNEL_INDEX';
  return t.startsWith('cinema:') ? t.slice('cinema:'.length) : t;
}

function parseTheatreType(raw) {
  const t = String(raw || '').trim();
  if (!t || t === 'all') return THEATRE_DEFAULT;
  return t.startsWith('theatre:') ? t.slice('theatre:'.length) : t;
}

async function cachedMeta(key, load, fallback) {
  const hit = classCache.get(key);
  if (hit && Date.now() - hit.at < CLASS_TTL) return hit.data;
  try {
    const data = await load();
    classCache.set(key, { at: Date.now(), data });
    return data;
  } catch {
    classCache.set(key, { at: Date.now(), data: fallback });
    return fallback;
  }
}

async function cinemaClasses(ctx) {
  return cachedMeta('cinema', async () => {
    const data = await duojuGet(ctx, '/api/cinema/home');
    return (data.categories || []).map((c) => ({
      type_id: `cinema:${c.id}`,
      type_name: String(c.name || c.id),
    }));
  }, [{ type_id: 'cinema:CHANNEL_INDEX', type_name: '精选' }]);
}

async function theatrePlatforms(ctx) {
  return cachedMeta('theatre', async () => {
    const data = await duojuGet(ctx, '/api/theatre/platforms');
    return (data.platforms || []).map((p) => ({
      type_id: `theatre:${p.key}`,
      type_name: String(p.name || p.key),
    }));
  }, [{ type_id: `theatre:${THEATRE_DEFAULT}`, type_name: '围观' }]);
}

function pageMeta(rows, pg, upstream = {}) {
  const limit = Math.max(1, Number(upstream.limit) || 20);
  const total = Math.max(0, Number(upstream.total ?? upstream.count ?? rows.length) || 0);
  const pagecount = Math.max(pg, Number(upstream.pagecount ?? upstream.pageCount) || Math.ceil(total / limit) || pg);
  return { page: pg, pagecount, limit, total };
}

async function cinemaList(ctx, url, req) {
  const pg = Math.max(1, Number(url.searchParams.get('pg') || url.searchParams.get('page') || 1));
  const wd = String(url.searchParams.get('wd') || url.searchParams.get('q') || '').trim();
  const cat = parseCinemaType(url.searchParams.get('t'));
  const base = baseUrlOf(req, ctx.config);
  const key = `cinema|${cat}|${pg}|${wd}|${base}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  let rows = [];
  let upstream = {};
  if (wd) {
    const data = await duojuGet(ctx, '/api/cinema/search', { source: CINEMA_SOURCE, wd, page: pg });
    upstream = data;
    rows = (data.items || []).filter((x) => x && x.id).map((x) => rowOf(x, 'cinema', base, ctx));
  } else if (cat === 'CHANNEL_INDEX' && pg === 1) {
    const data = await duojuGet(ctx, '/api/cinema/home');
    upstream = { total: 0, pagecount: 1 };
    const seen = new Set();
    for (const item of [...(data.hero || []), ...(data.sections || []).flatMap((s) => s.items || [])]) {
      if (!item?.id || seen.has(String(item.id))) continue;
      seen.add(String(item.id));
      rows.push(rowOf(item, 'cinema', base, ctx));
    }
    upstream.total = rows.length;
  } else {
    const data = await duojuGet(ctx, '/api/cinema/list', { source: CINEMA_SOURCE, category: cat, page: pg });
    upstream = data;
    rows = (data.items || []).filter((x) => x && x.id).map((x) => rowOf(x, 'cinema', base, ctx));
  }

  const result = {
    code: 1,
    msg: '数据列表',
    ...pageMeta(rows, pg, upstream),
    class: await cinemaClasses(ctx),
    list: rows,
  };
  cacheSet(key, result);
  return result;
}

async function theatreList(ctx, url, req) {
  const pg = Math.max(1, Number(url.searchParams.get('pg') || url.searchParams.get('page') || 1));
  const wd = String(url.searchParams.get('wd') || url.searchParams.get('q') || '').trim();
  const platform = parseTheatreType(url.searchParams.get('t'));
  const base = baseUrlOf(req, ctx.config);
  const key = `theatre|${platform}|${pg}|${wd}|${base}`;
  const hit = cacheGet(key);
  if (hit) return hit;

  const data = wd
    ? await duojuGet(ctx, '/api/theatre/search', { platform, q: wd, page: pg })
    : await duojuGet(ctx, '/api/theatre/home', { platform, cat: '', page: pg });
  const rows = (data.items || []).filter((x) => x && x.id).map((x) => rowOf(x, 'theatre', base, ctx, platform));
  const result = {
    code: 1,
    msg: '数据列表',
    ...pageMeta(rows, pg, data),
    class: await theatrePlatforms(ctx),
    list: rows,
  };
  cacheSet(key, result);
  return result;
}

async function cinemaDetail(ctx, ids, req) {
  const raw = String(ids || '').split(',')[0].trim();
  const id = raw.startsWith('cinema:') ? raw.slice('cinema:'.length) : raw;
  if (!id) return { code: 0, msg: '缺少 id', list: [] };
  const data = await duojuGet(ctx, '/api/cinema/detail', { source: CINEMA_SOURCE, id });
  const base = baseUrlOf(req, ctx.config);
  const suffix = tokenSuffix(ctx);
  const episodes = Array.isArray(data.episodes) ? data.episodes : [];
  // 没有分集时不要伪造「正片」：上游给不出播放凭据，壳子点了只会 404。
  // 有直链就透传，没有就把播放串留空，让 T4 的体检正确地判成不可播。
  const direct = mediaURL(data.playUrl || data.url || '', base, ctx);
  const play = episodes.length
    ? episodes.map((ep, i) => {
      const sid = ep.sid || ep.id || String(i + 1);
      return `${ep.name || `第${i + 1}集`}$${base}/m/duoju/api/cinema/stream/play.mp4?source=${CINEMA_SOURCE}&id=${encodeURIComponent(id)}&ep=${encodeURIComponent(sid)}${suffix}`;
    }).join('#')
    : direct;
  return {
    code: 1,
    msg: '数据列表',
    page: 1,
    pagecount: 1,
    limit: 20,
    total: 1,
    list: [{
      vod_id: `cinema:${id}`,
      vod_name: data.title || '',
      vod_pic: mediaURL(data.cover, base, ctx),
      vod_content: data.desc || '',
      vod_remarks: data.meta || '',
      vod_score: data.score || '',
      vod_play_from: 'duoju-cinema',
      vod_play_url: play,
    }],
  };
}

async function theatreDetail(ctx, ids, req) {
  const raw = String(ids || '').split(',')[0].trim();
  const parts = raw.split(':');
  const platform = parts.length >= 3 ? parts[1] : THEATRE_DEFAULT;
  const id = parts.length >= 3 ? parts.slice(2).join(':') : raw;
  if (!id) return { code: 0, msg: '缺少 id', list: [] };
  const data = await duojuGet(ctx, '/api/theatre/detail', { platform, id });
  const base = baseUrlOf(req, ctx.config);
  const suffix = tokenSuffix(ctx);
  const episodes = Array.isArray(data.episodes) ? data.episodes : [];
  const direct = mediaURL(data.playUrl || data.url || '', base, ctx);
  const play = episodes.length
    ? episodes.map((ep, i) => {
      const playId = ep.playId || ep.id || String(i + 1);
      return `${ep.name || `第${i + 1}集`}$${base}/m/duoju/api/theatre/stream/play.mp4?platform=${encodeURIComponent(platform)}&series=${encodeURIComponent(id)}&id=${encodeURIComponent(playId)}${suffix}`;
    }).join('#')
    : direct;
  return {
    code: 1,
    msg: '数据列表',
    page: 1,
    pagecount: 1,
    limit: 20,
    total: 1,
    list: [{
      vod_id: `theatre:${platform}:${id}`,
      vod_name: data.title || '',
      vod_pic: mediaURL(data.cover, base, ctx),
      vod_content: data.desc || '',
      vod_remarks: data.remarks || '',
      vod_play_from: 'duoju-theatre',
      vod_play_url: play,
    }],
  };
}

export async function handleDuojuCms(ctx, url, req, kind = 'cinema') {
  const ac = String(url.searchParams.get('ac') || 'list').toLowerCase();
  const ids = String(url.searchParams.get('ids') || url.searchParams.get('id') || '').trim();
  try {
    if (ids) return kind === 'theatre' ? theatreDetail(ctx, ids, req) : cinemaDetail(ctx, ids, req);
    if (ac === 'list' || ac === 'detail' || ac === 'videolist' || ac === 'category') {
      return kind === 'theatre' ? theatreList(ctx, url, req) : cinemaList(ctx, url, req);
    }
    return kind === 'theatre' ? theatreList(ctx, url, req) : cinemaList(ctx, url, req);
  } catch (err) {
    ctx.logger?.warn('多聚适配层失败', { kind, err: err.message });
    const classes = kind === 'theatre' ? await theatrePlatforms(ctx) : await cinemaClasses(ctx);
    return { code: 1, msg: `上游暂不可用：${err.message}`, page: 1, pagecount: 1, limit: 20, total: 0, class: classes, list: [] };
  }
}
