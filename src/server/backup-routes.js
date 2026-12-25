/**
 * 配置快照 API：列表 / 恢复。
 * 恢复是破坏性动作，只走管理员鉴权路由；调用前管理台必须二次确认。
 */
import { readJsonBody } from './http.js';
import { listBackups, restoreBackup } from './backup.js';

export function registerBackup(router, ctx) {
  router.get('/api/v1/backups', async () => listBackups(ctx.configDir));

  router.post('/api/v1/backups/restore', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const stamp = String(body.stamp || body.id || '').trim();
    return restoreBackup(ctx, stamp, { dryRun: body.dryRun === true });
  });
}
