/**
 * 壳子接入地址的唯一真相源。
 *
 * 管理台以前用前端 absUrl() 自己拼地址、自己猜端口，结果：
 *   - 服务换端口后页面还写 7788；
 *   - 地址里有没有 token 取决于当前页面变量；
 *   - 公告的源数和 /t4.json 实际发出去的不一致。
 *
 * 这个接口把三件事一次算完：服务端当前 base、自动带 token 的地址、真实导出条数。
 * 页面只负责显示和复制，不再参与“地址应该长什么样”的判断。
 */
import { buildExportPayload, exportOptions } from './export.js';
import { buildPool } from './pool.js';
import { baseUrlOf, withToken } from './http.js';
import { healthStamp } from './health.js';
import { liveChannelCount } from './live-stats.js';
import { ctxId, registryId } from './cache-key.js';

const SHELLS_CACHE = new Map();

/**
 * 子服务还在并行启动时，注册表会继续长源。
 * 这里最多等 7 秒再算总数；等不到就带 settling=true 返回，页面自己再来一次。
 */
async function settleModules(ctx, maxMs = 7000) {
  const pending = ctx.modules?.activating;
  if (!pending) return false;
  let timedOut = false;
  let timer = null;
  await Promise.race([
    pending,
    new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, maxMs);
      timer.unref?.();
    })
  ]);
  clearTimeout(timer);
  return timedOut || Boolean(ctx.modules?.activating);
}

/**
 * 壳子接入快照：HTTP 路由和兼容接口都从这里取同一份地址/条数。
 */
export async function buildShells(ctx, req) {
  const settling = await settleModules(ctx);
    const base = baseUrlOf(req, ctx.config || {});
    const token = ctx.config?.token || '';
    const at = (path) => withToken(`${base}${path}`, token);
    const liveCount = liveChannelCount(ctx);
    let mods = '';
    for (const mod of ctx.modules?.modules?.values?.() || []) mods += `${mod.id}:${mod.enabled === false ? 0 : 1}:${mod.status || ''};`;
    const cacheKey = [
      ctxId(ctx), registryId(ctx.registry), base, token, ctx.registry?.revision || 0, await healthStamp(ctx), mods,
      ctx.channels?.isOpen?.('adult') ? 1 : 0, liveCount,
      JSON.stringify(ctx.config?.quality || {})
    ].join('|');
    if (!settling) {
      const hit = SHELLS_CACHE.get(cacheKey);
      if (hit) return { ...hit, generatedAt: new Date().toISOString() };
    }

    // 与真实出口同一套参数：默认纯净 + 可信。页面看到的条数就是壳子拿到的条数。
    const pureOpts = await exportOptions(ctx, new URLSearchParams(), { baseUrl: base });
    const t4 = buildExportPayload(ctx, 't4', pureOpts);
    const tvbox = buildExportPayload(ctx, 'tvbox', pureOpts);
    const legado = buildExportPayload(ctx, 'legado', { ...pureOpts, board: 'legado' });

    // 总数、可信数、失败数全部复用源池快照：页面和接入页不允许再各数一遍。
    const { stats } = await buildPool(ctx);
    const adultOpen = Boolean(ctx.channels?.isOpen('adult'));
    let adultT4Count = 0;
    if (adultOpen) {
      const adultOpts = await exportOptions(ctx, new URLSearchParams(), { baseUrl: base, forcedChannel: 'adult' });
      adultT4Count = buildExportPayload(ctx, 't4', adultOpts).count;
    }

    const liveUrl = liveCount > 0 ? at('/tv/all.m3u') : '';
    const items = [
      {
        id: 't4', tag: 'T4', title: 'T4 主配置', badge: '推荐', primary: true,
        use: 'DSPlayer 直接填这一条；小说/漫画/影视都在这份配置里',
        url: at('/t4.json'), count: t4.count,
        status: t4.count > 0 ? 'ready' : 'empty'
      },
      {
        id: 't4-adult', tag: 'T4+', title: 'T4 圣人配置',
        use: adultOpen ? '圣人出口已开；纯净壳不要填' : '需先启用圣人模块，当前闸门关闭',
        url: at('/t4-adult.json'), count: adultT4Count,
        status: adultOpen ? (adultT4Count > 0 ? 'ready' : 'empty') : 'locked'
      },
      {
        id: 'tvbox', tag: 'TVBOX', title: 'TVBox 兼容配置', badge: '兼容',
        use: '只有老 TVBox 壳子才需要；DSPlayer 用上面的 T4 即可',
        url: at('/json/all.json'), count: tvbox.count,
        status: tvbox.count > 0 ? 'ready' : 'empty'
      },
      {
        id: 'live', tag: 'LIVE', title: '直播频道表',
        use: liveCount > 0 ? `DIYP · Kodi · PotPlayer（${liveCount} 个频道）` : '未启用直播源',
        url: liveUrl, status: liveCount > 0 ? 'ready' : 'empty',
        alt: liveCount > 0 ? { label: 'all.txt', url: at('/tv/all.txt') } : null
      },
      {
        id: 'legado', tag: 'LEGADO', title: 'Legado 原始书源',
        use: '带回阅读 App 的原始书源 JSON，不是日常壳子入口',
        url: at('/export/legado.json'), count: legado.count,
        status: legado.count > 0 ? 'ready' : 'empty'
      }
    ];

    const out = {
      base,
      host: (() => { try { return new URL(base).host; } catch { return ''; } })(),
      port: (() => { try { const u = new URL(base); return u.port || (u.protocol === 'https:' ? '443' : '80'); } catch { return ''; } })(),
      tokenIncluded: Boolean(token),
      settling,
      generatedAt: new Date().toISOString(),
      counts: {
        total: stats.total,
        registry: stats.registry,
        liveSources: stats.live,
        catHosts: stats.cat,
        pure: stats.registryPure,
        adult: stats.registryAdult,
        enabled: stats.registryEnabled,
        trusted: stats.trusted,
        untrusted: stats.registryPureUntrusted,
        t4: t4.count,
        tvbox: tvbox.count,
        legado: legado.count,
        adultT4: adultT4Count,
        adultOpen,
        healthAt: stats.health.at || null,
        failed: stats.registryPureBad,
        untested: stats.registryPureUntested
      },
      items
    };
    if (!settling) {
      if (SHELLS_CACHE.size >= 12) SHELLS_CACHE.delete(SHELLS_CACHE.keys().next().value);
      SHELLS_CACHE.set(cacheKey, out);
    }
    return out;
}

