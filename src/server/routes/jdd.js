/**
 * 聚多多（djnode）→ TVBox CMS 适配层。
 *
 * 为什么要有这一层：聚多多的接口是自家 JSON（/api/home|category|search|detail|play），
 * 不是 CMS，所以壳子和 T4 都吃不下。这里把它翻译成 CMS 的 ac=list / ac=detail，
 * 聚多多就能作为一个普通影视源进统一出口（纯净组）。
 *
 * 约定：
 *   GET /jdd/cms?ac=list&pg=1&t=&wd=     列表 / 搜索
 *   GET /jdd/cms?ac=detail&ids=<id>       详情（含播放线）
 *   GET /jdd/play?u=<episode-url>         解析单集 → 302 到可播地址
 *
 * 上游不可达时返回空列表而不是 500：壳子对 500 的处理是「源坏了」，
 * 对空列表只是「这本没搜到」，体验上后者更接近事实（上游超时 ≠ 源没配好）。
 */
import { AppError, ErrorCode } from '../../core/errors.js';
import { baseUrlOf } from '../http.js';

const UPSTREAM_TIMEOUT = 10_000;
// 聚多多的围观首页接口在机房网络里经常 10–30 秒才回，壳子/体检等不了。
// 列表先给 5 秒，超时就用七猫的同页结果兜底；详情仍按条目的平台前缀走。
const LIST_TIMEOUT = 5_000;
// 搜索只问一个平台后，七猫通常 1 秒内返回；给 8 秒已经足够覆盖站点抖动。
const SEARCH_TIMEOUT = 8_000;
// 围观列表太慢时用七猫兜底；两条源在源池里仍是独立平台，不会互相覆盖。
const FALLBACK_PLAT = 'qimao';
// 红果网页详情被字节的 acrawler 挡在验证码中间页后面（要真浏览器过验证），
// 所以默认平台改成围观：列表、详情、播放三条链路在机房网络都是通的。
const DEFAULT_PLAT = 'weiguan';
const PLATFORM_KEYS = new Set([
  'hongguo', 'weiguan', 'hema', 'shanhai', 'haokan', 'baidu', 'xingya', 'qimao', 'damang',
  'xifan', 'xingxing', 'yimi', 'wusheng', 'qixing', 'kuwo', 'niuniu', 'xifu', 'wuwu',
  'huangdou', 'huangdou2', 'huangguo', 'huangguo2', 'huangguoold', 'huangju', 'dj51',
  'chengguo', 'huanggua', 'dj91', 'md2048', 'souju', 'yizk', 'heiliao', 'bday'
]);
let platformCache = { at: 0, list: [] };

/**
 * 只有真正会改变列表的分类才配进壳子。
 * 实测：七猫、百度的 provider 根本没把 category 带进请求（传什么都是同一批），
 * 把它们那几十个分类原样暴露出去，用户点了没反应，属于假筛选。
 */
const CLASS_OVERRIDES = {
  weiguan: [{ id: 'all', name: '全部' }],
  qimao: [{ id: 'all', name: '推荐' }],
  baidu: [{ id: 'quanbu', name: '全部' }]
};
const CLASS_LIMIT = 24;

/** 上游详情常常不带封面/简介，用刚才列表里同一部剧的卡片补上（只翻内存缓存，不发请求）。 */
function cachedCard(id) {
  for (const entry of listCache.values()) {
    const hit = (entry.data.list || []).find((x) => x.vod_id === id);
    if (hit) return hit;
  }
  return null;
}
// 壳子首页会连打 ac=list + ac=detail，聚多多每次都要现抓上游；
// 两个请求本质是同一份数据，缓存十几秒就能把首屏从「超时」拉回「秒开」。
const LIST_TTL = 15_000;
const listCache = new Map();

function jddPort(ctx) {
  const mod = ctx.modules?.get?.('jdd');
  const info = mod?.statusInfo?.();
  return Number(info?.service?.port) || 0;
}

