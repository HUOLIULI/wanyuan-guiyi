/**
 * 分类体检 API。
 *
 *   GET  /api/v1/classes      看扫过哪些源、各自多少个空分类、上次何时扫的
 *   POST /api/v1/classes/scan 触发扫描：{ids:[...]} 只扫这些；不给 ids 就扫全部启用的影视/漫画源
 *
 * 与体检（/health）分开：体检问「源还能不能用」，这里问「源里哪些分类是空壳」。
 * 扫描本身会给上游发几十个请求，所以固定后台执行，前端轮询。
 */
import { readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';

export function registerClassScan(router, ctx) {
  const need = () => {
    if (!ctx.classScan) throw new AppError(ErrorCode.UNSUPPORTED, '分类体检未启用', 400);
    return ctx.classScan;
  };

  router.get('/api/v1/classes', async () => need().status());

  router.post('/api/v1/classes/scan', async (req) => {
    const p = need();
    const raw = await readJsonBody(req).catch(() => ({}));
    // 前端 api() 内部会 stringify，个别客户端会再包一层，这里照旧容错一次
    const body = typeof raw === 'string' ? safeParse(raw) : raw || {};
    if (p.scanning) return { started: false, ...p.status() };
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : null;
    const opts = {
      ids,
      limit: Number(body.limit) || undefined,
      concurrency: Number(body.concurrency) || undefined
    };
    // 一个源 12 个分类、三十几个源就是几分钟，挂在 HTTP 上等会被手机锁屏掐断
    p.scanMany(opts)
      .then((r) => p.logger?.info?.('分类体检（后台）结束', { ok: r.ok, failed: r.failed }))
      .catch((err) => p.logger?.warn?.('分类体检失败', { err: err?.message || String(err) }));
    return { started: true, ...p.status() };
  });
}

function safeParse(text) {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}
