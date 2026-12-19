/** 服务元信息接口：健康、缓存、T4 配置、能力矩阵、引擎清单。 */
import { parseQuery, baseUrlOf } from '../http.js';
import { ENGINE } from '../../core/registry.js';
import { handleT4, buildT4Config } from '../t4.js';
import { loadHealth } from '../health.js';

export function registerMetaRoutes(router, ctx) {
  const { registry, gateway, config } = ctx;

  router.get('/api/v1/ping', () => ({ pong: true, time: new Date().toISOString() }));

  router.get('/api/v1/health', async () => gateway.health());

  router.delete('/api/v1/cache', async (req, url) => {
    const q = parseQuery(url);
    if (q.source) {
      const rt = await gateway.runtime(q.source);
      rt.clearCache();
      return { cleared: q.source };
    }
    for (const rt of gateway.runtimes.values()) rt.clearCache();
    return { cleared: 'all' };
  });

  router.get('/api/v1/config/t4', async (req) =>
    buildT4Config({
      registry,
      baseUrl: baseUrlOf(req, config),
      token: config.token,
      parses: ctx.jx?.t4Parses({ baseUrl: baseUrlOf(req, config), token: config.token }) || []
    })
  );

  router.get('/api/v1/t4/:key', async (req, url, params) => handleT4(ctx, params.key, parseQuery(url)));

  // 给自研前端用的“源能力矩阵”，一眼看出每个源支持哪些动作
  router.get('/api/v1/matrix', async () => {
    // 矩阵页只关心「引擎默认支持哪些动作」，用 ENGINE_CAPS 拼，不去挨个 init
    const list = await gateway.sources();
    return list.map((s) => ({
      id: s.id,
      name: s.name,
      engine: s.engine,
      mediaType: s.mediaType,
      caps: s.capabilities || {},
      available: s.health ? s.health.available !== false : true
    }));
  });

  router.get('/api/v1/engines', async () => Object.values(ENGINE));

  // 给运维/自研前端的一眼总览：不返回任何 Key、Token 或源规则
  router.get('/api/v1/metrics', async () => {
    const list = registry.list();
    const health = await loadHealth(ctx).catch(() => ({ sources: {} }));
    // health.json 会保留已删源的旧行，指标只算当前注册表里的 id
    const ids = new Set(list.map((e) => e.id));
    const rows = Object.entries(health.sources || {}).filter(([id]) => ids.has(id)).map(([, row]) => row);
    const play = { tested: 0, ok: 0, fail: 0 };
    for (const row of rows) {
      if (row?.play === undefined) continue;
      play.tested++;
      if (row.playOk > 0 || row.play === 1) play.ok++;
      else play.fail++;
    }
    const configured = ctx.modules?.list?.() || [];
    return {
      version: ctx.version || '',
      time: new Date().toISOString(),
      uptime: Math.round(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      sources: {
        total: list.length,
        enabled: list.filter((e) => e.enabled !== false).length,
        pure: list.filter((e) => e.channel !== 'adult').length,
        adult: list.filter((e) => e.channel === 'adult').length
      },
      health: {
        checked: rows.length,
        ok: rows.filter((r) => r.ok).length,
        bad: rows.filter((r) => r.ok === false).length
      },
      play,
      repo: ctx.repo?.stats?.() || null,
      sync: ctx.repo?.syncStatus?.() || null,
      modules: configured.map((m) => ({ id: m.id, status: m.status || '', enabled: m.enabled !== false }))
    };
  });
}
