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
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from '../core/atomic.js';
import { loadHealth, untrustedSourceIds, catSearchMissingIds, healthStamp } from './health.js';
import { buildT4Config } from './t4.js';
import { buildDsConfig } from './site-api.js';
import { profileAllowsEntry, profileSignature } from './profiles.js';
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
  exclude = null,
  profile = null
} = {}) {
  const listOpts = includeDisabled ? {} : { enabled: true };
  if (channel) listOpts.channel = channel;
  let list = ctx.registry.list(listOpts);
  if (profile) list = list.filter((e) => profileAllowsEntry(profile, e));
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

/** 可选 `top=N`：按 mediaType 各取前 N 条；不传/0 不做任何截断。 */
function capEntriesByType(entries, top = 0) {
  const limit = Math.min(500, Number(top) || 0);
  if (!limit) return entries;
  const seen = new Map();
  const out = [];
  for (const entry of entries) {
    const kind = entry.mediaType || 'video';
    const count = seen.get(kind) || 0;
    if (count >= limit) continue;
    seen.set(kind, count + 1);
    out.push(entry);
  }
  return out;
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
  const entries = capEntriesByType(pickEntries(ctx, opts), opts.top);
  return buildDsConfig({
    registry: entriesRegistry(entries),
    baseUrl: opts.baseUrl || '',
    token: opts.token || '',
    liveUrl: opts.liveUrl || '',
    parses: ctx.jx?.t4Parses({ baseUrl: opts.baseUrl || '', token: opts.token || '' }) || [],
    modules: ctx.modules,
    searchOff: opts.searchOff || null,
    profile: opts.profile || null,
    healthRows: opts.healthRows || null
  });
}

export function exportT4(ctx, opts = {}) {
  const picked = pickEntries(ctx, opts);
  // 默认 registry：保持原有注册顺序。只有显式 order=health 才重排，
  // 而且只读本次请求已经加载的体检快照，不在出口路径上发起实时体检。
  const ordered = opts.order === 'health' ? sortT4EntriesByHealth(picked, opts.healthRows || {}) : picked;
  const entries = capEntriesByType(ordered, opts.top);
  return buildT4Config({
    registry: entriesRegistry(entries),
    baseUrl: opts.baseUrl || '',
    token: opts.token || '',
    liveUrl: opts.liveUrl || '',
    parses: ctx.jx?.t4Parses({ baseUrl: opts.baseUrl || '', token: opts.token || '' }) || [],
    modules: ctx.modules,
    searchOff: opts.searchOff || null,
    profile: opts.profile || null,
    healthRows: opts.healthRows || null
  });
}

export function exportLegado(ctx, opts = {}) {
  const entries = capEntriesByType(pickEntries(ctx, { ...opts, board: opts.board || 'legado' }), opts.top);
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

export async function exportOptions(ctx, q, { baseUrl = '', forcedChannel = '', token = ctx.config?.token || '', profile = null } = {}) {
  const key = [
    ctxId(ctx),
    registryId(ctx.registry),
    ctx.registry?.revision || 0,
    await healthStamp(ctx),
    qualityConfigSignature(ctx),
    adultSignature(ctx),
    moduleStatusSignature(ctx),
    token,
    profileSignature(profile),
    baseUrl,
    forcedChannel,
    queryKey(q)
  ].join('|');
  const hit = EXPORT_OPTIONS_CACHE.get(key);
  if (hit?.data) return hit.data;
  if (hit?.pending) return hit.pending;
  const pending = computeExportOptions(ctx, q, { baseUrl, forcedChannel, token, profile })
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

async function computeExportOptions(ctx, q, { baseUrl = '', forcedChannel = '', token = ctx.config?.token || '', profile = null } = {}) {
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
  const topRaw = String(q.get('top') || '').trim();
  const topNum = Number(topRaw);
  if (topRaw && (!/^\d+$/.test(topRaw) || topNum < 1 || topNum > 500)) {
    throw new AppError(ErrorCode.BAD_REQUEST, `top 必须是 1-500 的整数，收到：${topRaw}`, 400);
  }
  const top = topRaw ? topNum : 0;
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
    top,
    healthRows,
    channel: rawChannel,
    health: only === 'ok' ? healthRows : null,
    searchOff,
    exclude,
    requirePlay,
    allowParse,
    baseUrl,
    token,
    profile,
    liveUrl: String(q.get('live') || '')
  };
}

/**
 * 统一 T4 请求适配层：/t4.json 和 /export/t4.json 都走这里。
 * 只做参数映射（cat→group、出口/质量闸门），真正的条数与配置由 buildExportPayload 出。
 */
const T4_CONFIG_CACHE = new Map();
const T4_LAST_GOOD_FILE = 't4-last-good.json';
const T4_LAST_GOOD_MAX = 4;
let T4_LAST_GOOD_CHAIN = Promise.resolve();

/**
 * last-good 的键故意不包含 healthStamp / registry.revision：
 * 那些字段每次体检都会变，若按完整缓存键存，源池一变更就永远找不到上一份可用的配置。
 * 这里按「租户地址 + 出口 + 查询条件」存，命中后只标记 stale，不冒充实时。
 */
function t4LastGoodScope(ctx, { baseUrl = '', token = '', forcedChannel = '', liveUrl = '', params, profile = null }) {
  const tokenKey = token ? crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16) : '';
  return [ctxId(ctx), baseUrl, tokenKey, profileSignature(profile), forcedChannel, liveUrl, queryKey(params)].join('|');
}

function t4LastGoodPath(ctx) {
  if (!ctx?.configDir) return '';
  return path.join(ctx.configDir, T4_LAST_GOOD_FILE);
}

/**
 * 写入 last-good 前先判断「这次结果算不算一份可用配置」。
 *
 * 为什么需要：出口构建成功但 0 条（registry 瞬时读空、闸门把源全滤掉）时，
 * 旧逻辑照样刷新快照，于是快照从「N 个源」退化成「0 个源」；此后真正的构建失败
 * 回退拿到的也是空配置，壳子直接白屏。快照本来就空/不存在时允许写入，
 * 免得用户清空源池后旧快照永远赖着不走。
 */
async function saveLastGoodIfUsable(ctx, scope, payload, { kind, read, save }) {
  const count = Number(payload?.count) || 0;
  if (count > 0) {
    await save(ctx, scope, payload);
    return;
  }
  const prev = await read(ctx, scope);
  const prevCount = Number(prev?.data?.count) || 0;
  if (prevCount > 0) {
    ctx.logger?.warn?.('出口本次 0 条，保留上一份非空 last-good', {
      kind,
      prevCount,
      prevSavedAt: new Date(Number(prev.at) || Date.now()).toISOString(),
      scope: scope.slice(-24)
    });
    return;
  }
  await save(ctx, scope, payload);
}

async function readT4LastGood(ctx, scope) {
  const file = t4LastGoodPath(ctx);
  if (!file) return null;
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    const row = data?.entries?.[scope];
    if (!row?.data || typeof row.data !== 'object') return null;
    return row;
  } catch {
    return null;
  }
}

