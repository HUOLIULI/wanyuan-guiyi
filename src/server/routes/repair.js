/**
 * V37 修源历史与停用解释路由。
 *
 * 所有新增 HTTP 接口只在本文件注册（v1.js 已预置 registerRepairRoutes）：
 *   GET  /api/v1/repairs                       修源历史聚合（筛选/分页）
 *   GET  /api/v1/sources/:id/why               单源停用解释/证据/时间线/建议
 *   POST /api/v1/sources/:id/repair-catvod     猫源宿主级修复（白名单动作）
 *   POST /api/v1/sources/:id/isolate           人工确认的网络/故障隔离
 *
 * 复用既有启停、回滚、体检、AI 修复队列与审计数据，不另建历史文件。
 */
import { AppError, ErrorCode } from '../../core/errors.js';
import { readJsonBody } from '../http.js';
import {
  buildRepairHistory,
  buildSourceWhy,
  readHealthSnapshot,
  readAutomationFails
} from '../repair-history.js';
import { isCatvodEntry } from '../../ai/catvod-repair.js';

function encodeId(id) {
  return encodeURIComponent(String(id || ''));
}

/**
 * 路由实际签名是 (req, url, params)，但部分单测/轻量调用会把第二个参数传成
 * res 或 {}；这里兼容两种形态，保证 query 解析不依赖调用方传 URL 对象。
 */
function requestUrl(req, secondArg) {
  if (secondArg instanceof URL) return secondArg;
  try {
    const host = req?.headers?.host || '127.0.0.1';
    return new URL(String(req?.url || '/'), `http://${host}`);
  } catch {
    return new URL('http://127.0.0.1/');
  }
}

/** 路由参数缺失时的兜底解析：/api/v1/sources/<id>/why|repair-catvod|isolate。 */
function sourceIdFromRequest(req, action) {
  const pattern = new RegExp(`/sources/([^/]+)/${action}(?:/|\\?|$)`);
  const m = String(req?.url || '').match(pattern);
  return m ? decodeURIComponent(m[1]) : '';
}

/** 兼容审计 list 可能返回数组或 {rows}。 */
async function auditRows(ctx, id) {
  if (!ctx?.audit?.list) return [];
  try {
    const r = await ctx.audit.list({ q: id, limit: 100 });
    return Array.isArray(r) ? r : (Array.isArray(r?.rows) ? r.rows : []);
  } catch {
    return [];
  }
}

export function registerRepairRoutes(router, ctx = {}) {
  const registry = ctx.registry;
  const configDir = ctx.configDir || 'config';

  router.get('/api/v1/repairs', async (req, secondArg) => {
    const url = requestUrl(req, secondArg);
    const p = url.searchParams;
    const limit = Number(p.get('limit') || 200);
    const offset = Number(p.get('offset') || 0);
    const sourceId = p.get('sourceId') || p.get('id') || '';
    const source = p.get('source') || p.get('q') || '';
    const result = p.get('result') || '';
    const engine = p.get('engine') || '';

    return buildRepairHistory({
      registry,
      queue: ctx.ai?.queue || null,
      configDir,
      limit,
      offset,
      sourceId,
      source,
      q: source,
      result,
      engine
    });
  });

  router.get('/api/v1/sources/:id/why', async (req, secondArg, params) => {
    const url = requestUrl(req, secondArg);
    const id = params?.id || sourceIdFromRequest(req, 'why');
    // getRaw 不跟随合并别名：被合并的旧 id 也要能解释“为什么停用/合并到哪”。
    const entry = registry?.getRaw?.(id) || registry?.get?.(id);
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, `源不存在：${id}`, 404);
    }

    const [health, quarantineFails, audit] = await Promise.all([
      readHealthSnapshot({ configDir }),
      readAutomationFails({ configDir }),
      auditRows(ctx, id)
    ]);

    const queueItem = ctx.ai?.queue?.state?.items?.[id] || null;

    return buildSourceWhy({
      entry,
      registry,
      healthRow: health.sources?.[id] || null,
      quarantineFails,
      auditRows: audit,
      queueItem
    });
  });

  router.post('/api/v1/sources/:id/repair-catvod', async (req, secondArg, params) => {
    requestUrl(req, secondArg);
    const id = params?.id || sourceIdFromRequest(req, 'repair-catvod');
    const entry = registry?.get?.(id);
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, `源不存在：${id}`, 404);
    }
    if (!isCatvodEntry(entry)) {
      throw new AppError(
        ErrorCode.BAD_REQUEST,
        '该源不是猫源（catvod）；规则类修复请使用 /api/v1/ai/fix 或修复目录/正文接口。猫源只允许宿主级动作。',
        400
      );
    }
    if (typeof ctx.ai?.repairCatvodOne !== 'function') {
      throw new AppError(ErrorCode.INTERNAL, 'AI 猫源修复服务未就绪（执行器未注入）', 503);
    }

    const body = await readJsonBody(req).catch(() => ({}));
    const result = await ctx.ai.repairCatvodOne({
      id,
      keyword: String(body.keyword || '测试'),
      dryRun: body.dryRun === true,
      forceIsolate: body.isolate === true || body.forceIsolate === true
    });
    return { ok: Boolean(result.ok), ...result };
  });

  router.post('/api/v1/sources/:id/isolate', async (req, secondArg, params) => {
    requestUrl(req, secondArg);
    const id = params?.id || sourceIdFromRequest(req, 'isolate');
    const entry = registry?.get?.(id);
    if (!entry) {
      throw new AppError(ErrorCode.NOT_FOUND, `源不存在：${id}`, 404);
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const reason = String(body.reason || '人工确认网络/持续故障，从停用解释页隔离').slice(0, 500);

    // 人工隔离也走统一启停模型，reason=quarantine、by=admin，
    // 并补一条 quarantined 证据，why 接口可以直接展示。
    await registry.setEnabled(id, false, { by: 'admin', reason: 'quarantine' });
    registry.patch(id, {
      quarantined: {
        at: Date.now(),
        auto: false,
        source: 'manual-isolate',
        reason,
        evidence: body.evidence || ''
      }
    });
    await registry.save?.();

    const fresh = registry.getRaw?.(id) || registry.get?.(id);
    return {
      ok: true,
      id,
      enabled: false,
      reason: fresh?.reason || 'quarantine',
      by: fresh?.by || 'admin',
      at: fresh?.at || new Date().toISOString(),
      quarantined: fresh?.quarantined || null,
      explainPath: `/api/v1/sources/${encodeId(id)}/why`
    };
  });
}
