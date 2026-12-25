/**
 * 按源趋势核心纯函数测试（V34）。
 * 全部使用构造数据，不读文件、不发网络请求；时间固定在本地时区中午/深夜，避免跨日抖动。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dayKeyOf,
  trendOf,
  forecastFromPoints,
  detectHourly,
  buildTrendReport,
  resolveTrendOptions
} from '../src/core/source-trend.js';

const DAY = 86_400_000;
// 2026-12-24 本地 23:59:59：保证构造“今天各小时”的数据时不会落到窗口外的未来时间。
const NOW = new Date(2026, 11, 24, 23, 59, 59).getTime();

function dayStart(dayAgo = 0) {
  const d = new Date(NOW - dayAgo * DAY);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * @param {number} dayAgo 距今天的自然日数（0=今天）
 * @param {object} o hour 0-23；status 默认 200；ms 默认 50；source 默认 s1
 */
function row(dayAgo, o = {}) {
  const d = new Date(dayStart(dayAgo));
  d.setHours(o.hour ?? 12, o.minute ?? 0, 0, 0);
  return {
    at: d.getTime(),
    status: o.status ?? 200,
    ms: o.ms ?? 50,
    source: o.source ?? 's1'
  };
}

/** 造一个自然日内的 N 条请求，前 fail 条为失败。 */
function dayRequests(dayAgo, total, fail, extra = {}) {
  const out = [];
  for (let i = 0; i < total; i += 1) {
    out.push(row(dayAgo, {
      ...extra,
      status: i < fail ? (extra.failStatus ?? 500) : 200
    }));
  }
  return out;
}

test('按天聚合：总量/失败率/加权平均延迟/无流量日 active=false', () => {
  const rows = [
    row(0, { status: 200, ms: 100 }),
    row(0, { status: 500, ms: 300 }),
    row(1, { status: 200, ms: 50 }),
    row(1, { status: 200, ms: 50 }),
    row(1, { status: 200, ms: 50 })
  ];
  const r = trendOf(rows, { days: 7, now: NOW });

  assert.equal(r.days, 7);
  assert.equal(r.points.length, 7);
  assert.equal(r.totals.total, 5);
  assert.equal(r.totals.failed, 1);
  assert.equal(r.totals.failRate, 20);
  assert.equal(r.totals.avgMs, 110); // (100+300+50*3)/5
  assert.equal(r.totals.activeDays, 2);
  assert.equal(r.totals.lastAt, rows[0].at);

  const today = r.points.at(-1);
  assert.equal(today.date, dayKeyOf(NOW));
  assert.equal(today.total, 2);
  assert.equal(today.failed, 1);
  assert.equal(today.failRate, 50);
  assert.equal(today.avgMs, 200);
  assert.equal(today.active, true);

  const yesterday = r.points.at(-2);
  assert.equal(yesterday.total, 3);
  assert.equal(yesterday.failed, 0);
  assert.equal(yesterday.failRate, 0);
  assert.equal(yesterday.active, true);

  const empty = r.points.at(-3);
  assert.equal(empty.total, 0);
  assert.equal(empty.active, false);
  assert.equal(empty.failRate, 0);
  assert.equal(empty.avgMs, 0);
});

test('体检历史按自然日折叠：同日取最后一条快照，窗口外不参与', () => {
  const rows = dayRequests(0, 2, 1);
  const base = dayStart(0);
  const healthRows = [
    { at: new Date(base + 9 * 3600_000).toISOString(), health: { checked: 1, ok: 1, bad: 0 } },
    { at: new Date(base + 15 * 3600_000).toISOString(), health: { checked: 2, ok: 1, bad: 1 } },
    // 20 天前：超出 7 天窗口。
    { at: new Date(dayStart(20)).toISOString(), health: { checked: 9, ok: 9, bad: 0 } }
  ];
  const r = trendOf(rows, { days: 7, now: NOW, healthRows });

  const today = r.points.at(-1);
  assert.equal(today.healthChecked, 2);
  assert.equal(today.healthOk, 1);
  assert.equal(today.healthBad, 1);
  assert.equal(today.healthAt, new Date(base + 15 * 3600_000).toISOString());
  assert.deepEqual(r.health, {
    at: new Date(base + 15 * 3600_000).toISOString(),
    checked: 2,
    ok: 1,
    bad: 1
  });
  // 没有体检快照的日期保持 null，不伪造 0。
  assert.equal(r.points.at(-2).healthChecked, null);
});

