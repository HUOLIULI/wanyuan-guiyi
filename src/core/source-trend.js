/**
 * 按源长期趋势、失败率预测、时段性失败检测（V32 清单 #6，交付编号 V34）。
 *
 * 设计约束：
 * - 纯函数 + 可注入数据：不读文件、不发请求、不触发任何探活；访问行由
 *   server/access-log.js 的只读方法提供，体检计数（metrics-history 的全局快照）
 *   通过 healthRows 注入。
 * - 失败口径与 server/access-log.js 的 sourceStats 对齐：HTTP 状态 >=400，
 *   或 status===0（连接失败/超时等没有 HTTP 状态的网络错误）。
 *   注意 access-log.history() 的全局口径只算 >=400；本模块面向「源是否在变坏」，
 *   把网络错误一并计入，两处差异是有意的。
 * - 所有率字段（failRate/currentFailRate/forecastFailRate/globalFailRate 等）
 *   单位都是百分数 0-100；回归斜率 slope 单位是「百分点/自然日」。
 * - 日期桶使用服务器本地时区的自然日（YYYY-MM-DD），与 access-log 的 dayKey 一致。
 *   core 不允许 import server（scripts/check-arch.mjs），所以这里保留等价的日期键实现；
 *   这只是日期格式化，不是 JSONL 解析（解析仍只在 access-log.#readRows）。
 * - 趋势只反映访问日志里真实发生的请求；没有样本的自然日保留为 0 量点（active=false），
 *   不能把「没流量」误判成「失败率 0% 的好源」。
 */

const DAY_MS = 86_400_000;

export const TREND_DEFAULTS = Object.freeze({
  /** 默认统计最近 14 个自然日（含今天，今天为不完整日）。 */
  days: 14,
  /** 接口允许的最大天数；更早的访问日志可能已被 8MB 滚动/metrics 2000 行裁剪。 */
  maxDays: 90,
  /** 线性外推的未来天数（需求默认 3 天）。 */
  forecastDays: 3,
  /** 当前失败率阈值（比值）：低于它才算「当前还可用」。 */
  currentFailRateThreshold: 0.5,
  /** 预测失败率阈值（比值）：高于它视为「预测将坏」。 */
  forecastFailRateThreshold: 0.5,
  /** 做预测至少需要的请求总数（样本量）。 */
  minRequests: 20,
  /** 做预测至少需要的有流量自然日数（活跃天数）。 */
  minActiveDays: 3,
  /** 时段检测：单个小时至少要有多少请求才参与倍数比较。 */
  minHourSamples: 10,
  /** 时段检测：小时失败率达到全局均值的多少倍才算热点（需求默认 2 倍）。 */
  hourMultiplier: 2,
  /** 全局最多返回多少个连续时段区间，避免前端一次渲染过多。 */
  maxHourRanges: 6,
  /** 按源时段热点最多返回多少个源。 */
  maxHourSources: 10,
  /** 聚合告警 data.samples 最多带多少个源名（告警正文也只展示这些）。 */
  maxAlertSamples: 5
});

function finiteNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function positiveInt(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

function nonNegativeNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function ratio01(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

/** 保留一位小数（百分数）；输入已经是百分数。 */
function round1(value) {
  return Math.round((Number(value) || 0) * 10) / 10;
}

/** 固定一位小数的百分数文案，避免 46 与 46.0 忽隐忽现。 */
function pctText(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(1) : '—';
}

/** 保留两位小数（斜率/倍数）。 */
function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

export function dayKeyOf(ts) {
  const d = new Date(Number(ts));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayStartOf(ts) {
  const d = new Date(Number(ts));
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 与 access-log.sourceStats 相同的失败判定：>=400 或网络错误 status===0。 */
export function isFailedRow(row) {
  const status = Number(row?.status);
  return status >= 400 || status === 0;
}

/**
 * 把外部配置（通常是 config.trend）和显式入参合并成内部选项。
 * 非法值一律回退默认，不抛异常；接口层的 days 合法性单独做 400 校验。
 */
export function resolveTrendOptions(input = {}) {
  const cfg = input.config && typeof input.config === 'object' ? input.config : {};
  const days = Math.min(366, Math.max(1, Math.floor(
    finiteNumber(input.days ?? cfg.days, TREND_DEFAULTS.days)
  )));
  return {
    days,
    maxDays: TREND_DEFAULTS.maxDays,
    now: finiteNumber(input.now, Date.now()),
    forecastDays: Math.min(14, positiveInt(
      input.forecastDays ?? cfg.forecastDays, TREND_DEFAULTS.forecastDays
    )),
    currentFailRateThreshold: ratio01(
      input.currentFailRateThreshold ?? cfg.currentFailRateThreshold,
      TREND_DEFAULTS.currentFailRateThreshold
    ),
    forecastFailRateThreshold: ratio01(
      input.forecastFailRateThreshold ?? cfg.forecastFailRateThreshold,
      TREND_DEFAULTS.forecastFailRateThreshold
    ),
    minRequests: positiveInt(
      input.minRequests ?? cfg.minRequests, TREND_DEFAULTS.minRequests
    ),
    minActiveDays: positiveInt(
      input.minActiveDays ?? cfg.minActiveDays, TREND_DEFAULTS.minActiveDays
    ),
    minHourSamples: positiveInt(
      input.minHourSamples ?? cfg.minHourSamples, TREND_DEFAULTS.minHourSamples
    ),
    hourMultiplier: nonNegativeNumber(
      input.hourMultiplier ?? cfg.hourMultiplier, TREND_DEFAULTS.hourMultiplier
    ),
    maxHourRanges: positiveInt(cfg.maxHourRanges, TREND_DEFAULTS.maxHourRanges),
    maxHourSources: positiveInt(cfg.maxHourSources, TREND_DEFAULTS.maxHourSources),
    maxAlertSamples: positiveInt(cfg.maxAlertSamples, TREND_DEFAULTS.maxAlertSamples)
  };
}

/** 构造最近 days 个自然日的日历（含今天），返回每天的键、零点时间戳与窗口边界。 */
function buildCalendar(days, now) {
  const todayStart = dayStartOf(now);
  const from = todayStart - (days - 1) * DAY_MS;
  const keys = [];
  const starts = [];
  for (let i = 0; i < days; i += 1) {
    const ts = from + i * DAY_MS;
    starts.push(ts);
    keys.push(dayKeyOf(ts));
  }
  return { days, from, to: now, keys, starts };
}

function inWindow(row, cal, sourceId = '') {
  const at = Number(row?.at);
  if (!Number.isFinite(at) || at < cal.from || at > cal.to) return false;
  if (sourceId && String(row.source || '') !== sourceId) return false;
  return true;
}

/**
 * 把 metrics-history 的全局体检快照折叠到自然日。
 * metrics-history 只存全局 health（{checked,ok,bad}），且它是「最近一次体检」的
 * 瞬时 gauge 而不是累计值，因此同一天有多条时取时间最晚的一条，绝不求和。
 * 行结构兼容两种：{at,health:{...}}（真实落盘）与 {at,checked,ok,bad}（直接注入）。
 */
function foldHealthByDay(healthRows, cal) {
  const latest = new Map();
  for (const item of Array.isArray(healthRows) ? healthRows : []) {
    const at = Date.parse(item?.at);
    if (!Number.isFinite(at) || at < cal.from || at > cal.to) continue;
    const h = item.health && typeof item.health === 'object' ? item.health : item;
    const checked = Number(h.checked);
    const ok = Number(h.ok);
    const bad = Number(h.bad);
    if (![checked, ok, bad].every(Number.isFinite)) continue;
    const key = dayKeyOf(at);
    const prev = latest.get(key);
    if (!prev || at > prev.at) {
      latest.set(key, {
        date: key,
        at,
        healthAt: new Date(at).toISOString(),
        checked,
        ok,
        bad
      });
    }
  }
  return latest;
}

function emptyPoint(date) {
  return {
    date,
    total: 0,
    failed: 0,
    failRate: 0, // 百分数；无样本时为 0，但要用 active=false 与「真的零失败」区分
    avgMs: 0,
    active: false,
    // 体检计数（全局 gauge，按日取最后一条）；没有体检快照时为 null。
    healthChecked: null,
    healthOk: null,
    healthBad: null,
    healthAt: null
  };
}

/**
 * 按天聚合一组已过滤/待过滤的访问行。
 * @param {Array} rows 原始访问行（含 at/status/ms/source）
 * @param {object} cal buildCalendar 的结果
 * @param {object} opts {sourceId, healthRows, foldHealth}
 */
function aggregateRows(rows, cal, opts = {}) {
  const { sourceId = '', healthRows = null, foldHealth = true } = opts;
  const points = cal.keys.map(emptyPoint);
  const indexByDate = new Map(cal.keys.map((key, i) => [key, i]));
  const healthByDate = foldHealth ? foldHealthByDay(healthRows, cal) : new Map();

  let total = 0;
  let failed = 0;
  let msTotal = 0;
  let firstAt = 0;
  let lastAt = 0;

  for (const row of rows) {
    if (!inWindow(row, cal, sourceId)) continue;
    const key = dayKeyOf(row.at);
    const idx = indexByDate.get(key);
    if (idx === undefined) continue;
    const p = points[idx];
    const ms = Math.max(0, Number(row.ms) || 0);
    p.total += 1;
    p.msSum = (p.msSum || 0) + ms;
    msTotal += ms;
    total += 1;
    if (isFailedRow(row)) {
      p.failed += 1;
      failed += 1;
    }
    if (!firstAt || row.at < firstAt) firstAt = row.at;
    if (row.at > lastAt) lastAt = row.at;
  }

  for (const p of points) {
    if (p.total > 0) {
      p.active = true;
      p.failRate = round1((p.failed / p.total) * 100);
      p.avgMs = round1((p.msSum || 0) / p.total);
    }
    delete p.msSum;
    const h = healthByDate.get(p.date);
    if (h) {
      p.healthChecked = h.checked;
      p.healthOk = h.ok;
      p.healthBad = h.bad;
      p.healthAt = h.healthAt;
    }
  }

  const activeDays = points.filter((p) => p.active).length;
  const totals = {
    total,
    failed,
    failRate: total ? round1((failed / total) * 100) : 0,
    avgMs: total ? round1(msTotal / total) : 0,
    activeDays,
    firstAt: firstAt || 0,
    lastAt: lastAt || 0
  };

  // 窗口内最后一个有体检快照的自然日（全局口径）。
  let healthLatest = null;
  for (const p of points) {
    if (p.healthAt && (!healthLatest || p.healthAt > healthLatest.at)) {
      healthLatest = {
        at: p.healthAt,
        checked: p.healthChecked,
        ok: p.healthOk,
        bad: p.healthBad
      };
    }
  }

  return { points, totals, healthLatest };
}

/**
 * 对外的逐日曲线入口：返回最近 days 天的点、合计与体检折叠。
 * 单独传入 source 时只统计该源；不传则是全局曲线。
 */
export function trendOf(rows, options = {}) {
  const opts = resolveTrendOptions(options);
  const cal = buildCalendar(opts.days, opts.now);
  const agg = aggregateRows(rows || [], cal, {
    sourceId: options.source || options.sourceId || '',
    healthRows: options.healthRows || null,
    foldHealth: true
  });
  return {
    days: opts.days,
    from: new Date(cal.from).toISOString(),
    to: new Date(cal.to).toISOString(),
    points: agg.points,
    totals: agg.totals,
    health: agg.healthLatest
  };
}

/**
 * 加权线性回归：x 为自然日下标（0..days-1），y 为当日失败率（0..1），
 * 权重 w 为当日请求数（请求越多的日子越可信）。
 * 样本不足时不做预测，slope/预测值/R² 全部为 null，避免用两三根点编趋势。
 *
 * 预测位置：从最近一个有请求的自然日之后再推 forecastDays 天（当天已有流量时
 * 该位置就是窗口末日）；同时给出这 forecastDays 个预测点的均值。
 */
export function forecastFromPoints(points, options = {}) {
  const opts = resolveTrendOptions(options);
  const active = (points || []).filter((p) => p.active);
  const samples = active.reduce((sum, p) => sum + p.total, 0);
  const activeDays = active.length;
  const lastPoint = active.at(-1) || null;
  const currentFailRate = lastPoint ? lastPoint.failRate : 0;
  const currentDate = lastPoint ? lastPoint.date : null;

  const base = {
    samples,
    activeDays,
    currentFailRate: round1(currentFailRate),
    currentDate,
    enoughSamples: false,
    slope: null,
    intercept: null,
    forecastFailRate: null,
    forecastAvg3: null,
    rSquared: null,
    atRisk: false,
    status: 'insufficient',
    reason: ''
  };

  if (activeDays < opts.minActiveDays || samples < opts.minRequests) {
    base.reason =
      `样本不足：仅 ${activeDays} 个活跃日、${samples} 次请求` +
      `（至少需要 ${opts.minActiveDays} 个活跃日且 ${opts.minRequests} 次请求），` +
      '不做失败率预测。';
    return base;
  }

  // 加权最小二乘。x 必须是自然日下标（而不是活跃日序号），这样中间没流量的日子
  // 也会拉开时间距离；因此直接在完整日历 points 上遍历，而不是用过滤后的数组序号。
  let sumW = 0;
  let sumWX = 0;
  let sumWY = 0;
  let sumWXX = 0;
  let sumWXY = 0;
  for (let x = 0; x < points.length; x += 1) {
    const p = points[x];
    if (!p.active) continue;
    const y = p.failRate / 100;
    const w = p.total;
    sumW += w;
    sumWX += w * x;
    sumWY += w * y;
    sumWXX += w * x * x;
    sumWXY += w * x * y;
  }
  const denom = sumW * sumWXX - sumWX * sumWX;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-9) {
    base.reason = '活跃日的时间分布无法拟合斜率（日期下标方差为 0），不做预测。';
    return base;
  }
  const slope = (sumW * sumWXY - sumWX * sumWY) / denom;
  const intercept = (sumWY - slope * sumWX) / sumW;

  // 加权 R²（决定系数），仅作为拟合质量参考；可能因噪声为负，保留原值不强行截断。
  const meanY = sumWY / sumW;
  let ssRes = 0;
  let ssTot = 0;
  let lastIndex = 0;
  for (let x = 0; x < points.length; x += 1) {
    const p = points[x];
    if (!p.active) continue;
    lastIndex = x;
    const y = p.failRate / 100;
    const yHat = intercept + slope * x;
    ssRes += p.total * (y - yHat) ** 2;
    ssTot += p.total * (y - meanY) ** 2;
  }
  const rSquared = ssTot > 1e-12 ? 1 - ssRes / ssTot : (Math.abs(slope) < 1e-9 ? 1 : 0);
  const horizonX = lastIndex + opts.forecastDays;
  const rawEnd = intercept + slope * horizonX;
  const forecastEnd = Math.min(1, Math.max(0, rawEnd));
  const avgXs = [];
  for (let k = 1; k <= opts.forecastDays; k += 1) avgXs.push(lastIndex + k);
  const rawAvg = avgXs.reduce((s, x) => s + intercept + slope * x, 0) / avgXs.length;
  const forecastAvg = Math.min(1, Math.max(0, rawAvg));

  const curPct = opts.currentFailRateThreshold * 100;
  const fcPct = opts.forecastFailRateThreshold * 100;
  const rising = slope > 0;
  const atRisk =
    rising &&
    currentFailRate < curPct &&
    forecastEnd * 100 > fcPct;

  let status;
  if (atRisk) {
    status = 'atRisk';
  } else if (currentFailRate >= curPct) {
    status = 'failing';
  } else if (rising) {
    status = 'worsening';
  } else {
    status = 'stable';
  }

  const slopePct = round2(slope * 100);
  const forecastPct = round1(forecastEnd * 100);
  let reason;
  if (status === 'atRisk') {
    reason =
      `最近有流量的 ${currentDate} 失败率为 ${pctText(currentFailRate)}%，` +
      `近 ${activeDays} 个活跃日加权斜率约 ${slopePct.toFixed(1)} 个百分点/天；` +
      `按此线性外推，未来 ${opts.forecastDays} 天约 ${pctText(forecastPct)}%，` +
      `超过 ${pctText(fcPct)}% 预测线（样本 ${samples} 次请求）。`;
  } else if (status === 'failing') {
    reason =
      `最近失败率 ${pctText(currentFailRate)}% 已不低于 ${pctText(curPct)}%，` +
      `不属于「当前尚可用、预测将坏」；未来 ${opts.forecastDays} 天预测约 ${pctText(forecastPct)}%，` +
      `斜率 ${slopePct.toFixed(1)} 个百分点/天。`;
  } else if (status === 'worsening') {
    reason =
      `失败率仍在上升（斜率约 ${slopePct.toFixed(1)} 个百分点/天），` +
      `但未来 ${opts.forecastDays} 天预测约 ${pctText(forecastPct)}%，尚未越过 ${pctText(fcPct)}% 线。`;
  } else {
    reason =
      `最近失败率 ${pctText(currentFailRate)}%，未来 ${opts.forecastDays} 天预测约 ` +
      `${pctText(forecastPct)}%，未越过 ${pctText(fcPct)}% 风险线（样本 ${samples} 次请求）。`;
  }

  return {
    ...base,
    enoughSamples: true,
    slope: slopePct,
    intercept: round2(intercept * 100),
    forecastFailRate: forecastPct,
    forecastAvg3: round1(forecastAvg * 100),
    rSquared: round2(rSquared),
    atRisk,
    status,
    reason
  };
}

/**
 * 按源生成摘要：窗口合计 + 当前/预测失败率。
 * 每个摘要都带可读 reason；样本不足时预测字段为 null 且 atRisk=false。
 */
export function buildSourceSummaries(rows, options = {}) {
  const opts = resolveTrendOptions(options);
  const cal = buildCalendar(opts.days, opts.now);
  const names = options.names;
  const nameOf = (id) => {
    if (!id) return id;
    if (names instanceof Map) return names.get(id) || id;
    if (names && typeof names === 'object') return names[id] || id;
    return id;
  };

  const groups = new Map();
  for (const row of rows || []) {
    if (!inWindow(row, cal, '')) continue;
    const id = String(row.source || '');
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }

  const summaries = [];
  for (const [id, sourceRows] of groups) {
    const agg = aggregateRows(sourceRows, cal, { foldHealth: false });
    const forecast = forecastFromPoints(agg.points, opts);
    summaries.push({
      id,
      name: nameOf(id),
      // 窗口累计口径。
      total: agg.totals.total,
      failed: agg.totals.failed,
      failRate: agg.totals.failRate,
      avgMs: agg.totals.avgMs,
      activeDays: agg.totals.activeDays,
      firstAt: agg.totals.firstAt,
      lastAt: agg.totals.lastAt,
      // 预测口径。
      samples: forecast.samples,
      currentFailRate: forecast.currentFailRate,
      currentDate: forecast.currentDate,
      slope: forecast.slope,
      forecastFailRate: forecast.forecastFailRate,
      forecastAvg3: forecast.forecastAvg3,
      rSquared: forecast.rSquared,
      enoughSamples: forecast.enoughSamples,
      atRisk: forecast.atRisk,
      status: forecast.status,
      reason: forecast.reason,
      // 最强时段在 buildTrendReport 里按源填充（避免重复计算）。
      peakHour: null
    });
  }

  summaries.sort((a, b) => {
    if (a.atRisk !== b.atRisk) return a.atRisk ? -1 : 1;
    const fa = a.forecastFailRate ?? -1;
    const fb = b.forecastFailRate ?? -1;
    if (fb !== fa) return fb - fa;
    if (b.samples !== a.samples) return b.samples - a.samples;
    return a.id.localeCompare(b.id);
  });
  return summaries;
}

function periodLabel(startHour, endHour) {
  // 不做跨午夜合并（如 23-1），避免把两个不连续的高峰错误连成一段。
  if (startHour >= 18 || endHour >= 18) return '晚间/赛事高峰';
  if (startHour <= 5 || endHour <= 5) return '凌晨时段';
  if (startHour >= 6 && endHour <= 11) return '上午时段';
  if (startHour >= 12 && endHour <= 17) return '午后时段';
  return '白天时段';
}

function buildRange(startHour, endHour, bucket, global) {
  const total = bucket.total;
  const failed = bucket.failed;
  const failRate = total ? (failed / total) * 100 : 0;
  const avgMs = total ? bucket.msTotal / total : 0;
  const globalRate = global.total ? (global.failed / global.total) * 100 : 0;
  // 全局有失败时，时段有失败就一定能算出正倍数；全局失败为 0 时不存在“倍数”，
  // 这种情况在调用处已作为无热点处理，ratio 仅作防御性 null。
  const ratio = global.failed > 0 && failRate > 0
    ? failRate / globalRate
    : null;
  const label = startHour === endHour ? `${startHour} 点` : `${startHour}-${endHour} 点`;
  const period = periodLabel(startHour, endHour);

  let text;
  if (ratio === null) {
    text = `${label}失败率约 ${pctText(failRate)}%（样本 ${total}、失败 ${failed}）。`;
  } else {
    text =
      `${label}失败率 ${pctText(failRate)}%，是全局均值 ${pctText(globalRate)}% 的 ` +
      `${ratio.toFixed(1)}x（样本 ${total}、失败 ${failed}）。`;
  }

  let hint;
  if (period === '晚间/赛事高峰') {
    hint =
      '该时段落在晚间追剧/赛事高峰，可能与请求集中、上游限流或赛事直播负载有关；' +
      '访问日志只能证明时间相关，不能证明因果，建议结合同期体检、播放深检与上游状态排查。';
  } else {
    hint =
      '该时段失败明显高于整体均值，可能与定时任务、上游维护或流量高峰有关；' +
      '时间相关不等于因果，建议结合同期体检、播放深检与上游状态排查。';
  }

  return {
    startHour,
    endHour,
    label,
    period,
    total,
    failed,
    failRate: round1(failRate),
    avgMs: round1(avgMs),
    globalFailRate: round1(globalRate),
    ratio: ratio === null ? null : round2(ratio),
    ratioText: ratio === null ? '不可计算' : `${ratio.toFixed(1)}x`,
    text,
    hint
  };
}

/**
 * 时段性失败检测：把 0-23 点按请求量/失败量分桶，找出样本量达标的高失败小时，
 * 再把连续小时合并成区间（如 20-23 点），输出可读结论与归因边界。
 *
 * @param {Array} rows 访问行；调用方也可预先按源/时间过滤。
 * @param {object} options {from,to,sourceId,minHourSamples,hourMultiplier,maxHourRanges}
 */
export function detectHourly(rows, options = {}) {
  const opts = resolveTrendOptions(options);
  const from = Number.isFinite(Number(options.from)) ? Number(options.from) : 0;
  const to = Number.isFinite(Number(options.to)) ? Number(options.to) : 0;
  const sourceId = options.sourceId || '';

  const hours = Array.from({ length: 24 }, (_, hour) => ({
    hour, total: 0, failed: 0, msTotal: 0
  }));
  let globalTotal = 0;
  let globalFailed = 0;

  for (const row of rows || []) {
    const at = Number(row?.at);
    if (!Number.isFinite(at)) continue;
    if (from && at < from) continue;
    if (to && at > to) continue;
    if (sourceId && String(row.source || '') !== sourceId) continue;
    const d = new Date(at);
    const h = d.getHours();
    const bucket = hours[h];
    const ms = Math.max(0, Number(row.ms) || 0);
    bucket.total += 1;
    bucket.msTotal += ms;
    globalTotal += 1;
    if (isFailedRow(row)) {
      bucket.failed += 1;
      globalFailed += 1;
    }
  }

  const baseline = {
    total: globalTotal,
    failed: globalFailed,
    failRate: globalTotal ? round1((globalFailed / globalTotal) * 100) : 0
  };

  if (globalTotal === 0 || globalFailed === 0) {
    return {
      baseline,
      minHourSamples: opts.minHourSamples,
      multiplier: opts.hourMultiplier,
      ranges: [],
      top: null,
      note: globalTotal === 0
        ? '窗口内没有访问样本，无法检测时段热点。'
        : '窗口内没有失败请求，不存在显著失败时段。'
    };
  }

  const globalRate = globalFailed / globalTotal;
  const qualifying = [];
  for (const b of hours) {
    if (b.total < opts.minHourSamples) continue;
    const rate = b.failed / b.total;
    // 严格按需求：失败率 >= 全局均值 × 倍数（用未四舍五入的比值比较）。
    if (rate >= globalRate * opts.hourMultiplier) qualifying.push(b);
  }

  // 合并连续小时；中间任一小时不达标就断开（不做跨午夜合并）。
  const ranges = [];
  let run = null;
  for (const b of qualifying) {
    if (!run || b.hour !== run.endHour + 1) {
      if (run) ranges.push(run);
      run = { startHour: b.hour, endHour: b.hour, total: 0, failed: 0, msTotal: 0 };
    }
    run.endHour = b.hour;
    run.total += b.total;
    run.failed += b.failed;
    run.msTotal += b.msTotal;
  }
  if (run) ranges.push(run);

  const merged = ranges
    .map((r) => buildRange(r.startHour, r.endHour, r, {
      total: globalTotal, failed: globalFailed
    }))
    .sort((a, b) => {
      const ra = a.ratio ?? -1;
      const rb = b.ratio ?? -1;
      if (rb !== ra) return rb - ra;
      return b.total - a.total;
    })
    .slice(0, opts.maxHourRanges);

  return {
    baseline,
    minHourSamples: opts.minHourSamples,
    multiplier: opts.hourMultiplier,
    ranges: merged,
    top: merged[0] || null,
    note: merged.length
      ? null
      : `没有同时满足「单小时样本≥${opts.minHourSamples}」且「失败率≥全局 ${opts.hourMultiplier} 倍」的时段。`
  };
}

/**
 * 按源计算最强时段，只保留存在显著热点的源。
 * 每个源的基线是它自己在窗口内的失败率（不是全局均值）；全局热点在 hourly.ranges。
 */
export function detectHourlyBySource(rows, options = {}) {
  const opts = resolveTrendOptions(options);
  const from = Number.isFinite(Number(options.from)) ? Number(options.from) : 0;
  const to = Number.isFinite(Number(options.to)) ? Number(options.to) : 0;
  const names = options.names;
  const nameOf = (id) => {
    if (names instanceof Map) return names.get(id) || id;
    if (names && typeof names === 'object') return names[id] || id;
    return id;
  };

  const groups = new Map();
  for (const row of rows || []) {
    const at = Number(row?.at);
    if (!Number.isFinite(at)) continue;
    if (from && at < from) continue;
    if (to && at > to) continue;
    const id = String(row.source || '');
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }

  const result = [];
  for (const [id, sourceRows] of groups) {
    const h = detectHourly(sourceRows, {
      ...opts,
      // 已在上面按窗口过滤，避免重复传 from/to 造成二次过滤（结果相同，这里显式置 0）。
      from: 0,
      to: 0,
      maxHourRanges: 3
    });
    if (!h.top) continue;
    result.push({
      id,
      name: nameOf(id),
      baseline: h.baseline,
      top: h.top,
      ranges: h.ranges
    });
  }

  result.sort((a, b) => {
    const ra = a.top.ratio ?? -1;
    const rb = b.top.ratio ?? -1;
    if (rb !== ra) return rb - ra;
    return b.top.total - a.top.total;
  });
  return result.slice(0, opts.maxHourSources);
}

/**
 * 生成趋势接口的完整只读报告。
 *
 * @param {Array} rows 访问日志原始行（建议来自 AccessLog.readRows）
 * @param {object} options
 *   - days/now/sourceId/config：窗口与阈值；config 对应 ctx.config.trend
 *   - healthRows：metrics-history.read() 的 rows（全局体检快照）
 *   - names：Map 或普通对象，source id -> 源名
 */
export function buildTrendReport(rows, options = {}) {
  const opts = resolveTrendOptions(options);
  const cal = buildCalendar(opts.days, opts.now);
  const sourceId = options.sourceId || '';

  const globalAgg = aggregateRows(rows || [], cal, {
    healthRows: options.healthRows || null,
    foldHealth: true
  });

  const summaries = buildSourceSummaries(rows || [], {
    ...opts,
    names: options.names
  });

  // 按源最强时段（同时回填到摘要的 peakHour，前端 Top 列表可直接用）。
  const hourlySources = detectHourlyBySource(rows || [], {
    ...opts,
    from: cal.from,
    to: cal.to,
    names: options.names
  });
  const peakById = new Map(hourlySources.map((x) => [x.id, x.top]));
  for (const s of summaries) {
    s.peakHour = peakById.get(s.id) || null;
  }

  const globalHourly = detectHourly(rows || [], {
    ...opts,
    from: cal.from,
    to: cal.to
  });

  const atRisk = summaries.filter((s) => s.atRisk);

  let sourceDetail = null;
  if (sourceId) {
    const detailAgg = aggregateRows(rows || [], cal, {
      sourceId,
      foldHealth: false
    });
    const forecast = forecastFromPoints(detailAgg.points, opts);
    const ownHourly = detectHourly(rows || [], {
      ...opts,
      from: cal.from,
      to: cal.to,
      sourceId
    });
    const name = (options.names instanceof Map
      ? options.names.get(sourceId)
      : options.names?.[sourceId]) || sourceId;
    sourceDetail = {
      id: sourceId,
      name,
      found: detailAgg.totals.total > 0,
      days: opts.days,
      from: new Date(cal.from).toISOString(),
      to: new Date(cal.to).toISOString(),
      points: detailAgg.points,
      totals: detailAgg.totals,
      forecast: {
        enoughSamples: forecast.enoughSamples,
        status: forecast.status,
        reason: forecast.reason,
        currentFailRate: forecast.currentFailRate,
        currentDate: forecast.currentDate,
        slope: forecast.slope,
        forecastFailRate: forecast.forecastFailRate,
        forecastAvg3: forecast.forecastAvg3,
        rSquared: forecast.rSquared,
        samples: forecast.samples,
        activeDays: forecast.activeDays,
        atRisk: forecast.atRisk
      },
      hourly: {
        baseline: ownHourly.baseline,
        ranges: ownHourly.ranges,
        top: ownHourly.top,
        note: ownHourly.note
      }
    };
  }

  return {
    generatedAt: new Date(opts.now).toISOString(),
    days: opts.days,
    from: new Date(cal.from).toISOString(),
    to: new Date(cal.to).toISOString(),
    thresholds: {
      forecastDays: opts.forecastDays,
      // 对外统一用百分数，避免前端再乘 100；内部比较仍用 0-1 比值。
      currentFailRate: round1(opts.currentFailRateThreshold * 100),
      forecastFailRate: round1(opts.forecastFailRateThreshold * 100),
      minRequests: opts.minRequests,
      minActiveDays: opts.minActiveDays,
      minHourSamples: opts.minHourSamples,
      hourMultiplier: opts.hourMultiplier,
      maxDays: opts.maxDays,
      maxAlertSamples: opts.maxAlertSamples
    },
    global: {
      points: globalAgg.points,
      totals: globalAgg.totals,
      // 最近一次体检全局快照；metrics-history 没有按源维度，故按源详情不伪造体检数。
      health: globalAgg.healthLatest
    },
    sources: summaries,
    atRisk,
    hourly: {
      baseline: globalHourly.baseline,
      minHourSamples: globalHourly.minHourSamples,
      multiplier: globalHourly.multiplier,
      ranges: globalHourly.ranges,
      top: globalHourly.top,
      note: globalHourly.note,
      // 按源最强时段：只含有热点的源，按倍数排序，上限 maxHourSources。
      bySource: hourlySources
    },
    source: sourceDetail,
    // 告警发送结果由路由在调用 alerts.notify 后回填；未发送时给出稳定原因。
    alert: null
  };
}
