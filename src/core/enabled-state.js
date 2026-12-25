/**
 * 源/模块/自动化的统一启停状态：{ enabled, reason, by, at }。
 *
 * 以前只存一个布尔值 `enabled`，「为什么关」分散在 disabledBy、quarantined、
 * disabledByPatrol 三处，谁都能写、谁都能忘，于是出现「源已经开了、巡检名单
 * 还挂着」「手动启用后隔离标记还在」这类状态分叉。这里只做两件事：
 *
 *   1. normalizeEnabledState：读侧兼容。老数据没有 reason 就按旧的旁路字段推断，
 *      不要求用户先迁移；
 *   2. applyEnabledState：写侧唯一入口。该条记录下次写入时才补字段，绝不批量重写。
 *
 * reason 是「当前为什么停用」，不是「上一次点了哪个按钮」：
 *   manual     人工停用
 *   patrol     巡检连续失败自动停用
 *   quarantine 自动隔离（连续两次体检搜索/正文为空）
 *   probe      入库后探活确认不可达，自动停用（只用于 AI 生成源）
 *   prune      清理任务停用
 *   legacy     老数据，只有 enabled=false 没有旁路字段
 * 启用后 reason 为空字符串。动作由 by 记录（admin/pool/bulk/patrol/revive/
 * automation/prune/module），这样「恢复」的七种语义不会挤进同一个 reason。
 */

export const ENABLED_REASONS = Object.freeze({
  MANUAL: 'manual',
  PATROL: 'patrol',
  QUARANTINE: 'quarantine',
  PROBE: 'probe',
  PRUNE: 'prune',
  MERGED: 'merged',
  LEGACY: 'legacy'
});

const REASONS = new Set(Object.values(ENABLED_REASONS));

function reasonOf(entry) {
  if (REASONS.has(entry.reason)) return entry.reason;
  if (entry.disabledBy === 'patrol') return ENABLED_REASONS.PATROL;
  if (entry.disabledBy === 'prune') return ENABLED_REASONS.PRUNE;
  if (entry.quarantined || entry.disabledBy === 'quarantine') return ENABLED_REASONS.QUARANTINE;
  return ENABLED_REASONS.LEGACY;
}

/**
 * 只读归一：不写回、不删字段。老数据 `enabled` 缺省按 true（历史契约如此）。
 * at/by 缺失时给 0/''，调用方不要拿它当「一定迁移过」的证据。
 */
export function normalizeEnabledState(entry = {}) {
  const enabled = entry.enabled !== false;
  return {
    enabled,
    reason: enabled ? '' : reasonOf(entry),
    by: String(entry.by || ''),
    at: Number(entry.at) || 0
  };
}

/**
 * 写入一条记录的启停状态。只改这条记录，不碰别的源、不触发批量迁移。
 *
 * meta.reason 只在停用时生效；启用时一律清空 reason。
 * meta.clearQuarantine=true 时顺手摘掉旧的 quarantined 标记（手动启用/隔离放行）。
 * 老字段 disabledBy/disabledAt 在启用时清掉，避免读侧再推断出「还是巡检关的」。
 */
export function applyEnabledState(entry, enabled, meta = {}) {
  if (!entry || typeof entry !== 'object') return entry;
  const on = enabled !== false;
  const at = Number(meta.at) || Date.now();
  entry.enabled = on;
  entry.by = String(meta.by || '');
  entry.at = at;
  if (!on) {
    entry.reason = REASONS.has(meta.reason) ? meta.reason : ENABLED_REASONS.MANUAL;
    delete entry.disabledAt;
    // 旧读侧仍认 disabledBy：只在明确是对应原因时镜像一份，过渡期后由读取方改读 reason。
    if (entry.reason === ENABLED_REASONS.PATROL || entry.reason === ENABLED_REASONS.PRUNE) {
      entry.disabledBy = entry.reason;
    } else {
      delete entry.disabledBy;
    }
    return entry;
  }
  entry.reason = '';
  delete entry.disabledBy;
  delete entry.disabledAt;
  if (meta.clearQuarantine) delete entry.quarantined;
  return entry;
}

/** 读侧判断「是否巡检停用」，新老字段都认；这是唯一口径，别处不要重写。 */
export function isPatrolDisabled(entry = {}) {
  if (entry.enabled !== false) return false;
  return entry.reason === ENABLED_REASONS.PATROL || entry.disabledBy === 'patrol';
}
