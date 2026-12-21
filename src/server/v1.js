/** 统一 API v1：只做「挂载」，具体路由按领域拆在 routes/ 下。 */
import { registerSourceRoutes } from './routes/sources.js';
import { registerQueryRoutes } from './routes/query.js';
import { registerMetaRoutes } from './routes/meta.js';
import { registerUpdateRoutes } from './routes/update.js';
import { registerDouyinLoginRoutes } from './routes/douyin-login.js';

export function registerV1(router, ctx) {
  registerSourceRoutes(router, ctx);
  registerQueryRoutes(router, ctx);
  registerMetaRoutes(router, ctx);
  registerUpdateRoutes(router, ctx);
  registerDouyinLoginRoutes(router, ctx);
}
