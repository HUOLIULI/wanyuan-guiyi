/**
 * 导出：把库里挑出来的源变成「别的客户端能直接吃」的格式。
 *
 * 为什么单独一个模块：出口（/t4.json、/json/all.json）是给壳子**在线订阅**用的，
 * 一改口径就影响所有用户；导出是「带走一份」，允许按板块/分组/可用性切片，
 * 也允许导成 Legado 原始书源。两者的过滤逻辑不该缠在一起。
 *
 * 三种格式：
 *   tvbox  —— 标准 TVBox/DSPlayer 配置（api 指回本机 /api/<key>），任何板块的源都能导
 *   legado —— 原始书源 JSON 数组，只对 legado 板块有意义（别的引擎没有书源结构）
 *   t4     —— 本机 T4 原始配置，调试用
 */
import { AppError, ErrorCode } from '../core/errors.js';
import { loadHealth } from './health.js';
import { buildT4Config } from './t4.js';
import { boardOf } from '../core/registry.js';

/**
 * 按板块/分组/媒体类型挑源；only=ok 时剔除「已知不可用」的。
 *
 * 「已知」有两个来源，缺一不可：
 *   1. 运行时熔断（这个进程里刚失败过）
 *   2. 体检记录（这台机器重启了，但上次体检结论还管用）
 * 只认第 1 个的话，重启后所有源都「没失败过」，only=ok 就等于全部——
 * 名字写着「只含可用」，导出来一堆死站，用户没法分辨。
 */
export function pickEntries(ctx, { board = '', group = '', mediaType = '', only = '', includeDisabled = false, health = null } = {}) {
  // 默认只导出启用的：停用是「明确不让壳子看」的意思，导出里带上就自相矛盾。
  // 但巡检按规则停掉的那批（影视站目前有 50 多条）用户可能想连停用的一起带走，
  // 所以留 all=1 这条口子，且数量差异在 /api/v1/export 里直接写出来。
  let list = ctx.registry.list(includeDisabled ? {} : { enabled: true });
  if (!includeDisabled) list = list.filter((e) => e.enabled !== false);
  if (board) list = list.filter((e) => boardOf(e.engine) === board);
  if (group) list = list.filter((e) => (e.group || '') === group);
  if (mediaType) list = list.filter((e) => e.mediaType === mediaType);
  if (only === 'ok') {
    // 运行时统计里明确不可用的才剔掉。没跑过一次的源不算坏——
    // 那是「不知道」，不是「不能用」，悄悄删掉会让导出的配置莫名少源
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

export function exportTvbox(ctx, opts = {}) {
  const entries = pickEntries(ctx, opts);
  // 当前内核的 buildT4Config 只认 registry.list()，这里用一次性注册表包住筛选结果，
  // 避免为了「导出」再复制一套 T4 拼装逻辑。
  const config = buildT4Config({
    registry: { list: () => entries },
    baseUrl: opts.baseUrl || '',
    token: opts.token || '',
    liveUrl: opts.liveUrl || '',
    parses: ctx.jx?.t4Parses({ baseUrl: opts.baseUrl || '', token: opts.token || '' }) || []
  });
  return config;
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
    sources.push(e.raw || {});
  }
  return { sources, skipped, total: sources.length };
}

export function registerExport(router, ctx) {
  const baseOf = (req) => {
    // 服务器可能挂在反代后面：优先用配置里的 publicBase，其次按请求头还原
    const conf = ctx.config?.server || {};
    if (conf.publicBase) return String(conf.publicBase).replace(/\/+$/, '');
    const host = req?.headers?.host || '';
    const proto = String(req?.headers?.['x-forwarded-proto'] || 'http').split(',')[0].trim();
    return host ? `${proto}://${host}` : `http://127.0.0.1:${conf.port || 7788}`;
  };

  // 注意：/export/*.json 的裸输出在 app.js 里（Router 会统一包成 {code,data}，
  // 壳子读不了）。这里只留管理台用的地址清单。
  router.get('/export/tvbox.preview.json', async (req, url) => {
    const q = url.searchParams;
    const health = (await loadHealth(ctx).catch(() => null))?.sources || null;
    return exportTvbox(ctx, {
      health,
      board: q.get('board') || '',
      group: q.get('group') || '',
      mediaType: q.get('mediaType') || '',
      only: q.get('only') || '',
      baseUrl: baseOf(req),
      token: '',
      apiPath: 'api',
      liveUrl: q.get('live') || ''
    });
  });

  router.get('/export/legado.preview.json', async (req, url) => {
    const q = url.searchParams;
    const health = (await loadHealth(ctx).catch(() => null))?.sources || null;
    const r = exportLegado(ctx, {
      health,
      board: q.get('board') || 'legado',
      group: q.get('group') || '',
      mediaType: q.get('mediaType') || '',
      only: q.get('only') || ''
    });
    return r.sources;
  });

  // 给管理台用：把可复制的地址算好，别让用户自己拼参数
  router.get('/api/v1/export', async (req) => {
    const base = baseOf(req);
    const health = (await loadHealth(ctx).catch(() => null))?.sources || null;
    const board = (b) => pickEntries(ctx, { board: b, health }).length;
    const rows = [
      { name: '全部（TVBox/DSPlayer 配置）', url: `${base}/export/tvbox.json`, count: pickEntries(ctx, { health }).length },
      { name: '全部·只含可用', url: `${base}/export/tvbox.json?only=ok`, count: pickEntries(ctx, { only: 'ok', health }).length },
      { name: 'Legado 板块', url: `${base}/export/tvbox.json?board=legado`, count: board('legado') },
      { name: '影视站板块', url: `${base}/export/tvbox.json?board=tvbox`, count: board('tvbox') },
      { name: 'Legado 原始书源', url: `${base}/export/legado.json`, count: pickEntries(ctx, { board: 'legado', health }).length },
      { name: '全部（含已停用）', url: `${base}/export/tvbox.json?all=1`, count: pickEntries(ctx, { includeDisabled: true, health }).length }
    ];
    return { base, items: rows };
  });
}

export { AppError, ErrorCode };
