/**
 * 普通订阅刷新退避 / 抖动 / 连败告警。
 * 退避阶梯复用 core/refresh-history（12h→24h→48h→72h 封顶），
 * 这里通过真实的 SubscriptionManager + fetch 桩验证端到端状态。
 *
 * 说明：订阅出站默认开启 SSRF 校验，127.0.0.1 会在发请求前被拒；
 * 因此用公网 IP 形态的地址 + 全局 fetch 桩，不真实联网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SubscriptionManager } from '../src/subscriptions.js';
import { AlertService } from '../src/core/alerts.js';

const HOUR = 3600_000;
const UPSTREAM_URL = 'http://1.1.1.1/sub.json';

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function textResponse(body = 'upstream boom', status = 500) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' }
  });
}

/** 拦截全局 fetch；handler(url, init) 返回 Response。返回请求记录与还原函数。 */
function mockFetch(handler) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(init.body) : null
    });
    return handler(String(url), init, calls);
  };
  return {
    calls,
    restore() { globalThis.fetch = real; }
  };
}

/** 默认上游持续 500；需要恢复时传 okJson。webhook 请求固定 200。 */
function mockUpstream({ failStatus = 500, okJson = null, handler = null } = {}) {
  return mockFetch((url) => {
    if (url.includes('webhook.example')) return new Response('ok', { status: 200 });
    if (handler) return handler(url);
    if (okJson !== null) return jsonResponse(okJson);
    return textResponse('upstream boom', failStatus);
  });
}

async function makeManager({ root, alerts, jitterPct, url = UPSTREAM_URL } = {}) {
  const dir = root || await fs.mkdtemp(path.join(os.tmpdir(), 'wy-sub-backoff-'));
  const mgr = new SubscriptionManager({
    configDir: path.join(dir, 'config'),
    registry: { importPayload: async () => [] },
    gateway: { invalidate: async () => {} },
    catvod: null,
    iptv: null,
    logger: { info() {}, warn() {} },
    alerts: alerts || { notifySubscriptionFailure: async () => ({ sent: false }) },
    jitterPct
  });
  await mgr.load();
  const created = await mgr.add({ url, name: '失效订阅' });
  return {
    mgr,
    id: created.id,
    root: dir,
    close: async () => { await fs.rm(dir, { recursive: true, force: true }); }
  };
}

test('连续失败按 12h/24h/48h 记录 nextRetryAt 与最近 3 次 history', async () => {
  const net = mockUpstream();
  const env = await makeManager();
  try {
    // add() 已失败一次；再手动刷新两次，凑齐 3 次。
    await env.mgr.refreshOne(env.id);
    await env.mgr.refreshOne(env.id);
    const sub = env.mgr.find(env.id);
    assert.equal(sub.failCount, 3);
    assert.equal(sub.history.length, 3, 'history 只保留最近 3 条');
    assert.deepEqual(sub.history.map((h) => h.result), ['failed', 'failed', 'failed']);

    // 第三次的退避间隔：nextRetryAt 由同一次刷新的 at 计算，应为 48h。
    const last = sub.history[2];
    assert.ok(Math.abs((sub.nextRetryAt - last.at) - 48 * HOUR) < 1000,
      `第三次失败应退避 48h，实际 ${sub.nextRetryAt - last.at}ms`);

    const { retryDelayMs } = await import('../src/core/refresh-history.js');
    assert.equal(retryDelayMs(1), 12 * HOUR);
    assert.equal(retryDelayMs(2), 24 * HOUR);
    assert.equal(retryDelayMs(3), 48 * HOUR);
    assert.equal(retryDelayMs(4), 72 * HOUR);
    assert.equal(retryDelayMs(99), 72 * HOUR, '72h 封顶');
  } finally {
    await env.close();
    net.restore();
  }
});

test('定时 refreshAll 跳过退避中的订阅并返回 backoff 计数，手动刷新不受限', async () => {
  const net = mockUpstream();
  const env = await makeManager();
  try {
    // add() 已产生第一次失败（12h 退避）。
    const beforeCalls = net.calls.filter((c) => !c.url.includes('webhook')).length;
    assert.equal(beforeCalls, 1);

    const scheduled = await env.mgr.refreshAll();
    assert.equal(scheduled.total, 1);
    assert.equal(scheduled.backoff, 1);
    assert.equal(scheduled.ok, 0);
    assert.equal(scheduled.bad, 0, '被跳过的不算本轮失败');
    assert.equal(net.calls.length, beforeCalls, '退避中的订阅不应再发请求');
    assert.equal(env.mgr.status().backoff, 1);

    // 手动单条刷新绕过退避：即使 nextRetryAt 在未来也立即尝试。
    const manual = await env.mgr.refreshOne(env.id);
    assert.equal(manual.ok, false);
    assert.equal(net.calls.length, beforeCalls + 1);
    assert.ok(env.mgr.find(env.id).nextRetryAt > Date.now(), '手动失败后重新计算退避');
  } finally {
    await env.close();
    net.restore();
  }
});