async function saveT4LastGood(ctx, scope, data) {
  const file = t4LastGoodPath(ctx);
  if (!file) return;
  const run = async () => {
    try {
      let entries = {};
      try {
        const old = JSON.parse(await fs.readFile(file, 'utf8'));
        if (old?.entries && typeof old.entries === 'object') entries = old.entries;
      } catch {
        /* first write / corrupt file: overwrite */
      }
      entries[scope] = { at: Date.now(), data };
      const keys = Object.keys(entries);
      for (const key of keys.slice(0, Math.max(0, keys.length - T4_LAST_GOOD_MAX))) delete entries[key];
      await writeJsonAtomic(file, { version: 1, updatedAt: Date.now(), entries });
    } catch {
      /* 出口降级是锦上添花，落盘失败不能影响正常响应 */
    }
  };
  // 串行化读-改-写，避免两个出口并发重建时互相覆盖 entries。
  T4_LAST_GOOD_CHAIN = T4_LAST_GOOD_CHAIN.then(run, run);
  await T4_LAST_GOOD_CHAIN;
}

function markT4Cache(data, { hit = false, stale = false, at = 0 } = {}) {
  for (const [key, value] of Object.entries({ cacheHit: hit, stale, staleAt: stale ? at : 0 })) {
    Object.defineProperty(data, key, { value, enumerable: false, configurable: true });
  }
  return data;
}

