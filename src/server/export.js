/**
 * 导出：把库里挑出来的源变成「别的客户端能直接吃」的格式。
 *
 * 为什么单独一个模块：出口（/t4.json、/json/all.json）是给壳子**在线订阅**用的，
 * 一改口径就影响所有用户；导出是「带走一份」，允许按板块/分组/可用性切片，
 * 也允许导成 Legado 原始书源。两者的过滤逻辑不该缠在一起。
 *
 * 三种格式，三种真实形态，不能互相冒充：
 *   tvbox  —— TVBox/DSPlayer 配置，api 指回 /api/<key>
 *   t4     —— 万源 T4 配置，api 指回 /t4/<key>
 *   legado —— 原始书源 JSON 数组，只对 legado 板块有意义
 *
 * 所有导出默认走「纯净 + 可信」口径，与 /t4.json 完全一致：
 *   - 未测/失败/停用的源默认不出（?quality=all 才看全量）
 *   - 纯净出口永远不含圣人源
 *   - ?channel=adult / ?channel=all 必须圣人出口已开，否则 403
 */
import { AppError, ErrorCode } from '../core/errors.js';
import { loadHealth, untrustedSourceIds, catSearchMissingIds, healthStamp } from './health.js';
import { buildT4Config } from './t4.js';
import { buildDsConfig } from './site-api.js';
import { boardOf } from '../core/registry.js';
import { categoryIdOf } from '../core/taxonomy.js';
import { healthScore, qualityOf } from '../core/quality.js';
import { ctxId, registryId } from './cache-key.js';

/**
 * 导出/源池缓存键里的「运行时状态」。
 *
 * 出口配置是纯读模型：源集合、体检结论、模块在线状态、JX parses、壳子地址
 * 六样不变时，同一份 JSON 可以反复发。以前 `/t4.json` 每次都重读 health.json、
 * 重跑 357 条源的可信判定、重新拼 300 个站点；现在只在状态真正变化时重建。
 */
export function modulesFingerprint(ctx) {
  const rows = ctx?.modules?.modules;
  if (!rows || typeof rows.values !== 'function') return '';
  let out = '';
  for (const mod of rows.values()) {
    out += `${mod.id}:${mod.enabled === false ? 0 : 1}:${mod.status || ''};`;
  }
  return out;
}

function moduleStatusSignature(ctx) {
  return modulesFingerprint(ctx);
}

function qualityConfigSignature(ctx) {
  const q = ctx?.config?.quality || {};
  return `${q.requirePlayForVideo ? 1 : 0}:${q.allowNeedsParse === false ? 0 : 1}`;
}

function adultSignature(ctx) {
  return ctx?.channels?.isOpen?.('adult') ? '1' : '0';
}

function parsesSignature(ctx, baseUrl, token) {
  try {
    return JSON.stringify(ctx?.jx?.t4Parses?.({ baseUrl, token }) || []);
  } catch {
    return '';
  }
}

