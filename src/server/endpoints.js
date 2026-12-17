/**
 * 外部接口 / 兼容性 API。
 *
 *   GET  /api/v1/endpoints            接口表（摘要）
 *   GET  /api/v1/endpoints/:id        单个接口（含站点清单）
 *   GET  /api/v1/endpoints/:id/tvbox  导出 TVBox / 影视仓配置（dex spider 交给壳子）
 *   POST /api/v1/endpoints/check      检测一个或全部
 *   GET  /api/v1/compat               当前源格式的兼容性审计
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCode } from '../core/errors.js';
import { readJsonBody } from './http.js';
import { ENGINE } from '../core/registry.js';
import { createAdapter } from '../adapters/index.js';
import { tvboxConfigOf } from '../endpoints/parse.js';

function need(ctx) {
  if (!ctx.endpoints) throw new AppError(ErrorCode.UNSUPPORTED, '外部接口模块未启用', 400);
  return ctx.endpoints;
}

export function registerEndpoints(router, ctx) {
  // 兼容审计要真的把 36 个脚本在 vm 里初始化一遍，首次约 6 秒；
  // 页面每次打开都重算会把接口表拖慢，缓存 60 秒。
  let compatCache = { at: 0, data: null };

  router.get('/api/v1/endpoints', async () => {
    const m = need(ctx);
    return { items: m.list(), stats: m.stats() };
  });

  router.get('/api/v1/endpoints/:id', async (req, url, params) => {
    const m = need(ctx);
    const item = m.get(params.id);
    if (!item) throw new AppError(ErrorCode.NOT_FOUND, `接口不存在：${params.id}`, 404);
    return item;
  });

  // 配置里的 spider 是 Android dex 时，Node 不能播，但 TVBox/影视仓能播。
  // 给一份标准 TVBox 配置，用户不用自己拼 88 个站点。
  router.get('/api/v1/endpoints/:id/tvbox', async (req, url, params) => {
    const m = need(ctx);
    const item = m.get(params.id);
    if (!item) throw new AppError(ErrorCode.NOT_FOUND, `接口不存在：${params.id}`, 404);
    const config = tvboxConfigOf(item);
    if (!config) {
      throw new AppError(ErrorCode.UNSUPPORTED, '这个接口没有可导出的 spider / 站点，不能生成 TVBox 配置', 400);
    }
    return {
      id: item.id,
      name: item.name,
      spiderKind: item.spiderKind || '',
      siteCount: config.sites.length,
      liveCount: config.lives?.length || 0,
      config
    };
  });

  router.post('/api/v1/endpoints/check', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need(ctx);
    const items = await m.check({ id: body.id ? String(body.id) : '', timeout: body.timeout });
    return { items, stats: m.stats() };
  });

  router.get('/api/v1/compat', async () => {
    if (compatCache.data && Date.now() - compatCache.at < 60_000) return compatCache.data;
    const m = need(ctx);
    const all = ctx.registry.list();
    const byEngine = {};
    for (const e of all) byEngine[e.engine] = (byEngine[e.engine] || 0) + 1;

    // 历史坑：TVBox 的 type=3 且 api 是 csp_Xxx 时，旧导入器把 csp_Xxx 当 JS 源码
    // 注册成了 drpy2。它们一条也跑不了，必须在审计里单独列出来。
    const fakeCsp = all.filter((e) => e.engine === ENGINE.DRPY2 && /^csp_[A-Za-z0-9_]+$/.test(String(e.raw || '').trim()));
    let archivedCsp = 0;
    try {
      const legacy = JSON.parse(await fs.readFile(path.join(ctx.configDir, 'legacy-csp.json'), 'utf8'));
      archivedCsp = Array.isArray(legacy.entries) ? legacy.entries.length : 0;
    } catch {
      /* 没归档过 */
    }

    const catHosts = (ctx.catvod?.status?.() || []).map((h) => {
      const url = String(h.url || '');
      const md5 = /\.md5(\?|$)/i.test(url);
      const config = /\/(tv|config)(\?|$)|\/(aowu|[^/]+)\.json(\?|$)/i.test(url);
      return {
        id: h.id,
        name: h.name,
        url,
        format: md5 ? 'catvod-js-md5' : config ? 'catvod-config' : 'unknown',
        compatible: md5,
        reason: md5 ? 'index.js.md5，CatVod JS 宿主可执行' : config ? '配置 / 接口地址，不是 index.js.md5' : '未识别的猫源入口',
        running: h.running,
        sites: h.sites || 0
      };
    });

    const endpoints = m.list().map((e) => ({
      id: e.id,
      name: e.name,
      role: e.role,
      url: e.url,
      format: e.format || '',
      compatible: !!e.compatible,
      runtime: e.runtime || 'unknown',
      spiderKind: e.spiderKind || '',
      siteCount: e.siteCount || 0,
      liveCount: e.liveCount || 0,
      status: e.status || 'untested',
      error: e.error || ''
    }));

    // 脚本源真初始化一遍（不联网）：语法错、加密包、解包后没有任何钩子，
    // 在源池里都长得像「有源」，只有跑到这一步才现形。
    const scripted = all.filter((e) => e.engine === ENGINE.DRPY2 || e.engine === ENGINE.DRPY3);
    const brokenScripts = [];
    const emptyScripts = [];
    const spiderScripts = [];
    const packedScripts = [];
    for (const e of scripted) {
      try {
        const adapter = createAdapter(e, {});
        await adapter.init();
        if (adapter.packing === 'gzip-base64') packedScripts.push({ id: e.id, name: e.name, engine: e.engine });
        const caps = adapter.capabilities ? adapter.capabilities() : {};
        if (!caps.home && !caps.category && !caps.search && !caps.detail) {
          if (adapter.spiderHooks) spiderScripts.push({ id: e.id, name: e.name, engine: e.engine });
          else emptyScripts.push({ id: e.id, name: e.name, engine: e.engine });
        }
      } catch (err) {
        brokenScripts.push({ id: e.id, name: e.name, engine: e.engine, error: String(err?.message || err).slice(0, 160) });
      }
    }
    const badTvBox = all.filter((e) => {
      if (e.engine !== ENGINE.TVBOX_JSON && e.engine !== ENGINE.TVBOX_XML) return false;
      const api = e.url || e.raw?.api || e.raw?.site?.api || '';
      return !/^https?:\/\//i.test(String(api));
    });
    const known = new Set(Object.values(ENGINE));
    const unknownEngine = all.filter((e) => !known.has(e.engine));

    const issues = [];
    if (fakeCsp.length) {
      issues.push({
        kind: 'csp-fake',
        level: 'bad',
        count: fakeCsp.length,
        title: 'csp 假源还在可执行清单里',
        detail: '这些条目的 raw 是 csp_Xxx，不是 JS；T4/体检会当 drpy 执行，必然失败。',
        items: fakeCsp.slice(0, 30).map((e) => ({ id: e.id, name: e.name }))
      });
    } else if (archivedCsp) {
      issues.push({
        kind: 'csp-fake',
        level: 'fixed',
        count: archivedCsp,
        title: '已摘除 csp 假源',
        detail: '旧导入器把 CatVod csp 站点当 drpy2 注册；现已归档到 config/legacy-csp.json，不再进入可执行源池。',
        items: []
      });
    }
    const dex = endpoints.filter((e) => e.spiderKind === 'dex' || e.runtime === 'android-dex');
    if (dex.length) {
      issues.push({
        kind: 'dex-config',
        level: 'warn',
        count: dex.length,
        title: '嗷呜配置需要 Android dex 运行时',
        detail: '配置里的 spider 是 classes.dex，Node 猫源宿主不能执行；站点表已聚合展示，可在影视页「导出」成 TVBox 配置，交给带 Android 运行时的壳子播放。',
        items: dex.map((e) => ({ id: e.id, name: e.name, siteCount: e.siteCount }))
      });
    }
    const home = endpoints.filter((e) => e.format === 'homepage');
    if (home.length) {
      issues.push({
        kind: 'homepage',
        level: 'info',
        count: home.length,
        title: '发布页不是播放接口',
        detail: '防失联地址只用于找入口，不产生站点，也不参与 T4。',
        items: home.map((e) => ({ id: e.id, name: e.name }))
      });
    }
    if (brokenScripts.length) {
      issues.push({
        kind: 'script-broken',
        level: 'bad',
        count: brokenScripts.length,
        title: '脚本源初始化失败',
        detail: '这些 drpy 源在沙箱里起不来（加密包、语法错误或解包失败），T4 里会直接报错。',
        items: brokenScripts
      });
    }
    if (packedScripts.length) {
      issues.push({
        kind: 'script-packed',
        level: 'fixed',
        count: packedScripts.length,
        title: '已解包 base64(gzip) 脚本',
        detail: '这些源原本是压缩包，直接进沙箱会语法报错；现在先解包再执行，已回到可用清单。',
        items: packedScripts
      });
    }
    if (spiderScripts.length) {
      issues.push({
        kind: 'script-spider',
        level: 'warn',
        count: spiderScripts.length,
        title: 'TVBox JS spider 需要初始化参数',
        detail: '这些源用 __jsEvalReturn 暴露钩子，不是 drpy 的 home/category；要接 cfg.ext 才能跑，当前未注册为 T4 源。',
        items: spiderScripts
      });
    }
    if (emptyScripts.length) {
      issues.push({
        kind: 'script-empty',
        level: 'warn',
        count: emptyScripts.length,
        title: '脚本源没有任何可用钩子',
        detail: '能初始化，但 home/category/search/detail 全为空，壳子里只会得到一个空分类。',
        items: emptyScripts
      });
    }
    if (badTvBox.length) {
      issues.push({
        kind: 'tvbox-api',
        level: 'bad',
        count: badTvBox.length,
        title: 'TVBox 源缺少合法 api',
        detail: '这些条目没有 http(s) 接口地址，可能是把配置地址误注册成了单条源。',
        items: badTvBox.slice(0, 30).map((e) => ({ id: e.id, name: e.name, url: e.url || e.raw?.api || '' }))
      });
    }
    if (unknownEngine.length) {
      issues.push({
        kind: 'unknown-engine',
        level: 'bad',
        count: unknownEngine.length,
        title: '未知引擎',
        detail: '注册表里有适配器工厂不认识的 engine，T4 无法分发。',
        items: unknownEngine.slice(0, 30).map((e) => ({ id: e.id, name: e.name, engine: e.engine }))
      });
    }
    const nonJsCat = catHosts.filter((h) => h.format !== 'catvod-js-md5');
    if (nonJsCat.length) {
      issues.push({
        kind: 'cat-nonjs',
        level: 'warn',
        count: nonJsCat.length,
        title: '猫源实例不是 index.js.md5',
        detail: '这些入口更像配置地址；猫源宿主只吃 JS bundle，启动会失败。',
        items: nonJsCat.map((h) => ({ id: h.id, name: h.name, url: h.url }))
      });
    }

    const result = {
      at: Date.now(),
      summary: {
        sources: all.length,
        byEngine,
        catHosts: catHosts.length,
        catJsHosts: catHosts.filter((h) => h.compatible).length,
        endpoints: endpoints.length,
        endpointCompatible: endpoints.filter((e) => e.compatible).length,
        fakeCsp: fakeCsp.length,
        archivedCsp,
        scripted: scripted.length,
        scriptOk: scripted.length - brokenScripts.length - emptyScripts.length,
        scriptBroken: brokenScripts.length,
        scriptPacked: packedScripts.length,
        scriptSpider: spiderScripts.length,
        scriptEmpty: emptyScripts.length
      },
      engines: byEngine,
      catHosts,
      endpoints,
      issues
    };
    compatCache = { at: Date.now(), data: result };
    return result;
  });
}