async function jddGet(ctx, pathname, params = {}, timeout = UPSTREAM_TIMEOUT) {
  const port = jddPort(ctx);
  if (!port) throw new AppError(ErrorCode.ENGINE_ERROR, '聚多多服务未在运行', 503);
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
      throw new Error(`上游返回的不是 JSON（${resp.status}）`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** 和 /t4.json、T4 单源走同一个 baseUrlOf：隧道域名补 https、publicBase 也能生效。 */
const absBase = (req, ctx) => baseUrlOf(req || { headers: {} }, (ctx && ctx.config) || {});

/**
 * 聚多多的封面常是它自己的 `/media?url=...` 代理地址（还会写成 127.0.0.1:7788），
 * 手机上既不是回环也不是我们的端口，必须改回「本机可访问的主端口 + /m/jdd/media」。
 */
export function mediaURL(pic, base) {
  const raw = String(pic || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) return `${base}/m/jdd${raw}`;
  try {
    const u = new URL(raw);
    if (u.pathname === '/media' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return `${base}/m/jdd/media?${u.searchParams.toString()}`;
    }
  } catch {
    /* 不是绝对地址就原样返回 */
  }
  return raw;
}

/** 聚多多的卡片字段本来就是 vod_*，这里只补 CMS 需要的几个。 */
function cardOf(item, base = '') {
  return {
    vod_id: item.vod_id || item.id || '',
    vod_name: item.vod_name || item.name || '',
    vod_pic: mediaURL(item.vod_pic, base),
    vod_remarks: item.vod_remarks || '',
    vod_content: item.vod_content || '',
    type_name: item.vod_class || ''
  };
}

/**
 * t 的取值：`hongguo`、`huangguo`，或 `hongguo:real-drama` 这种平台:分类。
 * 不传就走首页默认（红果热播）。
 */
function parseType(t, fallback = DEFAULT_PLAT) {
  const raw = String(t || '').trim();
  if (!raw || raw === 'all') return { plat: fallback, cat: 'all' };
  // 两种写法：`weiguan:real-drama`（显式平台:分类），或直接给分类（走默认平台）。
  if (raw.includes(':')) {
    const [plat, ...rest] = raw.split(':');
    return { plat, cat: rest.join(':') || 'all' };
  }
  if (PLATFORM_KEYS.has(raw)) return { plat: raw, cat: 'all' };
  return { plat: fallback, cat: raw };
}

/** 平台清单只取一次：33 平台源和普通平台的分类都复用它。 */
async function platformsOf(ctx) {
  if (platformCache.list.length && Date.now() - platformCache.at < 600_000) return platformCache.list;
  const data = await jddGet(ctx, '/api/platform');
  const list = data?.data?.platforms || [];
  if (list.length) platformCache = { at: Date.now(), list };
  return list;
}

/** 分类字典给壳子用：T4 的 class 列表就是从这里来的。 */
async function classesOf(ctx, plat) {
  if (CLASS_OVERRIDES[plat]) return CLASS_OVERRIDES[plat];
  try {
    const list = await platformsOf(ctx);
    return (list.find((p) => p.key === plat)?.cats || []).slice(0, CLASS_LIMIT);
  } catch {
    return [];
  }
}

/** T4 只收「实测能出列表、能进详情、能播放」，且多聚剧场没有的平台。
 *  33 个网页平台里大部分是镜像或已挂的站点；把它们全塞进一条 T4 源，
 *  用户点进去只会看到空列表或七猫兜底的假结果。这里保留三个真正增量：
 *  橙果、星星、薏米；其余平台仍在 /m/jdd/ 网页版里可逛。 */
const T4_PLATFORMS = [
  { id: 'chengguo', name: '橙果' },
  { id: 'xingxing', name: '星星' },
  { id: 'yimi', name: '薏米' }
];

/** 长尾源：一个 class = 一个已验证平台，点进去走该平台的默认首页。
 *  不再动态读 33 平台表，避免上游抖动时 T4 分类整块消失。 */
async function allPlatformClasses() {
  return T4_PLATFORMS.map((p) => ({ id: p.id, name: p.name }));
}

export async function handleJddCms(ctx, url, req, forcedPlat = '') {
  const fallback = PLATFORM_KEYS.has(forcedPlat) ? forcedPlat : DEFAULT_PLAT;
  const multi = url.searchParams.get('multi') === '1';
  const ac = String(url.searchParams.get('ac') || 'list').toLowerCase();
  const idsParam = String(url.searchParams.get('ids') || url.searchParams.get('id') || '').trim();
  // MacCMS 的 ac=detail 有两种含义：带 ids 是详情，不带 ids（带 t/wd/pg）是分类/搜索列表。
  // TVBox 系适配器首页就是拿 ac=detail&pg=1 取「最新」，这里必须跟着这套约定走。
  if (ac === 'detail' && idsParam) {
    const ids = idsParam;
    if (!ids) return { code: 0, msg: '缺少 ids', list: [] };
    const first = ids.split(',')[0];
    const plat = first.includes(':') ? first.split(':')[0] : fallback;
    let data;
    try {
      data = await jddGet(ctx, '/api/detail', { id: first, plat });
    } catch (err) {
      ctx.logger?.warn('聚多多详情失败', { id: first, err: err.message });
      return { code: 0, msg: `详情暂不可用：${err.message}`, list: [] };
    }
    if (!data || data.code !== 200 || !data.data) {
      return { code: 0, msg: data?.msg || '详情暂不可用', list: [] };
    }
    const d = data.data;
    const base = absBase(req, ctx);
    // /jdd/play 和其他接口一样受 token 保护；壳子拿到播放地址后不会再补 token，
    // 这里必须把 token 带上，否则真实播放和播放体检都会 401。
    const auth = ctx.config?.token ? `&token=${encodeURIComponent(ctx.config.token)}` : '';
    const card = cachedCard(first) || {};
    const episodes = Array.isArray(d.episodes) ? d.episodes : [];
    const play = episodes
      .map((ep, i) => `${ep.name || `第${i + 1}集`}$${base}/jdd/play?u=${encodeURIComponent(ep.url || '')}${auth}`)
      .join('#');
    return {
      code: 1,
      msg: '数据列表',
      page: 1,
      pagecount: 1,
      limit: 20,
      total: 1,
      list: [
        {
          vod_id: d.vod_id || first,
          vod_name: d.vod_name || '',
          vod_pic: mediaURL(d.vod_pic || card.vod_pic, base),
          vod_content: d.vod_content || card.vod_content || '',
          vod_remarks: d.episode_count ? `全${d.episode_count}集` : '',
          vod_play_from: 'jdd',
          vod_play_url: play
        }
      ]
    };
  }

  // list / search
  const pg = Math.max(1, Number(url.searchParams.get('pg') || url.searchParams.get('page') || 1));
  const wd = String(url.searchParams.get('wd') || url.searchParams.get('q') || '').trim();
  const tRaw = String(url.searchParams.get('t') || '').trim();
  const { plat, cat } = parseType(tRaw, fallback);
  // `all` 不是每个平台都认的分类：聚多多的 /api/category 会用 defaultCat(plat)
  // 把空分类补成该平台真正的首页（黄果 updates、七猫 0、围观 all……）。
  // 以前这里硬传 all，25 个长尾平台因此全返回空列表。
  const upstreamCat = cat === 'all' ? '' : cat;
  const explicitPlat = tRaw.includes(':') ? tRaw.split(':')[0] : (PLATFORM_KEYS.has(tRaw) ? tRaw : '');
  // 搜索只问一个平台：上游的「全平台聚合」会被单个超时平台拖死，而且围观搜索
  // 会把首页推荐当结果返回。默认走七猫（搜索是精确的），失败再退西饭。
  const searchPlat = forcedPlat || explicitPlat || FALLBACK_PLAT;
  const cacheKey = `${wd}|${plat}|${cat}|${pg}|${searchPlat}`;
  const hit = listCache.get(cacheKey);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.data;

  let payload = null;
  let usedPlat = plat;
  let firstErr = null;
  if (wd) {
    const candidates = [...new Set([searchPlat, FALLBACK_PLAT, 'xifan'].filter(Boolean))];
    for (const candidate of candidates) {
      try {
        const data = await jddGet(ctx, '/api/search', { wd, page: pg, plat: candidate }, SEARCH_TIMEOUT);
        if (!data || data.code !== 200 || !data.data) throw new Error(data?.msg || '上游搜索暂不可用');
        const rows = Array.isArray(data.data.list) ? data.data.list : [];
        // 七猫是搜索兜底源：它明确回空就接受空结果，别再去西饭白等一轮。
        if (!rows.length && candidate !== FALLBACK_PLAT) throw new Error('没有搜索结果');
        payload = data;
        usedPlat = candidate;
        break;
      } catch (err) {
        // 上游把「搜不到」也包成 502；对 CMS 来说这是合法的空结果，不是源坏。
        if (/无结果|没有搜索/.test(String(err?.message || ''))) {
          payload = { code: 200, data: { list: [] } };
          usedPlat = candidate;
          break;
        }
        if (!firstErr) firstErr = err;
      }
    }
  } else {
    // 围观列表经常 10–30 秒才回；先等 5 秒，超时用七猫同页兜底，
    // 这样首页/体检拿到的是可用列表，详情仍按条目前缀回到原平台。
    const candidates = [...new Set([plat, FALLBACK_PLAT].filter(Boolean))];
    for (const candidate of candidates) {
      try {
        const data = await jddGet(ctx, '/api/category', {
          plat: candidate,
          cat: candidate === plat ? upstreamCat : '',
          page: pg
        }, LIST_TIMEOUT);
        if (!data || data.code !== 200 || !data.data) throw new Error(data?.msg || '上游列表暂不可用');
        payload = data;
        usedPlat = candidate;
        break;
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
  }

  if (!payload) {
    ctx.logger?.warn('聚多多列表失败', { wd, plat, cat, err: firstErr?.message });
    if (hit) return { ...hit.data, stale: true, msg: '上游超时，返回上次缓存' };
    return { code: 1, msg: firstErr?.message || '上游暂不可用', page: pg, pagecount: pg, limit: 20, total: 0, list: [] };
  }

  const rows = Array.isArray(payload.data.list) ? payload.data.list : [];
  const base = absBase(req, ctx);
  const list = rows.map((row) => cardOf(row, base)).filter((x) => x.vod_id && x.vod_name);
  const result = {
    code: 1,
    msg: usedPlat === plat ? '数据列表' : `数据列表（${usedPlat} 兜底）`,
    page: pg,
    pagecount: list.length >= 20 ? pg + 1 : pg,
    limit: 20,
    total: list.length,
    class: (multi ? await allPlatformClasses(ctx) : await classesOf(ctx, usedPlat))
      .map((c) => ({ type_id: String(c.id), type_name: String(c.name) })),
    list
  };
  if (list.length) listCache.set(cacheKey, { at: Date.now(), data: result });
  return result;
}

/** 单集解析：拿到聚多多给的代理地址，302 过去（播放器只认 302/直链）。 */
export async function handleJddPlay(ctx, url, req, res) {
  const target = String(url.searchParams.get('u') || '').trim();
  if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 u（单集地址）', 400);
  const data = await jddGet(ctx, '/api/play', { url: target });
  if (!data || data.code !== 200 || !data.data) {
    throw new AppError(ErrorCode.UPSTREAM_HTTP, data?.msg || '解析播放地址失败', 502);
  }
  const playable = String(data.data.url || data.data.src || '');
  if (!playable) throw new AppError(ErrorCode.UPSTREAM_HTTP, '上游没有给出可播地址', 502);
  const base = absBase(req, ctx);
  const token = ctx.config?.token ? `&token=${encodeURIComponent(ctx.config.token)}` : '';
  // 302 目标也要带 token：播放器/体检跟随时不会再补，裸跳会 401。
  const location = playable.startsWith('/')
    ? `${base}/m/jdd${playable}${playable.includes('?') ? '&' : '?'}token=${encodeURIComponent(ctx.config?.token || '')}`
    : `${base}/m/jdd/media?url=${encodeURIComponent(playable)}${token}`;
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}
