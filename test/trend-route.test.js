/**
 * /api/v1/trend 路由契约测试（V34）。
 * 用内存假数据 + 假 AlertService，不监听端口、不访问外网；
 * 真实 HTTP 状态码映射由 src/server/app.js 的统一错误处理负责，这里直接验证 handler 抛出的 AppError.status。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/server/http.js';
import { registerTrendRoutes } from '../src/server/routes/trend.js';
import { AlertService } from '../src/core/alerts.js';

const DAY = 86_400_000;
// 用真实当前时间构造，且统一放在 0 点，避免“今天的小时数据”在早于当前时间时被窗口过滤。
const NOW = Date.now();

function dayStart(dayAgo = 0) {
  const d = new Date(NOW - dayAgo * DAY);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function dayRequests(dayAgo, total, fail, source = 's1') {
  const out = [];
  for (let i = 0; i < total; i += 1) {
    const d = new Date(dayStart(dayAgo));
    // 固定在中午前后：即使测试在次日凌晨运行，dayAgo>=1 的数据也一定是过去时间。
    d.setHours(12, i % 60, 0, 0);
    out.push({
      at: d.getTime(),
      status: i < fail ? 500 : 200,
      ms: 40 + (i % 20),
      source
    });
  }
  return out;
}

/** 5 个活跃日（昨天起向前）失败率 10→46%，足够预测越过 50%（形状同 source-trend 单测）。 */
function riskRows() {
  const failures = [10, 20, 30, 38, 46];
  return failures.flatMap((fail, i) => dayRequests(5 - i, 100, fail, 'risk-src'));
}

function makeCtx(overrides = {}) {
  const ctx = {
    logger: { warn() {}, info() {} },
    config: overrides.config || {},
    registry: {
      list: () => overrides.entries || [
        { id: 'risk-src', name: '高危源A' },
        { id: 'other-src', name: '普通源B' }
      ]
    },
    alerts: overrides.alerts || {
      notify: async () => ({ sent: false, reason: 'disabled' })
    }
  };
  if (overrides.noAccess) {
    delete ctx.accessLog;
  } else {
    ctx.accessLog = { readRows: async () => overrides.rows || [] };
  }
  if (overrides.noMetrics) {
    delete ctx.metricsHistory;
  } else {
    ctx.metricsHistory = {
      read: async () => ({ rows: overrides.healthRows || [] })
    };
  }
  return ctx;
}

function setup(overrides = {}) {
  const router = new Router();
  const ctx = makeCtx(overrides);
  registerTrendRoutes(router, ctx);
  const matched = router.match('GET', '/api/v1/trend');
  assert.ok(matched, '趋势路由应已注册');
  return { ctx, handler: matched.route.handler };
}

async function get(handler, query = '') {
  const url = new URL('http://127.0.0.1/api/v1/trend' + (query ? `?${query}` : ''));
  return handler({ method: 'GET' }, url, {});
}

test('无任何数据时返回稳定空结构，而不是抛错', async () => {
  const { handler } = setup();
  const d = await get(handler);

  assert.equal(d.days, 14);
  assert.equal(d.from.length, 24);
  assert.equal(d.to.length, 24);
  assert.equal(d.generatedAt.length, 24);
  assert.equal(d.global.points.length, 14);
  assert.deepEqual(d.global.totals, {
    total: 0, failed: 0, failRate: 0, avgMs: 0, activeDays: 0, firstAt: 0, lastAt: 0
  });
  assert.equal(d.global.health, null);
  assert.deepEqual(d.sources, []);
  assert.deepEqual(d.atRisk, []);
  assert.equal(d.hourly.top, null);
  assert.deepEqual(d.hourly.ranges, []);
  assert.deepEqual(d.hourly.bySource, []);
  assert.equal(d.source, null);
  assert.ok(d.thresholds);
  assert.equal(d.thresholds.forecastFailRate, 50);
  assert.equal(d.thresholds.minRequests, 20);
  assert.equal(d.alert.sent, false);
  assert.equal(d.alert.reason, 'no-risk');
});

test('accessLog/metricsHistory 缺失时降级为空数据（不依赖 ctx 完整性）', async () => {
  const { handler } = setup({ noAccess: true, noMetrics: true });
  const d = await get(handler);
  assert.equal(d.global.points.length, 14);
  assert.deepEqual(d.sources, []);
  assert.equal(d.global.health, null);
});

test('返回全局曲线、源摘要、atRisk、时段结构与中文源名', async () => {
  const rows = [
    ...riskRows(),
    ...dayRequests(1, 50, 2, 'other-src')
  ];
  const { handler } = setup({ rows });
  const d = await get(handler);

  assert.equal(d.global.totals.total, 550);
  assert.equal(d.global.points.length, 14);
  assert.ok(d.global.points.every((p) =>
    ['date', 'total', 'failed', 'failRate', 'avgMs', 'active',
      'healthChecked', 'healthOk', 'healthBad', 'healthAt'].every((k) => k in p)
  ));

  const risk = d.sources.find((s) => s.id === 'risk-src');
  assert.ok(risk, '应包含有访问的源摘要');
  assert.equal(risk.name, '高危源A');
  for (const key of [
    'total', 'failed', 'failRate', 'avgMs', 'activeDays', 'firstAt', 'lastAt',
    'samples', 'currentFailRate', 'currentDate', 'slope', 'forecastFailRate',
    'forecastAvg3', 'rSquared', 'enoughSamples', 'atRisk', 'status', 'reason', 'peakHour'
  ]) {
    assert.ok(key in risk, `源摘要缺少字段 ${key}`);
  }
  assert.equal(risk.atRisk, true);
  assert.equal(risk.status, 'atRisk');
  assert.equal(d.atRisk.length, 1);
  assert.equal(d.atRisk[0].id, 'risk-src');

  assert.ok('baseline' in d.hourly);
  assert.ok('multiplier' in d.hourly);
  assert.ok('ranges' in d.hourly);
  assert.ok('bySource' in d.hourly);
  // 每个时段区间字段稳定。
  if (d.hourly.ranges.length) {
    const r = d.hourly.ranges[0];
    for (const k of ['startHour', 'endHour', 'label', 'period', 'total', 'failed',
      'failRate', 'ratio', 'ratioText', 'text', 'hint']) {
      assert.ok(k in r, `时段区间缺少 ${k}`);
    }
  }
});

