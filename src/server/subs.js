/**
 * 订阅管理 API：一个地址记下来，定时再拉。
 *
 *   GET    /api/v1/subs                列表 + 状态
 *   POST   /api/v1/subs                { url, name, board } 新增（同地址 = 立刻刷新）
 *   POST   /api/v1/subs/:id            { action:'refresh' } 或 { enabled }
 *   DELETE /api/v1/subs/:id            删除
 *   POST   /api/v1/subs/refresh        全部刷一遍
 */
import { readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';

export function registerSubs(router, ctx) {
  const need = () => {
    if (!ctx.subs) throw new AppError(ErrorCode.UNSUPPORTED, '订阅未启用', 400);
    return ctx.subs;
  };

  router.get('/api/v1/subs', async () => {
    const m = need();
    return { status: m.status(), subs: m.list() };
  });

  router.post('/api/v1/subs', async (req) => {
    const body = await readJsonBody(req);
    const m = need();
    try {
      // enabled 不能被丢掉：新建时就标成停用的订阅（常见于先登记、稍后再开）
      // 若被静默改成启用，定时刷新会立刻开跑并推高失败告警。
      return await m.add({
        url: body.url,
        name: body.name,
        board: body.board,
        enabled: body.enabled !== false
      });
    } catch (e) {
      throw new AppError(ErrorCode.BAD_REQUEST, e.message, 400);
    }
  });

  router.post('/api/v1/subs/refresh', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return need().refreshAll({ onlyEnabled: body.onlyEnabled !== false });
  });

  router.post('/api/v1/subs/:id', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need();
    if (body.action === 'refresh') return m.refreshOne(params.id);
    if ('enabled' in body) return m.setEnabled(params.id, body.enabled !== false);
    throw new AppError(ErrorCode.BAD_REQUEST, '没说要干什么（action=refresh 或 enabled）', 400);
  });

  router.delete('/api/v1/subs/:id', async (req, url, params) => {
    const ok = await need().remove(params.id);
    if (!ok) throw new AppError(ErrorCode.NOT_FOUND, '订阅不存在', 404);
    return { removed: true };
  });
}