/** 按原始 query 排序做键：同名参数顺序不同不应该多建一份缓存。 */
function queryKey(query) {
  const params = new URLSearchParams(query || undefined);
  return [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('&');
}

function putBounded(map, key, value, max = 48) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

/**
 * 按板块/分组/媒体类型/质量/出口挑源。
 *
 * 「默认可信」与「only=ok」不是一回事：
 *   - 默认 trusted 用 untrustedSourceIds()，未测也会被排除（没有证据就不出源）
 *   - only=ok 只剔除明确失败，保留未测（排障时想看「还有哪些没跑」）
 * 这里的 exclude 由调用方算好传进来，避免每次导出都重新读一遍体检。
 */
export function pickEntries(ctx, {
  board = '',
  group = '',
  mediaType = '',
  only = '',
  includeDisabled = false,
  health = null,
  channel = 'pure',
  exclude = null
} = {}) {
  const listOpts = includeDisabled ? {} : { enabled: true };
  if (channel) listOpts.channel = channel;
  let list = ctx.registry.list(listOpts);
  if (!includeDisabled) list = list.filter((e) => e.enabled !== false);
  if (board) list = list.filter((e) => boardOf(e.engine) === board);
  if (group) list = list.filter((e) => (e.group || '') === group);
  if (mediaType) list = list.filter((e) => e.mediaType === mediaType);
  if (exclude && exclude.size) list = list.filter((e) => !exclude.has(e.id));
  if (only === 'ok') {
    // 运行时统计里明确不可用的才剔掉。没跑过一次的源不算坏——
    // 那是「不知道」，不是「不能用」，悄悄删掉会让导出的配置莫名少源。
    const dead = new Set(
      (ctx.gateway?.health?.()?.sources || []).filter((s) => s.available === false).map((s) => s.id)
    );
    const probed = health && typeof health === 'object' ? health : null;
    list = list.filter((e) => {
      if (dead.has(e.id)) return false;
      const row = probed ? probed[e.id] : null;
      // 体检明确说不行（连不上）的剔掉；empty/slow 在壳子里还能用，留着
      if (row && row.ok === false) return false;
      return true;
    });
  }
  return list;
}

/** 一次性注册表：把已经筛好的 entries 交给配置构建器，避免复制拼装逻辑。 */
function entriesRegistry(entries) {
  return { list: () => entries };
}

/**
 * T4 健康排序：只消费调用方传入的体检快照，不触发任何探活。
 *
 * 分层口径：可用（playable/readable/searchable）→ degraded → 其余（failed/untested/disabled）。
 * 同层按 healthScore 降序，同分按最近一次体检延迟升序；缺失/非法延迟排最后，
 * 最后用注册表原顺序兜底，保证同一份输入每次得到完全相同的顺序。
 */
export function sortT4EntriesByHealth(entries, healthRows = {}) {
  return entries
    .map((entry, index) => {
      const row = healthRows?.[entry.id] || null;
      const quality = qualityOf(entry, row);
      const tier = quality === 'degraded' ? 1 : quality === 'failed' || quality === 'untested' || quality === 'disabled' ? 2 : 0;
      const ms = Number(row?.ms);
      return { entry, index, tier, score: healthScore(row), ms: Number.isFinite(ms) && ms > 0 ? ms : Infinity };
    })
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.score !== b.score) return b.score - a.score;
      if (a.ms !== b.ms) return a.ms === Infinity ? 1 : b.ms === Infinity ? -1 : a.ms - b.ms;
      return a.index - b.index;
    })
    .map((x) => x.entry);
}

export function exportTvbox(ctx, opts = {}) {
  const entries = pickEntries(ctx, opts);
  return buildDsConfig({
    registry: entriesRegistry(entries),
    baseUrl: opts.baseUrl || '',
    token: opts.token || '',
    liveUrl: opts.liveUrl || '',
    parses: ctx.jx?.t4Parses({ baseUrl: opts.baseUrl || '', token: opts.token || '' }) || [],
    modules: ctx.modules,
    searchOff: opts.searchOff || null
  });
}

export function exportT4(ctx, opts = {}) {
  const picked = pickEntries(ctx, opts);
  // 默认 registry：保持原有注册顺序。只有显式 order=health 才重排，
  // 而且只读本次请求已经加载的体检快照，不在出口路径上发起实时体检。
  const entries = opts.order === 'health' ? sortT4EntriesByHealth(picked, opts.healthRows || {}) : picked;
  return buildT4Config({
    registry: entriesRegistry(entries),
    baseUrl: opts.baseUrl || '',
    token: opts.token || '',
    liveUrl: opts.liveUrl || '',
    parses: ctx.jx?.t4Parses({ baseUrl: opts.baseUrl || '', token: opts.token || '' }) || [],
    modules: ctx.modules,
    searchOff: opts.searchOff || null
  });
}

export function exportLegado(ctx, opts = {}) {
  const entries = pickEntries(ctx, { ...opts, board: opts.board || 'legado' });
  const sources = [];
  const skipped = [];
  for (const e of entries) {
    if (!String(e.engine || '').startsWith('legado')) {
      skipped.push({ id: e.id, name: e.name, why: `${e.engine} 没有 Legado 书源结构` });
      continue;
    }
    if (!e.raw || typeof e.raw !== 'object' || Array.isArray(e.raw)) {
      skipped.push({ id: e.id, name: e.name, why: '缺少可导出的 Legado 书源 JSON' });
      continue;
    }
    sources.push(e.raw);
  }
  return { sources, skipped, total: sources.length };
}

/**
 * 统一生成并返回「实际写出」的条数。
 * 公告数量必须来自这里，不能再用 pickEntries().length 另算一套口径。
 */
export function buildExportPayload(ctx, kind, opts = {}) {
  if (kind === 'tvbox') {
    const data = exportTvbox(ctx, opts);
    return { kind, data, count: data.sites.length, channel: opts.channel || 'pure' };
  }
  if (kind === 't4') {
    const data = exportT4(ctx, opts);
    return { kind, data, count: data.sites.length, channel: opts.channel || 'pure' };
  }
  if (kind === 'legado') {
    const data = exportLegado(ctx, opts);
    return { kind, data: data.sources, count: data.total, skipped: data.skipped, channel: opts.channel || 'pure' };
  }
  throw new AppError(ErrorCode.NOT_FOUND, `未知导出格式：${kind}`, 404);
}

