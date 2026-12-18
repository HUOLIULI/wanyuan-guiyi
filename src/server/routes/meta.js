/** 服务元信息接口：健康、缓存、T4 配置、能力矩阵、引擎清单。 */
import { parseQuery, baseUrlOf } from '../http.js';
import { ENGINE } from '../../core/registry.js';
import { handleT4, buildT4Config } from '../t4.js';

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
}
