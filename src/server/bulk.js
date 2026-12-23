/**
 * 批量改源：只处理「同一件事套到很多条」的场景（改分类、启停）。
 *
 * 为什么要单独一层：分类字典是唯一口径，批量入口如果各自校验，
 * 迟早有一条路漏过去，又长出自由文本。这里统一校验、统一计数，
 * 单条 PATCH 与批量走同一套规则。
 */
import { AppError, ErrorCode } from '../core/errors.js';
import { categoryOf, CATEGORIES } from '../core/taxonomy.js';
import { normalizeGroupFields } from '../core/registry.js';

const CATEGORY_IDS = CATEGORIES.map((c) => c.id);

/** 把请求体归一成注册表认识的字段；非法值直接 400，不做「尽量猜」。 */
export function normalizeBulkPatch(patch = {}) {
  const fields = {};
  if ('group' in patch) {
    const g = String(patch.group || '').trim();
    if (g && !categoryOf(g)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `分类不在字典里：${g}（可选 ${CATEGORY_IDS.join(' / ')}）`, 400);
    }
    fields.group = g;
    // 只要人动过分类就留痕；AI 分类器据此永不覆盖手改结果。
    fields.groupSource = g ? 'manual' : 'auto';
    // 手改后旧 AI 结论失效，避免源池仍显示“AI 判过”的假象
    fields.aiClass = undefined;
  }
  if ('enabled' in patch) fields.enabled = patch.enabled !== false;
  if (!Object.keys(fields).length) {
    throw new AppError(ErrorCode.BAD_REQUEST, '批量改源需要 group 或 enabled 之一', 400);
  }
  return fields;
}

/**
 * 对一组 id 应用同一份改动。
 * 找不到的 id 不抛错，单独计数返回——批量操作里一条失效不该让另外两百条白改。
 */
export function bulkPatch(registry, { ids = [], patch = {} } = {}) {
  const fields = normalizeBulkPatch(patch);
  if (!Array.isArray(ids) || !ids.length) {
    throw new AppError(ErrorCode.BAD_REQUEST, '需要 ids（要改的源 id 列表）', 400);
  }
  if (ids.length > 2000) {
    throw new AppError(ErrorCode.BAD_REQUEST, '一次最多改 2000 条，分批来', 400);
  }
  const missing = [];
  const changed = [];
  for (const id of ids) {
    const entry = registry.get(id);
    if (!entry) {
      missing.push(id);
      continue;
    }
    // 启停走统一状态模型；分类仍走 patch（两者可以在一次批量里同时出现）
    let next = null;
    if ('enabled' in fields) {
      next = registry.setEnabled(entry.id, fields.enabled, {
        by: 'bulk',
        reason: fields.enabled ? '' : 'manual',
        clearQuarantine: Boolean(fields.enabled)
      });
    }
    const rest = { ...fields };
    delete rest.enabled;
    if (Object.keys(rest).length) next = registry.patch(entry.id, rest);
    // 传空分类 = 让系统按媒体类型重新判断，而不是真的留空变成「未分类」
    if (next && 'group' in fields && !fields.group) normalizeGroupFields(next);
    if (next) changed.push(next.id);
  }
  return {
    updated: changed.length,
    ids: changed,
    missing,
    ok: changed,
    failed: missing.map((id) => ({ id, error: '源不存在' })),
    fields
  };
}
