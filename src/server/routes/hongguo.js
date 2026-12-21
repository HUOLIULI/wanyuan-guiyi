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
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCode } from '../../core/errors.js';
import { baseUrlOf } from '../http.js';
import { handleT4, t4KeyOf } from '../t4.js';

const UPSTREAM_TIMEOUT = 12_000;
const SEARCH_TIMEOUT = 20_000;
const DEFAULT_MODE = 'douyin';
const LIST_TTL = 12_000;
// 搜索比列表贵得多，而且抖音对短时间重复关键词会直接上风控；
// 同一关键词 5 分钟内复用结果，既省上游请求，也让风控期间还有东西可看。
const SEARCH_TTL = 300_000;
const RISK_COOLDOWN = 180_000;
const RISK_MAX_COOLDOWN = 1_800_000;
const listCache = new Map();
const searchCache = new Map();
const cursorCache = new Map();
let searchRisk = { until: 0, message: '', kind: '', count: 0, at: 0 };
let lastLiveSearchAt = 0;
let searchGate = Promise.resolve();
let riskLoadedFor = '';

function cacheSet(map, key, value, max = 200) {
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function isRiskError(text) {
  return /风控|verify|扫码助手|登录态|Cookie/i.test(String(text || ''));
}

function riskKindOf(text) {
  const s = String(text || '');
  if (/verify_check|verify/i.test(s)) return 'verify_check';
  if (/扫码助手|登录态|Cookie/i.test(s)) return 'auth';
  return 'risk';
}

function riskFileOf(ctx) {
  const dir = ctx?.config?.configDir;
  return dir ? path.join(dir, 'hongguo-risk.json') : '';
}

/** 风控状态跨重启保留：否则重启后第一条搜索又去撞一次 verify_check。 */
async function loadRiskState(ctx) {
  const file = riskFileOf(ctx);
  if (!file || riskLoadedFor === file) return;
  riskLoadedFor = file;
  try {
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    if (saved && Number(saved.until) > Date.now()) {
      searchRisk = {
        until: Number(saved.until) || 0,
        message: String(saved.message || ''),
        kind: String(saved.kind || 'risk'),
        count: Number(saved.count) || 1,
        at: Number(saved.at) || 0
      };
    }
  } catch {
    /* 没有历史风控文件 */
  }
}

async function saveRiskState(ctx) {
  const file = riskFileOf(ctx);
  if (!file) return;
  try {
    await fs.writeFile(file, JSON.stringify(searchRisk), 'utf8');
  } catch {
    /* 状态落盘失败只影响重启后的退避，不影响本次请求 */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 抖音搜索是「一搜就可能触发 verify_check」的接口。
 * 这里做两件事：同一进程内串行化搜索请求 + 最小间隔抖动，
 * 避免壳子连续翻页/多端同时搜时把风控概率放大。
 */
function paceSearch() {
  const run = searchGate.then(async () => {
    const wait = Math.max(0, 900 - (Date.now() - lastLiveSearchAt));
    if (wait) await sleep(wait + Math.floor(Math.random() * 250));
    lastLiveSearchAt = Date.now();
  });
  searchGate = run.catch(() => {});
  return run;
}

function markSearchRisk(ctx, text) {
  const now = Date.now();
  const kind = riskKindOf(text);
  const count = now - (searchRisk.at || 0) < 10 * 60_000 ? (searchRisk.count || 0) + 1 : 1;
  const cooldown = Math.min(RISK_MAX_COOLDOWN, RISK_COOLDOWN * 2 ** Math.min(3, count - 1));
  searchRisk = {
    until: now + cooldown,
    message: kind === 'auth'
      ? '抖音登录态失效，请重新扫码登录'
      : kind === 'verify_check'
        ? '抖音搜索触发 verify_check 验证，已暂停直连搜索'
        : '抖音搜索触发风控，已暂停直连搜索',
    kind,
    count,
    at: now
  };
  void saveRiskState(ctx);
  return searchRisk;
}

function riskInfo(fallbackName = '') {
  return {
    active: searchRisk.until > Date.now(),
    verify: searchRisk.until > Date.now() && Boolean(searchRisk.kind),
    kind: searchRisk.kind || '',
    until: searchRisk.until || 0,
    count: searchRisk.count || 0,
    message: searchRisk.message || '',
    fallback: fallbackName
  };
}

export async function hgRiskStatus(ctx) {
  await loadRiskState(ctx);
  return {
    active: searchRisk.until > Date.now(),
    ...riskInfo(),
    at: searchRisk.at || 0
  };
}

/** 登录态变化后清掉列表缓存，避免扫码成功还看到旧的空搜索结果。 */
export async function clearHgCache(ctx = null) {
  const file = riskFileOf(ctx);
  if (file) await fs.unlink(file).catch(() => {});
  riskLoadedFor = file || '';
  listCache.clear();
  searchCache.clear();
  cursorCache.clear();
  searchRisk = { until: 0, message: '', kind: '', count: 0, at: 0 };
  lastLiveSearchAt = 0;
}

function hgPort(ctx) {
  const mod = ctx.modules?.get?.('hongguo');
  const info = mod?.statusInfo?.();
  return Number(info?.service?.port) || 0;
}

function hgKey() {
  // 模块内固定 Bearer；只在主进程到本机子服务之间使用，不下发给壳子。
  return 'wanyuan-local-hongguo';
}

export async function hgJson(ctx, pathname, { method = 'GET', params = {}, body = null, timeout = UPSTREAM_TIMEOUT } = {}) {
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

const absBase = (req, ctx) => baseUrlOf(req && req.headers ? req : { headers: {} }, (ctx && ctx.config) || {});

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

// 不依赖抖音登录的短剧源，按优先级排队；星芽挂了还有小猫/久久，避免单点兜底变单点故障。
const DRAMA_FALLBACKS = [
  { id: 'cat-niuer-duanjuxingya', name: '短剧|星芽', re: /星芽/ },
  { id: 'cat-niuer-duanjuqimiao', name: '短剧|小猫', re: /小猫/ },
  { id: 'cat-lmentor-sm3', name: '短剧|久久', re: /久久短剧/ }
];

function fallbackDramaEntries(ctx) {
  const rows = Array.from(ctx.registry?.list?.({ enabled: true }) || []);
  const out = [];
  for (const want of DRAMA_FALLBACKS) {
    const hit = rows.find((x) => x.id === want.id)
      || rows.find((x) => want.re.test(String(x.name || '')));
    if (hit && !out.some((x) => x.id === hit.id)) out.push(hit);
  }
  return out.length ? out : [{ id: 'cat-niuer-duanjuxingya', name: '短剧|星芽' }];
}

function fallbackDramaEntry(ctx) {
  return fallbackDramaEntries(ctx)[0] || null;
}

/** 兜底条目 ID 带源 key，详情才能回到正确的 T4 源；老缓存里的 xy: 继续兼容。 */
export function fallbackDramaIdOf(entry, id) {
  return `fb:${t4KeyOf(entry.id)}:${id}`;
}

export function parseFallbackDramaId(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('xy:')) {
    const ids = text.split(',').map((x) => x.trim().replace(/^xy:/, '')).filter(Boolean);
    return ids.length ? { key: t4KeyOf('cat-niuer-duanjuxingya'), ids } : null;
  }
  if (!text.startsWith('fb:')) return null;
  const ids = [];
  let key = '';
  for (const part of text.split(',')) {
    const bit = part.trim();
    const m = bit.match(/^fb:([0-9a-z]{8,20}):(.+)$/i);
    if (m) {
      if (key && key !== m[1].toLowerCase()) return null;
      key = m[1].toLowerCase();
      ids.push(m[2]);
      continue;
    }
    // 兼容壳子把多个 id 写成 `fb:key:1,2` 的形态；跨源混拼仍然拒绝。
    if (key && /^[^:]+$/.test(bit)) {
      ids.push(bit);
      continue;
    }
    return null;
  }
  return key && ids.length ? { key, ids } : null;
}

export async function fallbackDramaSearch(ctx, req, wd, pg) {
  const entries = fallbackDramaEntries(ctx).slice(0, 3);
  const tasks = entries.map(async (entry) => {
    const fb = await handleT4(ctx, t4KeyOf(entry.id), { wd, pg: String(pg) }, absBase(req, ctx));
    const list = (Array.isArray(fb?.list) ? fb.list : [])
      .filter((x) => x && x.vod_id && x.vod_name)
      .map((x) => ({ ...x, vod_id: fallbackDramaIdOf(entry, x.vod_id) }));
    if (!list.length) throw new Error('empty');
    return { list, pagecount: fb?.pagecount || pg, entry };
  });
  // 首选源先赢时，其余任务的失败不会再被 Promise.race 消费；提前挂一个空 catch，
  // 避免 Node 把「empty」当成 unhandledRejection 打进日志。Promise.any 仍会拿到原 promise 的拒绝。
  for (const task of tasks) task.catch(() => {});

  // 先给首选源一个短暂的优先窗口：星芽能在窗口内返回就用星芽，
  // 超过窗口或直接失败再让更快的兜底源接管，避免“谁快谁上”导致结果跳源。
  const GRACE = 1200;
  const TIMEOUT = Symbol('fallback-timeout');
  let timer = null;
  try {
    const head = await Promise.race([
      tasks[0],
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), GRACE); })
    ]);
    if (head !== TIMEOUT) return head;
  } catch {
    /* 首选源直接失败，走下面的并发兜底 */
  } finally {
    if (timer) clearTimeout(timer);
  }

  try {
    return await Promise.any(tasks);
  } catch (err) {
    const reasons = Array.isArray(err?.errors) ? err.errors : [err];
    for (let i = 0; i < reasons.length; i += 1) {
      ctx.logger?.warn('短剧兜底源失败', { wd, source: entries[i]?.id, err: reasons[i]?.message || String(reasons[i]) });
    }
    return null;
  }
}