test('成功后立即清零连败与退避；0 新增记 unchanged，有新增记 changed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-sub-clear-'));
  let recover = false;
  const net = mockUpstream({
    handler: () => (recover ? jsonResponse({ sites: [] }) : textResponse('boom', 500))
  });
  try {
    const env = await makeManager({ root });
    await env.mgr.refreshOne(env.id);
    await env.mgr.refreshOne(env.id);
    assert.equal(env.mgr.find(env.id).failCount, 3);

    // 上游恢复，但本轮导入 0 条（空配置）：请求成功、失败清零，结果为 unchanged。
    recover = true;
    const r = await env.mgr.refreshOne(env.id);
    assert.equal(r.ok, true);
    assert.equal(r.count, 0);

    let after = env.mgr.find(env.id);
    assert.equal(after.failCount, 0);
    assert.equal(after.nextRetryAt, 0);
    assert.equal(after.error, '');
    assert.equal(after.history.length, 3, '最近 3 条：两次失败 + 一次成功');
    assert.deepEqual(after.history.map((h) => h.result), ['failed', 'failed', 'unchanged']);

    // 再成功且有新导入：changed。
    net.calls.length = 0;
    // 直接把 registry 的导入结果改成 1 条，模拟解析出了新站点。
    env.mgr.registry.importPayload = async () => [{ id: 'new-src' }];
    const r2 = await env.mgr.refreshOne(env.id);
    assert.equal(r2.ok, true);
    assert.equal(r2.count, 1);
    after = env.mgr.find(env.id);
    assert.equal(after.history.at(-1).result, 'changed');
    assert.equal(after.failCount, 0);
  } finally {
    net.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('启动首轮忽略旧退避；后续轮次恢复退避（重启恢复语义）', async () => {
  const net = mockUpstream();
  const env = await makeManager();
  try {
    // add 已失败一次；再手动一次，进入 24h 退避。
    await env.mgr.refreshOne(env.id);
    const hitsAfterFail = net.calls.length;

    const normal = await env.mgr.refreshAll({ ignoreBackoff: false });
    assert.equal(normal.backoff, 1);
    assert.equal(net.calls.length, hitsAfterFail);

    // start() 首轮以 ignoreBackoff=true 调用；这里直接验证该开关的实际效果。
    const startup = await env.mgr.refreshAll({ ignoreBackoff: true });
    assert.equal(startup.backoff, 0);
    assert.equal(startup.bad, 1);
    assert.equal(net.calls.length, hitsAfterFail + 1);
  } finally {
    await env.close();
    net.restore();
  }
});

test('定时首刷与每轮间隔都加 jitter，且递归调度不会叠加定时器', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-sub-jitter-'));
  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms) => {
    timers.push({ fn, ms });
    return { unref() {}, refresh() {}, close() {} };
  };
  globalThis.clearTimeout = () => {};
  try {
    const mgr = new SubscriptionManager({
      configDir: path.join(root, 'config'),
      registry: { importPayload: async () => [] },
      logger: { info() {}, warn() {} },
      jitterPct: 0.1
    });
    mgr.start(12 * HOUR, { delayMs: 45_000 });
    assert.equal(timers.length, 1);
    assert.ok(timers[0].ms >= 40_500 - 1 && timers[0].ms <= 49_500 + 1,
      `首刷延迟应在 45s±10%，实际 ${timers[0].ms}`);
    assert.ok(mgr.nextRunAt > Date.now(), 'status 可读到下次计划时间');

    // 触发首轮回调（无订阅，立即完成），finally 里应排第二轮。
    timers[0].fn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timers.length, 2, '第一轮结束后递归排了下一轮');
    assert.ok(timers[1].ms >= 12 * HOUR * 0.9 - 1 && timers[1].ms <= 12 * HOUR * 1.1 + 1,
      `轮次间隔应在 12h±10%，实际 ${timers[1].ms}`);

    mgr.start(12 * HOUR);
    assert.equal(timers.length, 2, '已在调度时重复 start 不应再起定时器');
    mgr.stop();
    assert.equal(mgr.timer, null);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('连续失败达到 AlertService 阈值才发订阅告警，冷却内不重复', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-sub-alert-'));
  const net = mockUpstream();
  const alerts = new AlertService({
    config: {
      enabled: true,
      webhook: 'http://webhook.example/hook',
      subscriptionFailThreshold: 2,
      minIntervalMinutes: 30
    },
    logger: { warn() {} }
  });
  try {
    const env = await makeManager({ root, alerts });
    const webhookCalls = () => net.calls.filter((c) => c.url.includes('webhook.example'));
    assert.equal(webhookCalls().length, 0, '第 1 次失败未达阈值');

    await env.mgr.refreshOne(env.id); // 第 2 次
    assert.equal(webhookCalls().length, 1, '达到阈值发出一次 webhook');
    const payload = webhookCalls()[0].body;
    assert.equal(payload.type, 'subscription.fail');
    assert.equal(payload.data.failCount, 2);
    assert.ok(payload.data.nextRetryAt > Date.now(), '告警带下次重试时间');

    // 立即手动再刷：失败计数继续涨，但 AlertService 30 分钟冷却挡住第二次。
    await env.mgr.refreshOne(env.id);
    assert.equal(webhookCalls().length, 1, '同类告警冷却中不重复发送');
  } finally {
    net.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
});