test('加权回归：持续恶化的源预测 3 天后越过 50%，给出斜率/预测/样本依据', () => {
  const failures = [10, 20, 30, 38, 46]; // 失败率 10/20/30/38/46%，每天 100 次
  const rows = [];
  failures.forEach((fail, i) => {
    rows.push(...dayRequests(4 - i, 100, fail));
  });

  const report = buildTrendReport(rows, { days: 14, now: NOW });
  const s = report.sources[0];
  assert.equal(s.id, 's1');
  assert.equal(s.samples, 500);
  assert.equal(s.activeDays, 5);
  assert.equal(s.currentFailRate, 46);
  assert.equal(s.slope, 9); // 加权最小二乘斜率约 9 个百分点/天
  assert.equal(s.forecastFailRate, 73.8); // 窗口末日再外推 3 天
  assert.equal(s.forecastAvg3, 64.8); // 未来 3 天均值（约）
  assert.equal(s.enoughSamples, true);
  assert.equal(s.atRisk, true);
  assert.equal(s.status, 'atRisk');
  assert.match(s.reason, /46\.0%/);
  assert.match(s.reason, /9\.0 个百分点\/天/);
  assert.match(s.reason, /73\.8%/);
  assert.match(s.reason, /样本 500/);

  assert.equal(report.atRisk.length, 1);
  assert.equal(report.atRisk[0].id, 's1');
  assert.equal(report.thresholds.forecastFailRate, 50);
  assert.equal(report.thresholds.currentFailRate, 50);
});

test('样本不足：活跃日或请求数不达阈值时不下预测结论', () => {
  // 2 个活跃日、每天 5 次：同时低于 minActiveDays=3 与 minRequests=20。
  const few = [
    ...dayRequests(1, 5, 1),
    ...dayRequests(0, 5, 1)
  ];
  const r1 = buildTrendReport(few, { days: 14, now: NOW });
  const s1 = r1.sources[0];
  assert.equal(s1.enoughSamples, false);
  assert.equal(s1.atRisk, false);
  assert.equal(s1.status, 'insufficient');
  assert.equal(s1.slope, null);
  assert.equal(s1.forecastFailRate, null);
  assert.equal(s1.forecastAvg3, null);
  assert.match(s1.reason, /样本不足/);

  // 3 个活跃日但总量只有 15：活跃日够、请求数不够。
  const sparse = [
    ...dayRequests(2, 5, 1),
    ...dayRequests(1, 5, 1),
    ...dayRequests(0, 5, 1)
  ];
  const r2 = buildTrendReport(sparse, { days: 14, now: NOW, minRequests: 20 });
  assert.equal(r2.sources[0].enoughSamples, false);
  assert.equal(r2.sources[0].activeDays, 3);
  assert.equal(r2.sources[0].samples, 15);
});

test('当前已高失败率不算“将坏”；平稳序列不预测为风险', () => {
  const rising = [40, 45, 50, 55, 60].flatMap((fail, i) =>
    dayRequests(4 - i, 100, fail)
  );
  const rBad = buildTrendReport(rising, { days: 14, now: NOW });
  assert.equal(rBad.sources[0].currentFailRate, 60);
  assert.equal(rBad.sources[0].atRisk, false);
  assert.equal(rBad.sources[0].status, 'failing');

  const flat = [10, 10, 10, 10, 10].flatMap((fail, i) =>
    dayRequests(4 - i, 100, fail)
  );
  const rFlat = buildTrendReport(flat, { days: 14, now: NOW });
  assert.equal(rFlat.sources[0].slope, 0);
  assert.equal(rFlat.sources[0].forecastFailRate, 10);
  assert.equal(rFlat.sources[0].atRisk, false);
  assert.equal(rFlat.sources[0].status, 'stable');
});

test('时段检测：连续高失败小时合并为区间，倍数/样本阈值/晚间归因可读', () => {
  const rows = [];
  for (let h = 0; h < 24; h += 1) {
    if (h === 19) {
      // 19 点只有 5 个请求且全失败：样本不足，不能作为热点，也不能和 20-23 合并。
      rows.push(...dayRequests(0, 5, 5, { hour: h }));
      continue;
    }
    const fail = h >= 20 && h <= 23 ? 30 : 10; // 常态 10%，晚间 30%
    rows.push(...dayRequests(0, 100, fail, { hour: h }));
  }

  const r = buildTrendReport(rows, { days: 14, now: NOW });
  const hourly = r.hourly;
  // 0-18 共 19 个常态小时、19 点为 5 个失败样本、20-23 共 4 个晚间小时：
  // 请求 19*100+5+4*100=2305；失败 19*10+5+4*30=315。
  assert.equal(hourly.baseline.total, 2305);
  assert.equal(hourly.baseline.failed, 315);
  assert.equal(hourly.baseline.failRate, 13.7);
  assert.equal(hourly.top.label, '20-23 点');
  assert.equal(hourly.top.startHour, 20);
  assert.equal(hourly.top.endHour, 23);
  assert.equal(hourly.top.total, 400);
  assert.equal(hourly.top.failed, 120);
  assert.equal(hourly.top.failRate, 30);
  assert.ok(Math.abs(hourly.top.ratio - 2.2) < 0.03); // 30% / 13.67% ≈ 2.20
  assert.match(hourly.top.text, /20-23 点失败率 30\.0%/);
  assert.match(hourly.top.text, /2\.2x/);
  assert.match(hourly.top.text, /样本 400/);
  assert.match(hourly.top.period, /晚间/);
  assert.match(hourly.top.hint, /赛事/);
  assert.match(hourly.top.hint, /不能证明因果/);
  // 19 点因样本不足被排除，区间不向前延伸。
  assert.equal(hourly.ranges.some((x) => x.startHour === 19), false);
});