export async function handleHgCms(ctx, url, req) {
  await loadRiskState(ctx);
  const fallbackMode = String(url.searchParams.get('mode') || DEFAULT_MODE).trim() || DEFAULT_MODE;
  const ac = String(url.searchParams.get('ac') || 'list').toLowerCase();
  const idsParam = String(url.searchParams.get('ids') || url.searchParams.get('id') || '').trim();

  // 抖音风控时搜索结果会退到不依赖登录的短剧源；条目 ID 里带源 key，
  // 详情再回到对应的 T4 源。壳子不需要感知多套协议，也不需要知道兜底源是谁。
  const fallback = ac === 'detail' ? parseFallbackDramaId(idsParam) : null;
  if (fallback) {
    // handleT4 读的是普通对象属性（params.ids），不能传 URLSearchParams。
    return handleT4(ctx, fallback.key, { ac: 'detail', ids: fallback.ids.join(',') }, absBase(req, ctx));
  }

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
  const searchKey = `search|${wd}|${mode}|${pg}`;
  const hit = wd ? searchCache.get(searchKey) : listCache.get(cacheKey);
  if (hit && Date.now() - hit.at < (wd ? SEARCH_TTL : LIST_TTL)) {
    return wd ? { ...hit.data, msg: `${hit.data.msg || '数据列表'}（缓存）` } : hit.data;
  }
  // 风控冷却期内不再打上游；有旧缓存就先给旧的，别让用户看到“源坏了”。
  if (wd && searchRisk.until > Date.now()) {
    if (hit) return { ...hit.data, msg: '抖音搜索风控中，展示上次缓存结果', risk: riskInfo(hit.data?.risk?.fallback || '') };
    // 冷却期内也别直接给空：抖音风控时星芽还能搜，先把结果兜住。
    const fb = mode === 'douyin' ? await fallbackDramaSearch(ctx, req, wd, pg) : null;
    if (fb) {
      const result = {
        code: 1,
        msg: `抖音搜索风控中，已切${fb.entry.name || '星芽短剧'}兜底`,
        page: pg,
        pagecount: fb.pagecount,
        limit: 20,
        total: fb.list.length,
        list: fb.list,
        risk: riskInfo(fb.entry.name || '星芽短剧')
      };
      cacheSet(searchCache, searchKey, { at: Date.now(), data: result });
      return result;
    }
    return {
      code: 1,
      msg: searchRisk.message || '抖音搜索风控中，请稍后再试',
      page: pg,
      pagecount: pg,
      limit: 20,
      total: 0,
      list: [],
      risk: riskInfo()
    };
  }

  let payload;
  try {
    if (wd) {
      await paceSearch();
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
    const sectionError = sections.map((s) => String(s?.error || '')).filter(Boolean).join('；');
    if (isRiskError(sectionError)) {
      const risk = markSearchRisk(ctx, sectionError);
      ctx.logger?.warn('短剧搜索触发抖音风控，切星芽兜底', { wd, mode, kind: risk.kind, count: risk.count, err: sectionError });
      const fb = mode === 'douyin' ? await fallbackDramaSearch(ctx, req, wd, pg) : null;
      if (fb) {
        const result = {
          code: 1,
          msg: `抖音搜索触发风控，已切${fb.entry.name || '星芽短剧'}兜底`,
          page: pg,
          pagecount: fb.pagecount,
          limit: 20,
          total: fb.list.length,
          list: fb.list,
          risk: riskInfo(fb.entry.name || '星芽短剧')
        };
        cacheSet(searchCache, searchKey, { at: Date.now(), data: result });
        return result;
      }
      return { code: 1, msg: searchRisk.message, page: pg, pagecount: pg, limit: 20, total: 0, list: [], risk: riskInfo() };
    }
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
  // 真正拿到结果才重置风险计数；空结果也可能是风控的软表现，不能当作恢复。
  if (wd && rows.length && searchRisk.until && Date.now() > searchRisk.until) {
    searchRisk = { until: 0, message: '', kind: '', count: 0, at: 0 };
    void saveRiskState(ctx);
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
  if (list.length) {
    if (wd) {
      // 有结果就说明当前登录态/签名是通的，解除冷却。
      searchRisk = { until: 0, message: '' };
      cacheSet(searchCache, searchKey, { at: Date.now(), data: result });
    } else {
      listCache.set(cacheKey, { at: Date.now(), data: result });
    }
  }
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
