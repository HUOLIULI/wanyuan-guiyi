/**
 * hongguo-multi-tv-openapi → TVBox CMS 适配层。
 *
 * 上游是统一 OpenAPI（/v1/modes、/v1/feed、/v1/detail、/v1/play），不是 CMS。
 * 这里只翻译「抖音短剧」这一条已实测可播的链路，别的模式等有登录态/上游 key
 * 再逐条登记，避免壳子里出现点开就 501/503 的假源。
 *
 *   GET /hg/cms?ac=list&pg=1&t=推荐&wd=          列表 / 搜索
 *   GET /hg/cms?ac=detail&ids=douyin:<id>         详情（含线路）
 *   GET /hg/play?mode=douyin&id=...&route=...&ep=0 单集 → 302 到媒体
 */
import { AppError, ErrorCode } from '../../core/errors.js';
import { baseUrlOf } from '../http.js';

const UPSTREAM_TIMEOUT = 12_000;
const SEARCH_TIMEOUT = 20_000;
const DEFAULT_MODE = 'douyin';
const LIST_TTL = 12_000;
const listCache = new Map();
const cursorCache = new Map();

function hgPort(ctx) {
  const mod = ctx.modules?.get?.('hongguo');
  const info = mod?.statusInfo?.();
  return Number(info?.service?.port) || 0;
}

function hgKey() {
  // 模块内固定 Bearer；只在主进程到本机子服务之间使用，不下发给壳子。
  return 'wanyuan-local-hongguo';
}