test('时段检测：单小时样本不足时不入选，调低样本阈值后可检出', () => {
  // 其余 23 个小时各 100 次成功（全局基线接近 0）；3 点有 8 次全失败。
  const rows = [];
  for (let h = 0; h < 24; h += 1) {
    if (h === 3) continue;
    rows.push(...dayRequests(0, 100, 0, { hour: h }));
  }
  rows.push(...dayRequests(0, 8, 8, { hour: 3 }));

  const defaultDetect = detectHourly(rows, { days: 1, now: NOW });
  assert.equal(defaultDetect.top, null);
  assert.equal(defaultDetect.ranges.length, 0);

  const lowThreshold = detectHourly(rows, {
    days: 1, now: NOW, minHourSamples: 5, hourMultiplier: 2
  });
  assert.equal(lowThreshold.top.label, '3 点');
  assert.equal(lowThreshold.top.total, 8);
  // 全局失败率约 8/2308=0.35%，3 点 100%，倍数约 288。
  assert.ok(lowThreshold.top.ratio > 100);
});

test('按源最强时段：只返回存在显著热点的源，且给出自己的区间', () => {
  const rows = [];
  // s1：全天 10%，20-23 点升到 30%（每小时 20 个请求）。
  for (let h = 0; h < 24; h += 1) {
    const fail = h >= 20 && h <= 23 ? 6 : 2;
    rows.push(...dayRequests(0, 20, fail, { hour: h, source: 's1' }));
  }
  // s2：全天稳定 10%，没有任何小时达到 2 倍。
  for (let h = 0; h < 24; h += 1) {
    rows.push(...dayRequests(0, 20, 2, { hour: h, source: 's2' }));
  }

  const r = buildTrendReport(rows, { days: 14, now: NOW, names: { s1: '晚高峰源', s2: '平稳源' } });
  assert.equal(r.hourly.bySource.length, 1);
  assert.equal(r.hourly.bySource[0].id, 's1');
  assert.equal(r.hourly.bySource[0].name, '晚高峰源');
  assert.equal(r.hourly.bySource[0].top.label, '20-23 点');

  // 摘要上也回填最强时段，前端无需再拼。
  const s1 = r.sources.find((x) => x.id === 's1');
  assert.ok(s1.peakHour);
  assert.equal(s1.peakHour.label, '20-23 点');
  const s2 = r.sources.find((x) => x.id === 's2');
  assert.equal(s2.peakHour, null);
});

test('source 过滤：trendOf 只统计指定源；空数据返回 14 个零量点且不抛错', () => {
  const rows = [
    ...dayRequests(0, 10, 1, { source: 'a' }),
    ...dayRequests(0, 20, 5, { source: 'b' })
  ];
  const onlyA = trendOf(rows, { days: 14, now: NOW, source: 'a' });
  assert.equal(onlyA.totals.total, 10);
  assert.equal(onlyA.totals.failed, 1);

  const empty = trendOf([], { days: 14, now: NOW });
  assert.equal(empty.points.length, 14);
  assert.equal(empty.totals.total, 0);
  assert.equal(empty.health, null);

  const reportEmpty = buildTrendReport([], { days: 14, now: NOW });
  assert.deepEqual(reportEmpty.sources, []);
  assert.deepEqual(reportEmpty.atRisk, []);
  assert.equal(reportEmpty.hourly.top, null);
  assert.equal(reportEmpty.source, null);
  assert.equal(reportEmpty.thresholds.minRequests, 20);
});

test('阈值可通过 config 覆盖，非法值回退默认；对外统一为百分数', () => {
  const options = resolveTrendOptions({
    days: 30,
    config: {
      currentFailRateThreshold: 0.4,
      forecastFailRateThreshold: 0.6,
      minRequests: 5,
      minActiveDays: 2,
      hourMultiplier: 3,
      bad: 1.5
    }
  });
  assert.equal(options.currentFailRateThreshold, 0.4);
  assert.equal(options.forecastFailRateThreshold, 0.6);
  assert.equal(options.minRequests, 5);
  assert.equal(options.minActiveDays, 2);
  assert.equal(options.hourMultiplier, 3);

  const r = buildTrendReport([], {
    days: 14,
    now: NOW,
    config: { currentFailRateThreshold: 'not-a-number', forecastFailRateThreshold: 1.4 }
  });
  assert.equal(r.thresholds.currentFailRate, 50);
  assert.equal(r.thresholds.forecastFailRate, 50);
});