export function registerShells(router, ctx) {
  router.get('/api/v1/shells', async (req) => buildShells(ctx, req));

  // 兼容旧管理台/外部脚本：保留旧 items 结构；地址与条数仍来自真实导出，
  // 但不再由旧公告函数另算一遍。新代码用 /api/v1/shells。
  router.get('/api/v1/export', async (req, url) => {
    const base = baseUrlOf(req, ctx.config || {});
    const q = url.searchParams;
    const defs = [
      { name: 'T4 主配置（推荐）', path: '/export/t4.json', kind: 't4' },
      { name: 'TVBox / DSPlayer 配置', path: '/export/tvbox.json', kind: 'tvbox' },
      { name: 'T4·只含可用（保留未测）', path: '/export/t4.json?only=ok', kind: 't4', query: { only: 'ok' } },
      { name: 'T4·Legado 板块', path: '/export/t4.json?board=legado', kind: 't4', query: { board: 'legado' } },
      { name: 'T4·影视站板块', path: '/export/t4.json?board=tvbox', kind: 't4', query: { board: 'tvbox' } },
      { name: 'Legado 原始书源', path: '/export/legado.json', kind: 'legado', query: { board: 'legado' } },
      { name: '全部·含已停用（仍为纯净出口）', path: '/export/t4.json?all=1', kind: 't4', query: { all: '1' } }
    ];
    const items = [];
    for (const def of defs) {
      const params = new URLSearchParams(q);
      for (const [k, v] of Object.entries(def.query || {})) params.set(k, v);
      const opts = await exportOptions(ctx, params, { baseUrl: base });
      const { count } = buildExportPayload(ctx, def.kind, opts);
      items.push({ name: def.name, url: withToken(`${base}${def.path}`, ctx.config?.token), count });
    }
    return { base, channel: String(q.get('channel') || 'pure').toLowerCase(), deprecated: true, items };
  });
}
