/**
 * 源四因子评分：可用率、延迟、稳定性、新鲜度。
 *
 * 这是 sidecar 读模型，不参与默认出口闸门，也不触发探活：
 *   - 有足够出口访问样本时，用真实成功率/延迟/连续失败；
 *   - 没有访问样本时，退回最近一次体检；两者都没有就是冷启动；
 *   - 冷启动给中性分并显式标记，不能把「没测过」当成「坏」。
 *
 * 默认排序/导出仍走原路径，只有调用方显式取分时才使用本模块。
 */
export const SCORE_WEIGHTS = {
  availability: 0.4,
  latency: 0.25,
  stability: 0.2,
  freshness: 0.15
};

const DAY = 86_400_000;
const COLD_SCORE = 50;

function clamp(x) {
  return Math.max(0, Math.min(1, x));
}

function latencyFactor(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 0.5;
  // 50ms 满分，5s 归零，中间按对数衰减：线性会把 800ms 和 1.2s 拉得太开。
  const lo = Math.log10(50);
  const hi = Math.log10(5000);
  return clamp(1 - (Math.log10(Math.max(50, value)) - lo) / (hi - lo));
}

function normalizeAccess(access) {
  if (access instanceof Map) return access;
  const rows = Array.isArray(access) ? access : access?.sources || [];
  return new Map(rows.filter((x) => x && x.id).map((x) => [x.id, x]));
}

export function scoreSource({ entry = {}, row = null, access = null, now = Date.now() } = {}) {
  const samples = Number(access?.total) || 0;
  const hasAccess = samples >= 3;
  const availability = hasAccess
    ? clamp(1 - (Number(access.failed) || 0) / samples)
    : row?.ok === false
      ? 0.25
      : row
        ? 0.75
        : 0.5;
  const latencyMs = hasAccess && Number(access.avgMs) > 0 ? Number(access.avgMs) : Number(row?.ms) || 0;
  const latency = latencyFactor(latencyMs);
  const stability = hasAccess
    ? clamp(1 - (Number(access.maxFailStreak) || 0) / 5)
    : row?.ok === false
      ? 0.2
      : row
        ? clamp(1 - (Array.isArray(row.fail) ? row.fail.length : 0) / 4)
        : 0.5;
  const at = hasAccess ? Number(access.lastAt) || 0 : Number(row?.at) || 0;
  const freshness = at > 0 ? Math.exp(-Math.max(0, now - at) / (7 * DAY)) : 0.3;
  const coldStart = !hasAccess && !row;
  const evidence = samples >= 3
    ? (row ? 'mixed' : 'access')
    : samples > 0
      ? (row ? 'mixed' : 'access-sparse')
      : row ? 'health' : 'cold';
  if (coldStart) {
    return {
      id: entry.id || '',
      name: entry.name || '',
      mediaType: entry.mediaType || '',
      enabled: entry.enabled !== false,
      score: COLD_SCORE,
      coldStart: true,
      evidence: 'cold',
      factors: { availability: 50, latency: 50, stability: 50, freshness: 30 },
      samples: 0,
      latencyMs: 0,
      lastAt: 0
    };
  }
  const score = Math.round(100 * (
    availability * SCORE_WEIGHTS.availability +
    latency * SCORE_WEIGHTS.latency +
    stability * SCORE_WEIGHTS.stability +
    freshness * SCORE_WEIGHTS.freshness
  ));
  return {
    id: entry.id || '',
    name: entry.name || '',
    mediaType: entry.mediaType || '',
    enabled: entry.enabled !== false,
    score,
    coldStart: false,
    evidence,
    factors: {
      availability: Math.round(availability * 100),
      latency: Math.round(latency * 100),
      stability: Math.round(stability * 100),
      freshness: Math.round(freshness * 100)
    },
    samples,
    latencyMs: Math.round(latencyMs),
    lastAt: at
  };
}

export function scoreSources(entries = [], rows = {}, access = [], { now = Date.now(), limit = 0 } = {}) {
  const accessMap = normalizeAccess(access);
  const list = entries
    .map((entry) => scoreSource({ entry, row: rows?.[entry.id] || null, access: accessMap.get(entry.id) || null, now }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'zh'));
  const coldStart = list.filter((x) => x.coldStart).length;
  const picked = Number(limit) > 0 ? list.slice(0, Math.min(500, Number(limit))) : list;
  return {
    total: list.length,
    coldStart,
    scored: list.length - coldStart,
    average: list.length ? Math.round(list.reduce((n, x) => n + x.score, 0) / list.length) : 0,
    items: picked
  };
}
