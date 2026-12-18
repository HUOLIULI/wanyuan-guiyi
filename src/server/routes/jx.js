/**
 * JX 解析接口（兼容 drpy-node 的 /parse/:jx）。
 *
 *   GET /parse/<规则名>?url=<播放页>
 *   GET /parse/<token>/<规则名>?url=<播放页>
 *
 * 返回语义与 drpy-node 对齐：
 *   - 规则返回 redirect://X   → 302 到 X
 *   - 规则返回字符串 / 对象    → JSON {code,url,msg,cost}
 *   - 规则不存在 404，规则执行异常 500
 *
 * 另外提供一组管理接口，方便不开编辑器也能加 JSON 规则：
 *   GET    /api/v1/jx
 *   POST   /api/v1/jx          {name,type,url,jsonPath,header,ext}
 *   DELETE /api/v1/jx/:name
 *   POST   /api/v1/jx/reload
 *   POST   /api/v1/jx/test     {name,url}
 */
import { readJsonBody, sendJson } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';

export function registerJx(router, ctx) {
  router.get('/api/v1/jx', () => ({
    enabled: Boolean(ctx.jx?.config?.enabled),
    autoParse: Boolean(ctx.jx?.config?.autoParse),
    rules: ctx.jx?.list() || [],
    errors: ctx.jx?.errors || []
  }));

  router.post('/api/v1/jx/reload', async () => {
    if (!ctx.jx) throw new AppError(ErrorCode.UNSUPPORTED, 'JX 解析未启用', 503);
    await ctx.jx.load();
    return { rules: ctx.jx.list(), errors: ctx.jx.errors };
  });

  router.post('/api/v1/jx', async (req) => {
    if (!ctx.jx) throw new AppError(ErrorCode.UNSUPPORTED, 'JX 解析未启用', 503);
    const body = await readJsonBody(req);
    const rule = await ctx.jx.saveJsonRule(body);
    return { name: rule.name, type: rule.meta.type, url: rule.meta.url };
  });

  router.post('/api/v1/jx/test', async (req) => {
    if (!ctx.jx) throw new AppError(ErrorCode.UNSUPPORTED, 'JX 解析未启用', 503);
    const body = await readJsonBody(req);
    const name = String(body.name || '').trim();
    const url = String(body.url || '').trim();
    if (!name || !url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 name 或 url', 400);
    return ctx.jx.parse(name, url, body);
  });

  router.delete('/api/v1/jx/:name', async (req, url, params) => {
    if (!ctx.jx) throw new AppError(ErrorCode.UNSUPPORTED, 'JX 解析未启用', 503);
    const removed = await ctx.jx.removeJsonRule(params.name);
    return { removed };
  });
}

/** 直接挂在 server 上：/parse 的响应不是统一 API 的 {code:0,data} 包装。 */
export async function handleJxParse(ctx, req, res, name, query = {}) {
  // `/parse` 是给壳子直接吃的端点，错误也按 drpy-node 的 `{error}` 形状回，
  // 不能落进 /api/v1 的 `{code,msg,data}` 包装，否则壳子只看到「解析失败」。
  const fail = (status, message) => {
    sendJson(res, status, { error: message });
    return true;
  };
  if (!ctx.jx) return fail(503, 'JX 解析未启用');
  const target = String(query.url || query.target || '').trim();
  if (!target) return fail(400, '缺少 url 参数（/parse/<规则>?url=<播放页>）');
  try {
    const started = Date.now();
    const result = await ctx.jx.parse(name, target, query);
    if (result?.redirect) {
      res.writeHead(302, { Location: String(result.redirect) });
      res.end();
      return true;
    }
    const url = String(result?.url || '');
    const ok = Boolean(url && url !== target);
    const body = {
      ...result,
      code: Number(result?.code) || (ok ? 200 : 404),
      url,
      msg: result?.msg || `${name}解析${ok ? '成功' : '失败'}`,
      cost: Number(result?.cost) || Date.now() - started
    };
    sendJson(res, 200, body);
    return true;
  } catch (err) {
    if (err instanceof AppError) return fail(err.status || 500, err.message);
    return fail(500, err?.message || '解析失败');
  }
}