export const EXPORT_ROUTES = Object.freeze({
  '/export/tvbox.json': { kind: 'tvbox' },
  '/export/t4.json': { kind: 't4' },
  '/export/legado.json': { kind: 'legado' },
  '/export/tvbox.preview.json': { kind: 'tvbox' },
  '/export/t4.preview.json': { kind: 't4' },
  '/export/legado.preview.json': { kind: 'legado' },
  '/export/tvbox-adult.json': { kind: 'tvbox', channel: 'adult' },
  '/export/t4-adult.json': { kind: 't4', channel: 'adult' },
  '/export/legado-adult.json': { kind: 'legado', channel: 'adult' }
});

/** 从查询串生成一套完整导出参数；成人出口的闸门也在这里，所有入口共用。 */
const EXPORT_OPTIONS_CACHE = new Map();

export async function exportOptions(ctx, q, { baseUrl = '', forcedChannel = '' } = {}) {
  const key = [
    ctxId(ctx),
    registryId(ctx.registry),
    ctx.registry?.revision || 0,
    await healthStamp(ctx),
    qualityConfigSignature(ctx),
    adultSignature(ctx),
    moduleStatusSignature(ctx),
    ctx.config?.token || '',
    baseUrl,
    forcedChannel,
    queryKey(q)
  ].join('|');
  const hit = EXPORT_OPTIONS_CACHE.get(key);
  if (hit?.data) return hit.data;
  if (hit?.pending) return hit.pending;
  const pending = computeExportOptions(ctx, q, { baseUrl, forcedChannel })
    .then((out) => {
      putBounded(EXPORT_OPTIONS_CACHE, key, { data: out }, 48);
      return out;
    })
    .catch((err) => {
      EXPORT_OPTIONS_CACHE.delete(key);
      throw err;
    });
  putBounded(EXPORT_OPTIONS_CACHE, key, { pending }, 48);
  return pending;
}

async function computeExportOptions(ctx, q, { baseUrl = '', forcedChannel = '' } = {}) {
  const rawChannel = String(forcedChannel || q.get('channel') || 'pure').toLowerCase();
  if (!['pure', 'adult', 'all'].includes(rawChannel)) {
    throw new AppError(ErrorCode.BAD_REQUEST, `未知出口：${rawChannel}（可用 pure/adult/all）`, 400);
  }
  // all 也包含圣人源：只要不是纯纯净出口，就必须先打开圣人出口。
  if (rawChannel !== 'pure' && !ctx.channels?.isOpen('adult')) {
    ctx.channels?.assertOpen?.('adult');
    throw new AppError(ErrorCode.FORBIDDEN, '圣人出口未启用，不能导出成人源', 403);
  }
  const only = String(q.get('only') || '').toLowerCase();
  if (only && only !== 'ok') {
    throw new AppError(ErrorCode.BAD_REQUEST, `未知 only 口径：${only}（只支持 ok）`, 400);
  }
  const includeDisabled = q.get('all') === '1' || q.get('includeDisabled') === '1';
  // 默认顺序必须与 1.3.0 完全一致；order=registry 可以显式写回原序。
  // 健康排序只读下面已经加载的 healthRows，不触发探活。
  const order = String(q.get('order') || 'registry').toLowerCase();
  if (!['registry', 'health'].includes(order)) {
    throw new AppError(ErrorCode.BAD_REQUEST, `未知排序口径：${order}（可用 registry/health）`, 400);
  }
  // 默认 trusted；只有用户明确要看「全量/含停用/只含可用」时才放开质量闸门。
  // 否则 all=1 会被 trusted 二次过滤成和默认一样多，公告又会说谎。
  const defaultQuality = only === 'ok' || includeDisabled ? 'all' : 'trusted';
  const quality = String(q.get('quality') || defaultQuality).toLowerCase();
  if (!['trusted', 'all'].includes(quality)) {
    throw new AppError(ErrorCode.BAD_REQUEST, `未知质量口径：${quality}（可用 trusted/all）`, 400);
  }
  // 影视播放闸门：?play=1 强制要求，?play=0 强制关闭；默认读 config.quality.requirePlayForVideo
  const play = String(q.get('play') || '').toLowerCase();
  const requirePlay = play === '1' ? true : play === '0' ? false : Boolean(ctx.config?.quality?.requirePlayForVideo);
  const allowParse = ctx.config?.quality?.allowNeedsParse !== false;
  // 体检明细一次读出，同时给 only=ok 和猫源搜索闸门用，避免每个导出读两遍。
  const healthData = await loadHealth(ctx).catch(() => null);
  const healthRows = healthData?.sources || {};
  const searchOff = catSearchMissingIds(healthRows);
  const exclude = quality === 'all' && !requirePlay
    ? null
    : await untrustedSourceIds(ctx, { requirePlay, allowParse, rows: healthRows });
  return {
    board: String(q.get('board') || ''),
    group: String(q.get('group') || ''),
    mediaType: String(q.get('mediaType') || ''),
    only,
    includeDisabled,
    order,
    healthRows: order === 'health' ? healthRows : null,
    channel: rawChannel,
    health: only === 'ok' ? healthRows : null,
    searchOff,
    exclude,
    requirePlay,
    allowParse,
    baseUrl,
    token: ctx.config?.token || '',
    liveUrl: String(q.get('live') || '')
  };
}