test('source 参数：返回该源逐日详情；未知源也给零量详情而不是 404', async () => {
  const rows = [...riskRows(), ...dayRequests(1, 10, 1, 'other-src')];
  const { handler } = setup({ rows });

  const one = await get(handler, 'source=risk-src');
  assert.ok(one.source);
  assert.equal(one.source.id, 'risk-src');
  assert.equal(one.source.name, '高危源A');
  assert.equal(one.source.points.length, 14);
  assert.equal(one.source.totals.total, 500);
  assert.ok(one.source.forecast.atRisk);
  assert.ok('hourly' in one.source);
  // 全局曲线仍在。
  assert.equal(one.global.totals.total, 510);

  const unknown = await get(handler, 'source=not-exist');
  assert.equal(unknown.source.found, false);
  assert.equal(unknown.source.totals.total, 0);
  assert.equal(unknown.source.points.length, 14);
});

test('参数校验：非法 days/超长 source 返回 400；合法边界通过', async () => {
  const { handler } = setup({ rows: [] });

  for (const query of ['days=abc', 'days=0', 'days=-3', 'days=91', 'days=1.5']) {
    await assert.rejects(
      () => get(handler, query),
      (err) => err.status === 400 && err.code === 'BAD_REQUEST',
      `应拒绝 ${query}`
    );
  }

  const valid = await get(handler, 'days=30');
  assert.equal(valid.days, 30);
  assert.equal(valid.global.points.length, 30);

  const longSource = 'source=' + 'a'.repeat(65);
  await assert.rejects(
    () => get(handler, longSource),
    (err) => err.status === 400
  );

  // 空 source 等价于全局，不报错。
  const emptySource = await get(handler, 'source=');
  assert.equal(emptySource.source, null);
});

test('达到 atRisk 时聚合发送一条 source-at-risk，复用告警冷却；可由 notify=0 关闭', async () => {
  const fetchCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };
  try {
    const alerts = new AlertService({
      config: {
        enabled: true,
        webhook: 'http://alerts.example/hook',
        minIntervalMinutes: 30
      },
      logger: { warn() {} }
    });
    const { handler } = setup({ rows: riskRows(), alerts });

    const first = await get(handler);
    assert.equal(first.alert.sent, true);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].body.type, 'source-at-risk');
    assert.match(fetchCalls[0].body.title, /预测告警/);
    assert.match(fetchCalls[0].body.text, /高危源A/);
    assert.equal(fetchCalls[0].body.data.count, 1);
    assert.equal(fetchCalls[0].body.data.samples[0].id, 'risk-src');
    assert.ok(fetchCalls[0].body.data.samples[0].forecastFailRate > 50);

    // 冷却内第二次请求不再发送（AlertService 按 type 冷却）。
    const second = await get(handler);
    assert.equal(second.alert.sent, false);
    assert.equal(second.alert.reason, 'cooldown');
    assert.equal(fetchCalls.length, 1);

    // 显式关闭通知：即使冷却已过也不发送（新的告警实例避免冷却影响）。
    const alerts2 = new AlertService({
      config: { enabled: true, webhook: 'http://alerts.example/hook2' },
      logger: { warn() {} }
    });
    const { handler: h2 } = setup({ rows: riskRows(), alerts: alerts2 });
    const suppressed = await get(h2, 'notify=0');
    assert.equal(suppressed.alert.reason, 'disabled-by-query');
    assert.equal(fetchCalls.length, 1);

    // 单源下钻不触发全局聚合告警。
    const drilled = await get(h2, 'source=risk-src');
    assert.equal(drilled.alert.reason, 'source-filtered');
    assert.equal(fetchCalls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('无风险时不调用告警；告警发送异常被收口为错误结果而不是 500', async () => {
  const calls = [];
  const alerts = {
    notify: async () => {
      calls.push('called');
      return { sent: false, reason: 'disabled' };
    }
  };
  const { handler } = setup({ rows: [], alerts });
  const d = await get(handler);
  assert.equal(d.alert.reason, 'no-risk');
  assert.equal(calls.length, 0);

  const throwing = {
    notify: async () => { throw new Error('webhook boom'); }
  };
  const { handler: h2 } = setup({ rows: riskRows(), alerts: throwing });
  const d2 = await get(h2);
  assert.equal(d2.alert.sent, false);
  assert.equal(d2.alert.reason, 'error');
  assert.match(d2.alert.error, /webhook boom/);
});