async function hgJson(ctx, pathname, { method = 'GET', params = {}, body = null, timeout = UPSTREAM_TIMEOUT } = {}) {
  const port = hgPort(ctx);
  if (!port) throw new AppError(ErrorCode.ENGINE_ERROR, '短剧网关未在运行', 503);
  const url = new URL(`http://127.0.0.1:${port}${pathname}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const resp = await fetch(url, {
      method,
      signal: ctrl.signal,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${hgKey()}`,
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const text = await resp.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`上游返回的不是 JSON（${resp.status}）`);
    }
    if (!resp.ok) {
      const e = data?.error;
      const msg = typeof e === 'string' ? e : e?.message || data?.message || `HTTP ${resp.status}`;
      throw new Error(msg);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

const absBase = (req, ctx) => baseUrlOf(req || { headers: {} }, (ctx && ctx.config) || {});

/** 把上游写死的回环地址/相对地址统一换到主服务的模块前缀，手机端才能访问。 */
export function hgMedia(raw, base) {
  const s = String(raw || '').trim();
  if (!s) return '';
  // 上游已按 MULTI_TV_EXTERNAL_BASE_URL 生成 /m/hongguo/...，别再套第二层。
  if (s.startsWith('/m/hongguo/')) return `${base}${s}`;
  if (s.startsWith('/')) return `${base}/m/hongguo${s}`;
  try {
    const u = new URL(s);
    const local = ['127.0.0.1', 'localhost', '0.0.0.0'].includes(u.hostname);
    if (local) {
      if (u.pathname.startsWith('/m/hongguo/')) return `${base}${u.pathname}${u.search}`;
      return `${base}/m/hongguo${u.pathname}${u.search}`;
    }
  } catch {
    /* 不是绝对地址就原样返回 */
  }
  return s;
}

function safeName(raw) {
  // CMS 用 `$` 分隔名称/地址、`#` 分隔剧集：标题里带这两个字符会把播放线拆坏。
  return String(raw || '').replace(/[#$]/g, ' ').replace(/\s+/g, ' ').trim();
}

function splitId(raw, fallbackMode = DEFAULT_MODE) {
  const s = String(raw || '').trim();
  const idx = s.indexOf(':');
  if (idx > 0) return { mode: s.slice(0, idx), id: s.slice(idx + 1) };
  return { mode: fallbackMode, id: s };
}

function cardOf(item, base, mode = DEFAULT_MODE) {
  return {
    vod_id: `${mode}:${item.id || ''}`,
    vod_name: item.title || item.name || '',
    vod_pic: hgMedia(item.cover, base),
    vod_remarks: item.badge || (item.durationSec ? `${Math.round(item.durationSec / 60)}分钟` : ''),
    vod_content: item.subtitle || item.title || '',
    type_name: item.author || ''
  };
}

/** 把 feed 的 items / shelves[].items 摊平；上游两种形态都出现过。 */
function flattenItems(payload) {
  const out = [];
  if (Array.isArray(payload?.items)) out.push(...payload.items);
  for (const shelf of payload?.shelves || []) {
    if (Array.isArray(shelf?.items)) out.push(...shelf.items);
  }
  return out.filter((x) => x && (x.id || x.title));
}

async function classesOf(ctx, mode) {
  try {
    const data = await hgJson(ctx, `/v1/modes/${encodeURIComponent(mode)}/channels`);
    return (data?.channels || [])
      .filter((c) => c && c.id && !['live', 'follow', 'likes', 'favorites', 'history'].includes(String(c.id)))
      .map((c) => ({ type_id: String(c.id), type_name: String(c.title || c.id) }));
  } catch {
    return [];
  }
}

function parseChannel(t, fallbackMode) {
  const raw = String(t || '').trim();
  if (!raw || raw === 'all') return { mode: fallbackMode, channel: 'recommend' };
  if (raw.includes(':')) {
    const [mode, ...rest] = raw.split(':');
    return { mode, channel: rest.join(':') || 'recommend' };
  }
  return { mode: fallbackMode, channel: raw };
}

export async function handleHgCms(ctx, url, req) {
  const fallbackMode = String(url.searchParams.get('mode') || DEFAULT_MODE).trim() || DEFAULT_MODE;
  const ac = String(url.searchParams.get('ac') || 'list').toLowerCase();
  const idsParam = String(url.searchParams.get('ids') || url.searchParams.get('id') || '').trim();

  if (ac === 'detail' && idsParam) {
    const first = idsParam.split(',')[0];
    const { mode, id } = splitId(first, fallbackMode);
    if (!id) return { code: 0, msg: '缺少 ids', list: [] };
    let data;
    try {
      data = await hgJson(ctx, `/v1/modes/${encodeURIComponent(mode)}/detail`, { params: { id } });
    } catch (err) {
      ctx.logger?.warn('短剧详情失败', { mode, id, err: err.message });
      return { code: 0, msg: `详情暂不可用：${err.message}`, list: [] };
    }
    const base = absBase(req, ctx);
    const card = data?.card || {};
    const routes = Array.isArray(data?.routes) ? data.routes.filter((r) => (r.episodes || []).length) : [];
    const lines = routes.map((r) => ({
      id: String(r.id || 'route-0'),
      name: safeName(r.name || r.id || '线路'),
      episodes: r.episodes || []
    }));
    const playFrom = lines.map((l) => l.name).join('$$$');
    const playUrl = lines
      .map((l) =>
        l.episodes
          .map((ep, i) => {
            const qs = new URLSearchParams({
              mode,
              id,
              route: l.id,
              ep: String(ep.index ?? i)
            });
            // /hg/play 也走全局 token 鉴权；播放地址必须自带 token，
            // 否则壳子直接 401（播放体检同样过不了）。
            if (ctx.config?.token) qs.set('token', ctx.config.token);
            return `${safeName(ep.title) || `第${i + 1}集`}$${base}/hg/play?${qs.toString()}`;
          })
          .join('#')
      )
      .join('$$$');
    const total = lines.reduce((n, l) => n + l.episodes.length, 0);
    return {
      code: 1,
      msg: '数据列表',
      page: 1,
      pagecount: 1,
      limit: 20,
      total: 1,
      list: [
        {
          vod_id: first,
          vod_name: card.title || data.title || id,
          vod_pic: hgMedia(card.cover, base),
          vod_content: data.description || card.subtitle || '',
          vod_remarks: total ? `全${total}集` : (card.badge || ''),
          vod_year: data.year || '',
          vod_area: data.area || '',
          vod_actor: Array.isArray(data.actors) ? data.actors.join(',') : '',
          type_name: Array.isArray(data.tags) ? data.tags[0] || '' : '',
          vod_play_from: playFrom || '短剧网关',
          vod_play_url: playUrl
        }
      ]
    };
  }

  const pg = Math.max(1, Number(url.searchParams.get('pg') || url.searchParams.get('page') || 1));
  const wd = String(url.searchParams.get('wd') || url.searchParams.get('q') || '').trim();
  const { mode, channel } = parseChannel(url.searchParams.get('t'), fallbackMode);
  const cacheKey = `${wd}|${mode}|${channel}|${pg}`;
  const hit = listCache.get(cacheKey);
  if (hit && Date.now() - hit.at < LIST_TTL) return hit.data;

  let payload;
  try {
    if (wd) {
      payload = await hgJson(ctx, '/v1/search', { params: { q: wd, mode }, timeout: SEARCH_TIMEOUT });
    } else {
      const cursorKey = `${mode}|${channel}`;
      const cursor = pg > 1 ? cursorCache.get(cursorKey) : '';
      payload = await hgJson(ctx, `/v1/modes/${encodeURIComponent(mode)}/feed`, {
        params: { channel, cursor: cursor || undefined }
      });
      if (payload?.nextCursor) cursorCache.set(cursorKey, payload.nextCursor);
    }
  } catch (err) {
    ctx.logger?.warn('短剧列表失败', { wd, mode, channel, err: err.message });
    return { code: 1, msg: err.message, page: pg, pagecount: pg, limit: 20, total: 0, list: [] };
  }

  let rows = [];
  if (wd) {
    const sections = Array.isArray(payload?.sections) ? payload.sections : [];
    for (const section of sections) {
      if (!Array.isArray(section?.items)) continue;
      if (String(section.source || '') && String(section.source) !== mode) continue;
      rows.push(...section.items);
    }
    // 上游搜索可能只在别的模式有结果；单模式源不串台。
    if (!rows.length && sections.length === 1 && !sections[0]?.source) rows = sections[0].items || [];
  } else {
    rows = flattenItems(payload);
  }
  rows = rows.filter((x) => x && (x.id || x.title));
  const base = absBase(req, ctx);
  const list = rows.map((row) => cardOf(row, base, mode)).filter((x) => x.vod_id && x.vod_name);
  const result = {
    code: 1,
    msg: '数据列表',
    page: pg,
    pagecount: payload?.hasMore ? pg + 1 : pg,
    limit: 20,
    total: list.length,
    class: await classesOf(ctx, mode),
    list
  };
  if (list.length) listCache.set(cacheKey, { at: Date.now(), data: result });
  return result;
}

/** 单集：向上游换流地址，302 过去；媒体本身仍走 /m/hongguo 桥，Range/206 由上游处理。 */
export async function handleHgPlay(ctx, url, req, res) {
  const mode = String(url.searchParams.get('mode') || DEFAULT_MODE).trim() || DEFAULT_MODE;
  const id = String(url.searchParams.get('id') || '').trim();
  const routeId = String(url.searchParams.get('route') || '').trim();
  const episodeIndex = Number(url.searchParams.get('ep') || 0) || 0;
  if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 id', 400);
  const data = await hgJson(ctx, '/v1/play', {
    method: 'POST',
    body: { source: mode, id, routeId, episodeIndex }
  });
  const stream = String(data?.streamUrl || '');
  if (!stream) throw new AppError(ErrorCode.UPSTREAM_HTTP, '上游没有给出可播地址', 502);
  const base = absBase(req, ctx);
  let location = hgMedia(stream, base);
  if (ctx.config?.token) {
    // hgMedia 可能是 /m/... 或代理地址；跟随重定向的壳子不会补 token。
    location += `${location.includes('?') ? '&' : '?'}token=${encodeURIComponent(ctx.config.token)}`;
  }
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}