/**
 * 出口生成告警是旁路动作：未配置告警、webhook 超时或告警自身抛错，都不能影响壳子拿到响应。
 * 是否真的发送（阈值/冷却/4xx 过滤）统一由 AlertService.notifyExportFailure 决定。
 */
function emitExportAlert(ctx, info) {
  const alerts = ctx?.alerts;
  if (!alerts || typeof alerts.notifyExportFailure !== 'function') return;
  try {
    const result = alerts.notifyExportFailure(info);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch {
    /* 告警失败不影响出口主流程 */
  }
}

export async function buildT4ForRequest(ctx, { baseUrl = '', query = null, forcedChannel = '', liveUrl = '', token = ctx.config?.token || '', profile = null } = {}) {
  const params = new URLSearchParams(query || undefined);
  // 兼容旧参数：only_working=1 等价于只剔除明确失败、保留未测。
  if (params.get('only_working') === '1') params.set('only', 'ok');
  if (!params.get('group')) {
    const cat = categoryIdOf(params.get('cat'));
    if (cat) params.set('group', cat);
  }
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
    profileSignature(profile),
    baseUrl,
    forcedChannel,
    liveUrl,
    queryKey(params)
  ].join('|');
  const scope = t4LastGoodScope(ctx, { baseUrl, token, forcedChannel, liveUrl, params, profile });
  const hit = T4_CONFIG_CACHE.get(key);
  if (hit?.data) {
    // 非枚举的命中标记：只给 HTTP 层加可观测响应头，不污染壳子读到的 T4 JSON。
    return markT4Cache(hit.data, { hit: true, at: hit.at });
  }
  // 首次/源变更后并发拉配置，只让一个请求真正重建，其余等同一个结果。
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    const baseOpts = await exportOptions(ctx, params, { baseUrl, forcedChannel, token, profile });
    // exportOptions 是共享缓存对象：不能直接改 liveUrl，否则并发请求会互相串地址。
    const opts = { ...baseOpts, profile };
    if (liveUrl) opts.liveUrl = liveUrl;
    const out = buildExportPayload(ctx, 't4', opts);
    markT4Cache(out, { hit: false });
    // 构建成功但 0 条也是出口异常（可能是可信过滤/闸门把源全滤掉）；冷却在 AlertService。
    if (Number(out.count) === 0) {
      emitExportAlert(ctx, {
        kind: 't4',
        channel: out.channel || forcedChannel || 'pure',
        count: out.count
      });
    }
    return out;
  })()
    .then(async (out) => {
      putBounded(T4_CONFIG_CACHE, key, { at: Date.now(), data: out }, 32);
      // 成功构建才刷新 last-good；失败绝不能覆盖上一份可用配置。
      // 配置档的配置里含着该设备的订阅令牌，不落盘；否则 last-good 会绕过「只存哈希」。
      // 「构建成功但 0 条」同样不是可用配置：瞬时读空会让快照变成空壳，真失败时回退也救不回来，
      // 所以只在快照本来就空时才接受 0 条写入。
      if (!profile) await saveLastGoodIfUsable(ctx, scope, out, {
        kind: 't4', read: readT4LastGood, save: saveT4LastGood
      });
      return out;
    })
    .catch(async (err) => {
      T4_CONFIG_CACHE.delete(key);
      // 即使下面回退到 last-good，本次实时构建仍然失败，需要留告警证据；
      // 4xx（参数错误、成人出口未开等客户端问题）在 AlertService 内被过滤。
      emitExportAlert(ctx, {
        kind: 't4',
        channel: forcedChannel || 'pure',
        error: err
      });
      ctx.logger?.warn?.('T4 出口实时构建失败，尝试 last-good 回退', {
        error: String(err?.message || err).slice(0, 200),
        status: Number(err?.status) || 0,
        scope: scope.slice(-24)
      });
      if (!profile) {
        const stale = await readT4LastGood(ctx, scope);
        if (stale) {
          // 源池/体检读失败时，壳子拿到上一份可用配置比 502 更可服务；stale 标记只给响应头。
          ctx.logger?.warn?.('T4 出口已回退到 last-good', {
            savedAt: new Date(stale.at).toISOString(),
            count: Number(stale.data?.count) || 0
          });
          return markT4Cache(stale.data, { hit: false, stale: true, at: stale.at });
        }
      }
      throw err;
    });
  putBounded(T4_CONFIG_CACHE, key, { at: 0, pending }, 32);
  return pending;
}

