/**
 * 自动化接口：一套调度器 + 四个作业，界面只负责开关和「跑一次」。
 *
 * 路由放在这里而不是塞进 v1.js：v1 已经够长，自动化以后还会加作业，
 * 单独一层改起来不用在九百行里找位置。
 */
import { AppError } from '../core/errors.js';
import { readJsonBody } from './http.js';

export function registerAutomation(router, ctx) {
  const need = () => {
    if (!ctx.automation) throw new AppError('AUTOMATION_OFF', '自动化未启用（config.automation.enabled=false）', 503);
    return ctx.automation;
  };

  router.get('/api/v1/automation', async () => {
    const auto = need();
    // 隔离清单必须可见：恢复按钮不能只弹一句“全部恢复？”，
    // 用户至少要知道会动哪几条、为什么被停。
    const quarantined = (ctx.registry?.list?.() || [])
      .filter((e) => e && e.quarantined)
      .map((e) => ({
        id: e.id,
        name: e.name || e.id,
        enabled: e.enabled !== false,
        at: Number(e.quarantined.at) || 0,
        reason: e.quarantined.reason || '连续体检未通过'
      }));
    return { summary: auto.summary(), jobs: auto.list(), quarantined };
  });

  router.patch('/api/v1/automation', async (req) => {
    const body = await readJsonBody(req);
    return need().setEnabled(body.enabled !== false);
  });

  router.patch('/api/v1/automation/:id', async (req, url, params) => {
    const body = await readJsonBody(req);
    return need().updateJob(params.id, { enabled: body.enabled, everyHours: body.everyHours });
  });

  router.post('/api/v1/automation/:id/run', async (req, url, params) => need().run(params.id));

  // 被自动停用的源一键放回：自动化必须留一个「我不信你」的出口
  router.post('/api/v1/automation/restore', async () => need().restoreQuarantined());
}
