/**
 * 访问配置档管理接口。只接受主令牌：配置档令牌在 app 层就被挡在 /api/v1 之外。
 */
import { readJsonBody } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';

function storeOf(ctx) {
  if (!ctx.profiles) throw new AppError(ErrorCode.INTERNAL, '访问配置档未初始化', 503);
  return ctx.profiles;
}

export function registerProfiles(router, ctx) {
  router.get('/api/v1/profiles', () => {
    const store = storeOf(ctx);
    return { total: store.list().length, items: store.list() };
  });

  router.post('/api/v1/profiles', async (req) => {
    const body = await readJsonBody(req);
    const { profile, token } = await storeOf(ctx).create({
      name: body.name,
      scope: body.scope
    });
    return {
      profile,
      token,
      hint: '令牌只显示这一次，请立刻复制；丢失后只能轮换。'
    };
  });

  router.post('/api/v1/profiles/:id', async (req, url, params) => {
    const body = await readJsonBody(req);
    const store = storeOf(ctx);
    const id = String(params.id || '');
    const action = String(body.action || 'update');
    if (action === 'rotate') {
      const { profile, token } = await store.rotate(id);
      return {
        profile,
        token,
        hint: '旧令牌已立即失效，新令牌只显示这一次。'
      };
    }
    if (action === 'update') {
      return { profile: await store.update(id, body) };
    }
    throw new AppError(ErrorCode.BAD_REQUEST, `不支持的配置档操作：${action}`, 400);
  });

  router.delete('/api/v1/profiles/:id', async (req, url, params) => storeOf(ctx).remove(String(params.id || '')));
}