/**
 * TVBox / Legado 出口的 last-good。
 *
 * T4 从批次 O 起已经有持久快照；TVBox 和 Legado 仍直接重算，一旦 health / registry
 * 在请求瞬间读失败，壳子会从「有配置」直接掉到 502。这里复用同一套思路：
 * 成功构建才刷新快照，失败按「地址 + 出口 + 查询条件」回退上一份可用 JSON。
 */
const OUTLET_CACHE = new Map();
const OUTLET_LAST_GOOD_FILE = 'export-last-good.json';
const OUTLET_LAST_GOOD_MAX = 8;
let OUTLET_LAST_GOOD_CHAIN = Promise.resolve();

function outletLastGoodScope(ctx, { kind, baseUrl = '', token = '', forcedChannel = '', liveUrl = '', params, profile = null }) {
  const tokenKey = token ? crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16) : '';
  return [ctxId(ctx), baseUrl, tokenKey, profileSignature(profile), forcedChannel, liveUrl, kind, queryKey(params)].join('|');
}

function outletLastGoodPath(ctx) {
  if (!ctx?.configDir) return '';
  return path.join(ctx.configDir, OUTLET_LAST_GOOD_FILE);
}

async function readOutletLastGood(ctx, scope) {
  const file = outletLastGoodPath(ctx);
  if (!file) return null;
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    const row = data?.entries?.[scope];
    if (!row?.data || typeof row.data !== 'object') return null;
    return row;
  } catch {
    return null;
  }
}

async function saveOutletLastGood(ctx, scope, payload) {
  const file = outletLastGoodPath(ctx);
  if (!file) return;
  const run = async () => {
    try {
      let entries = {};
      try {
        const old = JSON.parse(await fs.readFile(file, 'utf8'));
        if (old?.entries && typeof old.entries === 'object') entries = old.entries;
      } catch {
        /* 首次写或文件损坏：直接覆盖 */
      }
      entries[scope] = { at: Date.now(), data: payload };
      const keys = Object.keys(entries);
      for (const key of keys.slice(0, Math.max(0, keys.length - OUTLET_LAST_GOOD_MAX))) delete entries[key];
      await writeJsonAtomic(file, { version: 1, updatedAt: Date.now(), entries });
    } catch {
      /* 快照是保底能力，落盘失败不能影响正常响应 */
    }
  };
  OUTLET_LAST_GOOD_CHAIN = OUTLET_LAST_GOOD_CHAIN.then(run, run);
  await OUTLET_LAST_GOOD_CHAIN;
}

function markOutletCache(payload, { hit = false, stale = false, at = 0 } = {}) {
  for (const [key, value] of Object.entries({ cacheHit: hit, stale, staleAt: stale ? at : 0 })) {
    Object.defineProperty(payload, key, { value, enumerable: false, configurable: true });
  }
  return payload;
}

/**
 * 非 T4 的在线出口适配层：/json 聚合与 /export/tvbox|legado 都走这里。
 * 参数口径与 buildT4ForRequest 对齐，但构建器按 kind 分派，避免把 T4 字段硬套给 TVBox。
 */