/**
 * 统一 T4 请求适配层：/t4.json 和 /export/t4.json 都走这里。
 * 只做参数映射（cat→group、出口/质量闸门），真正的条数与配置由 buildExportPayload 出。
 */
const T4_CONFIG_CACHE = new Map();

export async function buildT4ForRequest(ctx, { baseUrl = '', query = null, forcedChannel = '', liveUrl = '' } = {}) {
  const params = new URLSearchParams(query || undefined);
  // 兼容旧参数：only_working=1 等价于只剔除明确失败、保留未测。
  if (params.get('only_working') === '1') params.set('only', 'ok');
  if (!params.get('group')) {
    const cat = categoryIdOf(params.get('cat'));
    if (cat) params.set('group', cat);
  }
  const token = ctx.config?.token || '';
  const key = [
    ctxId(ctx),
    registryId(ctx.registry),
    ctx.registry?.revision || 0,
    await healthStamp(ctx),
    qualityConfigSignature(ctx),
    adultSignature(ctx),
    moduleStatusSignature(ctx),
    parsesSignature(ctx, baseUrl, token),
    token,
    baseUrl,
    forcedChannel,
    liveUrl,
    queryKey(params)
  ].join('|');
  const hit = T4_CONFIG_CACHE.get(key);
  if (hit?.data) {
    // 非枚举的命中标记：只给 HTTP 层加可观测响应头，不污染壳子读到的 T4 JSON。
    Object.defineProperty(hit.data, 'cacheHit', { value: true, enumerable: false, configurable: true });
    return hit.data;
  }
  // 首次/源变更后并发拉配置，只让一个请求真正重建，其余等同一个结果。
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    const baseOpts = await exportOptions(ctx, params, { baseUrl, forcedChannel });
    // exportOptions 是共享缓存对象：不能直接改 liveUrl，否则并发请求会互相串地址。
    const opts = liveUrl ? { ...baseOpts, liveUrl } : baseOpts;
    const out = buildExportPayload(ctx, 't4', opts);
    Object.defineProperty(out, 'cacheHit', { value: false, enumerable: false, configurable: true });
    return out;
  })()
    .then((out) => {
      putBounded(T4_CONFIG_CACHE, key, { at: Date.now(), data: out }, 32);
      return out;
    })
    .catch((err) => {
      T4_CONFIG_CACHE.delete(key);
      throw err;
    });
  putBounded(T4_CONFIG_CACHE, key, { at: 0, pending }, 32);
  return pending;
}

/** 裸导出入口：返回壳子能直接吃的 JSON，不套 {code,msg,data}。 */
export async function handleExport(ctx, pathname, url, baseUrl) {
  const route = EXPORT_ROUTES[pathname];
  if (!route) throw new AppError(ErrorCode.NOT_FOUND, `导出不存在：${pathname}`, 404);
  if (route.kind === 't4') {
    return buildT4ForRequest(ctx, { baseUrl, query: url.searchParams, forcedChannel: route.channel || '' });
  }
  // exportOptions 是共享缓存对象，非 T4 出口不能就地改 board。
  const opts = { ...(await exportOptions(ctx, url.searchParams, { baseUrl, forcedChannel: route.channel || '' })) };
  // Legado 原始书源按板块挑；T4/TVBox 不强制板块，想切就带 ?board=
  if (route.kind === 'legado' && !opts.board) opts.board = 'legado';
  return buildExportPayload(ctx, route.kind, opts);
}

export { AppError, ErrorCode };
