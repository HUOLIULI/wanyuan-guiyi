/**
 * 定时任务抖动：固定周期加 ±pct 的随机偏移，避免多实例同时打上游。
 * 单独放 core，巡检与源仓库同步共用一份，不各写一套。
 */
export function jitterDelay(baseMs, pct = 0.1, rand = Math.random) {
  const basis = Math.max(0, Number(baseMs) || 0);
  const ratio = Math.max(0, Math.min(0.5, Number(pct) || 0));
  if (!basis || !ratio) return Math.round(basis);
  const roll = Math.max(0, Math.min(1, Number(rand()) || 0));
  return Math.round(basis * (1 - ratio + 2 * ratio * roll));
}
