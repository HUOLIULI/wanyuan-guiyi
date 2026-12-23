/**
 * 巡检 API。命令与被命令分开：GET 看状态，POST 才可能改源。
 *
 * 三个入口刻意分开，不合并成一个大 POST：
 *   /once   跑一轮（可只跑一个板块、可干跑）
 *   /config 改节奏与开关（不立即触发巡检）
 *   /revive 把巡检停用的源恢复（带 id 只恢复一条，不带就全恢复）
 */
import { readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';

export function registerPatrol(router, ctx) {
  const need = () => {
    if (!ctx.patrol) throw new AppError(ErrorCode.UNSUPPORTED, '巡检未启用（config/sources.json 的 patrol.enabled=false）', 400);
    return ctx.patrol;
  };

  router.get('/api/v1/patrol', async () => need().status());

  router.post('/api/v1/patrol/config', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return need().setConf(body);
  });

  /**
   * 跑一轮。dryRun 只算不停用：改了 autoDisable 想先看会影响哪些源时用。
   * 前台等待可能几十秒（各板块串行），所以提示语里给了「慢」的预期。
   */
  router.post('/api/v1/patrol/once', async (req) => {
    const p = need();
    const raw = await readJsonBody(req).catch(() => ({}));
    // 有的客户端会把 JSON 再 stringify 一次，传过来是 '"{\"background\":true}"'。
    // 不认出来就会静默走同步分支、把请求挂上几分钟，前端只看到「点了没反应」
    const body = typeof raw === 'string' ? safeParse(raw) : raw || {};
    const opts = {
      board: String(body.board || ''),
      deep: body.deep === true,
      concurrency: Number(body.concurrency) || undefined,
      keyword: body.keyword ? String(body.keyword) : undefined
    };

    // background：两个板块全跑要几分钟，挂在 HTTP 上等，手机一锁屏连接就断，
    // 用户只看到「请求失败」，其实巡检还在跑。这里触发后立刻返回，前端轮询状态。
    if (body.background === true) {
      if (p.state.running) return { started: false, ...p.status() };
      const saved = { autoDisable: p.conf.autoDisable, autoRemove: p.conf.autoRemove };
      if (body.dryRun === true) {
        p.conf.autoDisable = false;
        // 干跑连删除也要关：删除不可逆，试跑一下不该少源
        p.conf.autoRemove = false;
      }
      p.runOnce(opts)
        .catch((err) => p.logger?.warn?.('巡检失败', { err: err?.message || String(err) }))
        .finally(() => {
          p.conf.autoDisable = saved.autoDisable;
          p.conf.autoRemove = saved.autoRemove;
        });
      return { started: true, ...p.status() };
    }

    const saved = { autoDisable: p.conf.autoDisable, autoRemove: p.conf.autoRemove };
    if (body.dryRun === true) {
      p.conf.autoDisable = false;
      p.conf.autoRemove = false;
    }
    try {
      return await p.runOnce(opts);
    } finally {
      p.conf.autoDisable = saved.autoDisable;
      p.conf.autoRemove = saved.autoRemove;
    }
  });

  /**
   * 恢复。带 id 就只开那一条（列表里点「巡检停用」徽标），不带就全开。
   * 返回数组形状保持和以前一致，前端 `.length` 不用改。
   *
   * 注意：不带 id 是「不看体检的强制全开」，只适合换网络/挂代理之后一次性救回来。
   * 管理台那两处批量入口（巡检条「按体检重新启用」、源页「按体检唤醒」）都走
   * `POST /api/v1/revive`：先真探一遍再开，否则就是「巡检刚关→手动全开→下轮又关」的来回震荡。
   */
  router.post('/api/v1/patrol/revive', async (req) => {
    const p = need();
    const raw = await readJsonBody(req).catch(() => ({}));
    const body = typeof raw === 'string' ? safeParse(raw) : raw || {};
    if (!body.id) return p.reviveAll();
    const one = await p.revive(body.id);
    return one ? [one] : [];
  });

  /**
   * 单个源加/取消「永不停用」。手机上更常用的是在源列表点一下，
   * 而不是去改配置文件里的数组。
   */
  router.post('/api/v1/patrol/keep', async (req) => {
    const p = need();
    const raw = await readJsonBody(req).catch(() => ({}));
    const body = typeof raw === 'string' ? safeParse(raw) : raw || {};
    if (!body.id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 id', 400);
    return { keep: await p.setKeep(body.id, body.on !== false) };
  });
}

function safeParse(text) {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}