export async function buildOutletForRequest(ctx, kind, { baseUrl = '', query = null, forcedChannel = '', liveUrl = '', token = ctx.config?.token || '', profile = null } = {}) {
  if (kind !== 'tvbox' && kind !== 'legado') throw new AppError(ErrorCode.BAD_REQUEST, `未知出口格式：${kind}`, 400);
  const params = new URLSearchParams(query || undefined);
  if (params.get('only_working') === '1') params.set('only', 'ok');
  if (!params.get('group')) {
    const cat = categoryIdOf(params.get('cat'));
    if (cat) params.set('group', cat);
  }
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
    profileSignature(profile),
    baseUrl,
    forcedChannel,
    liveUrl,
    kind,
    queryKey(params)
  ].join('|');
  const scope = outletLastGoodScope(ctx, { kind, baseUrl, token, forcedChannel, liveUrl, params, profile });
  const hit = OUTLET_CACHE.get(key);
  if (hit?.data) return markOutletCache(hit.data, { hit: true, at: hit.at });
  if (hit?.pending) return hit.pending;
  const pending = (async () => {
    const baseOpts = await exportOptions(ctx, params, { baseUrl, forcedChannel, token, profile });
    const opts = { ...baseOpts, profile };
    if (liveUrl) opts.liveUrl = liveUrl;
    if (kind === 'legado' && !opts.board && !profile?.scope?.board) opts.board = 'legado';
    const payload = buildExportPayload(ctx, kind, opts);
    if (Number(payload.count) === 0) {
      emitExportAlert(ctx, {
        kind,
        channel: payload.channel || forcedChannel || opts.channel || 'pure',
        count: payload.count
      });
    }
    return payload;
  })()
    .then(async (payload) => {
      putBounded(OUTLET_CACHE, key, { at: Date.now(), data: payload }, 24);
      // 与 T4 同一口径：配置档产物含订阅令牌，只留在内存缓存，不落盘；0 条也不覆盖非空快照。
      if (!profile) await saveLastGoodIfUsable(ctx, scope, payload, {
        kind, read: readOutletLastGood, save: saveOutletLastGood
      });
      markOutletCache(payload, { hit: false });
      return payload;
    })
    .catch(async (err) => {
      OUTLET_CACHE.delete(key);
      emitExportAlert(ctx, {
        kind,
        channel: forcedChannel || 'pure',
        error: err
      });
      ctx.logger?.warn?.(`${kind} 出口实时构建失败，尝试 last-good 回退`, {
        error: String(err?.message || err).slice(0, 200),
        status: Number(err?.status) || 0,
        scope: scope.slice(-24)
      });
      if (!profile) {
        const stale = await readOutletLastGood(ctx, scope);
        if (stale) {
          ctx.logger?.warn?.(`${kind} 出口已回退到 last-good`, {
            savedAt: new Date(stale.at).toISOString(),
            count: Number(stale.data?.count) || 0
          });
          return markOutletCache(stale.data, { stale: true, at: stale.at });
        }
      }
      throw err;
    });
  putBounded(OUTLET_CACHE, key, { at: 0, pending }, 24);
  return pending;
}

/** 裸导出入口：返回壳子能直接吃的 JSON，不套 {code,msg,data}。 */
export async function handleExport(ctx, pathname, url, baseUrl, token = ctx.config?.token || '', profile = null) {
  const route = EXPORT_ROUTES[pathname];
  if (!route) throw new AppError(ErrorCode.NOT_FOUND, `导出不存在：${pathname}`, 404);
  if (route.kind === 't4') {
    return buildT4ForRequest(ctx, { baseUrl, query: url.searchParams, forcedChannel: route.channel || '', token, profile });
  }
  // 非 T4 出口也走持久 last-good；参数映射和 buildExportPayload 仍保持单一入口。
  const liveUrl = profile?.scope?.live === false ? '' : String(url.searchParams.get('live') || '');
  return buildOutletForRequest(ctx, route.kind, {
    baseUrl,
    query: url.searchParams,
    forcedChannel: route.channel || '',
    liveUrl,
    token,
    profile
  });
}

export { AppError, ErrorCode };
