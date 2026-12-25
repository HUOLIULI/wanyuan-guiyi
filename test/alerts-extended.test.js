/**
 * 扩展告警：订阅连败、源批量失效、T4/聚合出口生成失败。
 * 阈值可配、AlertService 冷却；另含巡检与出口构建的真实接线测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AlertService } from '../src/core/alerts.js';
import { Patrol } from '../src/patrol/index.js';
import { buildT4ForRequest, buildOutletForRequest } from '../src/server/export.js';

function mockFetch(calls, { status = 200 } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(init.body) : null
    });
    return { ok: status >= 200 && status < 300, status };
  };
  return () => { globalThis.fetch = real; };
}

function enabledAlerts(config = {}) {
  return new AlertService({
    config: { enabled: true, webhook: 'http://webhook.example/hook', ...config },
    logger: { warn() {} }
  });
}

test('AlertService.status 暴露新阈值与既有阈值，默认值正确', () => {
  const a = new AlertService({ config: {} });
  const s = a.status();
  assert.equal(s.enabled, false);
  assert.equal(s.webhook, '');
  assert.equal(s.playFailRatio, 0.3);
  assert.equal(s.minIntervalMinutes, 30);
  assert.equal(s.subscriptionFailThreshold, 3);
  assert.equal(s.batchDeadMin, 5);
  assert.equal(s.batchDeadRatio, 0.1);
});

test('阈值可通过 alerts 配置覆盖，非法值回退默认', () => {
  const a = new AlertService({
    config: {
      subscriptionFailThreshold: 7,
      batchDeadMin: 20,
      batchDeadRatio: 0.25,
      // 非法值不应把比例变成 NaN/负数，也不应让最小条数变成 0
      batchDeadRatioBad: 0,
      batchDeadMinBad: 0
    }
  });
  const s = a.status();
  assert.equal(s.subscriptionFailThreshold, 7);
  assert.equal(s.batchDeadMin, 20);
  assert.equal(s.batchDeadRatio, 0.25);

  const fallback = new AlertService({
    config: { subscriptionFailThreshold: 0, batchDeadMin: -3, batchDeadRatio: 1.5 }
  }).status();
  assert.equal(fallback.subscriptionFailThreshold, 3);
  assert.equal(fallback.batchDeadMin, 5);
  assert.equal(fallback.batchDeadRatio, 0.1);
});

test('批量失效阈值=max(最小条数, 参与数×比例)，边界取整', () => {
  const a = enabledAlerts({ batchDeadMin: 5, batchDeadRatio: 0.1 });
  assert.equal(a.batchDeadThreshold(100), 10);
  assert.equal(a.batchDeadThreshold(50), 5);
  assert.equal(a.batchDeadThreshold(10), 5);
  assert.equal(a.batchDeadThreshold(51), 6); // ceil(5.1)
  assert.equal(a.batchDeadThreshold(0), 5);

  assert.equal(a.shouldAlertBatchDead({ count: 4, total: 100 }), false);
  assert.equal(a.shouldAlertBatchDead({ count: 5, total: 10 }), true);
  assert.equal(a.shouldAlertBatchDead({ count: 10, total: 100 }), true);
  assert.equal(a.shouldAlertBatchDead({ count: 0, total: 100 }), false);

  const ratioZero = enabledAlerts({ batchDeadMin: 8, batchDeadRatio: 0 });
  assert.equal(ratioZero.batchDeadThreshold(1000), 8);
});

test('订阅连败告警：未达阈值不发送；达到后含名称/次数/下次重试时间，冷却生效', async () => {
  const calls = [];
  const restore = mockFetch(calls);
  try {
    const a = enabledAlerts({ subscriptionFailThreshold: 3, minIntervalMinutes: 30 });

    const below = await a.notifySubscriptionFailure({
      name: '某订阅', failCount: 2, nextRetryAt: Date.now() + 3600_000
    });
    assert.equal(below.sent, false);
    assert.equal(below.reason, 'below-threshold');
    assert.equal(calls.length, 0);

    const at = Date.now() + 48 * 3600_000;
    const sent = await a.notifySubscriptionFailure({
      id: 'sub-1', name: '影视源订阅', failCount: 3, nextRetryAt: at, error: 'HTTP 500'
    });
    assert.equal(sent.sent, true);
    assert.equal(calls[0].body.type, 'subscription.fail');
    assert.match(calls[0].body.title, /影视源订阅/);
    assert.match(calls[0].body.text, /连续失败 3 次/);
    assert.match(calls[0].body.text, /下次可重试时间/);
    assert.equal(calls[0].body.data.failCount, 3);
    assert.equal(calls[0].body.data.nextRetryAt, at);

    const cooled = await a.notifySubscriptionFailure({
      name: '影视源订阅', failCount: 4, nextRetryAt: at + 3600_000
    });
    assert.equal(cooled.sent, false);
    assert.equal(cooled.reason, 'cooldown');
    assert.equal(calls.length, 1);

    // 不同告警类型的冷却键独立，批量告警不会被订阅告警挡住。
    const batch = await a.notifyBatchDead({ count: 10, total: 100, samples: ['A', 'B'] });
    assert.equal(batch.sent, true);
    assert.equal(calls[1].body.type, 'sources.batch_dead');
  } finally {
    restore();
  }
});

test('批量失效告警：含失效数、阈值与最多 5 个样例源名', async () => {
  const calls = [];
  const restore = mockFetch(calls);
  try {
    const a = enabledAlerts({ batchDeadMin: 5, batchDeadRatio: 0.1 });
    const result = await a.notifyBatchDead({
      count: 12,
      total: 100,
      board: 'tvbox',
      samples: [
        { id: '1', name: '源一' },
        { id: '2', name: '源二' },
        '源三',
        { id: '4', name: '源四' },
        { id: '5', name: '源五' },
        { id: '6', name: '源六（应被截断）' }
      ]
    });
    assert.equal(result.sent, true);
    const body = calls[0].body;
    assert.equal(body.type, 'sources.batch_dead');
    assert.equal(body.data.count, 12);
    assert.equal(body.data.total, 100);
    assert.equal(body.data.threshold, 10);
    assert.equal(body.data.samples.length, 5);
    assert.deepEqual(body.data.samples.map((s) => s.name), ['源一', '源二', '源三', '源四', '源五']);
    assert.match(body.title, /源批量失效/);
    assert.match(body.text, /新增失效源 12 个/);
    assert.match(body.text, /源一/);
    assert.doesNotMatch(body.text, /源六/);

    const cooled = await a.notifyBatchDead({ count: 20, total: 100, samples: ['X'] });
    assert.equal(cooled.reason, 'cooldown');
    assert.equal(calls.length, 1);
  } finally {
    restore();
  }
});

test('出口告警：空产物与异常分类、4xx 闸门不发、按出口分别冷却', async () => {
  const calls = [];
  const restore = mockFetch(calls);
  try {
    const a = enabledAlerts();

    const empty = await a.notifyExportFailure({ kind: 't4', channel: 'pure', count: 0 });
    assert.equal(empty.sent, true);
    assert.equal(calls[0].body.type, 'export.t4.empty');
    assert.match(calls[0].body.title, /产出为空/);
    assert.match(calls[0].body.text, /数量为 0/);
    assert.equal(calls[0].body.data.channel, 'pure');

    // 同出口同结果在冷却内；不同结果（错误）是不同 type，应能发出。
    const emptyAgain = await a.notifyExportFailure({ kind: 't4', count: 0 });
    assert.equal(emptyAgain.reason, 'cooldown');

    const err = await a.notifyExportFailure({
      kind: 't4',
      channel: 'adult',
      error: new Error('registry unavailable')
    });
    assert.equal(err.sent, true);
    assert.equal(calls[1].body.type, 'export.t4.error');
    assert.match(calls[1].body.text, /registry unavailable/);

    // 403 成人闸门 / 400 参数错误属于客户端请求问题，不当作出口故障告警。
    const forbidden = await a.notifyExportFailure({
      kind: 't4',
      error: Object.assign(new Error('成人出口未启用'), { status: 403 })
    });
    assert.equal(forbidden.sent, false);
    assert.equal(forbidden.reason, 'client-error');

    const badRequest = await a.notifyExportFailure({
      kind: 'tvbox',
      error: Object.assign(new Error('未知出口'), { status: 400 })
    });
    assert.equal(badRequest.sent, false);
    assert.equal(badRequest.reason, 'client-error');

    // 有产物且无异常：不发。
    const ok = await a.notifyExportFailure({ kind: 't4', count: 128 });
    assert.equal(ok.sent, false);
    assert.equal(ok.reason, 'not-empty');

    // TVBox 聚合出口的错误类型与 T4 分开。
    const tvErr = await a.notifyExportFailure({
      kind: 'tvbox',
      error: new Error('boom')
    });
    assert.equal(tvErr.sent, true);
    assert.equal(calls[2].body.type, 'export.tvbox.error');
  } finally {
    restore();
  }
});

async function flushMicrotasks() {
  await new Promise((resolve) => setImmediate(resolve));
}

function makePatrolDeps({ idsByBoard, alerts, configDir, failStatus = 'dead' }) {
  const allIds = Object.values(idsByBoard).flat();
  const map = new Map(allIds.map((id) => [id, {
    id,
    name: `失效源-${id}`,
    engine: 'tvbox',
    mediaType: 'video',
    enabled: true
  }]));
  const registry = {
    get: (id) => map.get(id) || null,
    list: () => [...map.values()],
    setEnabled: async () => true,
    remove: () => true,
    save: async () => {}
  };
  const recheck = async (ctx, opts = {}) => {
    const ids = idsByBoard[opts.board] || [];
    return {
      total: ids.length,
      ok: 0,
      dead: ids.length,
      rows: ids.map((id) => ({
        id,
        name: `失效源-${id}`,
        engine: 'tvbox',
        ok: false,
        status: failStatus,
        dead: failStatus === 'dead'
      }))
    };
  };
  const patrol = new Patrol({
    configDir,
    rootCtx: {
      registry,
      gateway: { invalidate() {} },
      alerts,
      logger: { info() {}, warn() {} }
    },
    recheck
  });
  return { patrol, registry, map };
}

test('巡检一轮新增失效达阈值：发批量告警并记录样例；持续失败不重复计新增', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-batch-'));
  const calls = [];
  const restore = mockFetch(calls);
  try {
    const alerts = enabledAlerts({ batchDeadMin: 5, batchDeadRatio: 0.1 });
    const idsByBoard = {
      legado: ['l1', 'l2'],
      tvbox: ['t1', 't2'],
      music: ['m1', 'm2']
    };
    const { patrol } = makePatrolDeps({ idsByBoard, alerts, configDir: path.join(dir, 'cfg') });

    const summary = await patrol.runOnce();
    await flushMicrotasks();

    assert.equal(summary.total, 6);
    assert.equal(summary.batchInvalid.newCount, 6);
    assert.equal(summary.batchInvalid.threshold, 5);
    assert.equal(summary.batchInvalid.samples.length, 5);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.type, 'sources.batch_dead');
    assert.equal(calls[0].body.data.count, 6);
    assert.equal(calls[0].body.data.total, 6);
    assert.ok(calls[0].body.data.samples.every((s) => s.name));

    // 第二轮仍是同一批失败源：lastFailedIds 命中，不再算「新增」。
    alerts.last.clear(); // 排除 30 分钟冷却的干扰，单独验证新增基线去重。
    const second = await patrol.runOnce();
    await flushMicrotasks();
    assert.equal(second.batchInvalid.newCount, 0);
    assert.equal(calls.length, 1);
    assert.equal(patrol.state.lastFailedIds.length, 6);
  } finally {
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('巡检新增失效未达阈值时不发告警，阈值可配', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-batch-low-'));
  const calls = [];
  const restore = mockFetch(calls);
  try {
    const alerts = enabledAlerts({ batchDeadMin: 100, batchDeadRatio: 0.1 });
    const { patrol } = makePatrolDeps({
      idsByBoard: { tvbox: ['a', 'b'] },
      alerts,
      configDir: path.join(dir, 'cfg')
    });
    const summary = await patrol.runOnce();
    await flushMicrotasks();
    assert.equal(summary.batchInvalid.newCount, 2);
    assert.equal(summary.batchInvalid.threshold, 100);
    assert.equal(calls.length, 0);
  } finally {
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('巡检把 timeout（无证据）排除在失效计数外', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-timeout-'));
  const calls = [];
  const restore = mockFetch(calls);
  try {
    const alerts = enabledAlerts({ batchDeadMin: 1, batchDeadRatio: 0 });
    const { patrol } = makePatrolDeps({
      idsByBoard: { tvbox: ['t1', 't2', 't3'] },
      alerts,
      configDir: path.join(dir, 'cfg'),
      failStatus: 'timeout'
    });
    const summary = await patrol.runOnce();
    await flushMicrotasks();
    assert.equal(summary.batchInvalid.newCount, 0);
    assert.equal(calls.length, 0);
  } finally {
    restore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeExportCtx(entries, alerts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-export-alert-'));
  return {
    dir,
    ctx: {
      configDir: dir,
      config: {},
      registry: { revision: 1, list: () => entries },
      channels: { isOpen: () => false },
      modules: null,
      jx: { t4Parses: () => [] },
      gateway: { health: () => ({ sources: [] }) },
      alerts
    }
  };
}

test('T4 出口实时构建抛错时通知（4xx 之外的真实异常）', async () => {
  const alertCalls = [];
  const { dir, ctx } = await makeExportCtx([], {
    notifyExportFailure: async (p) => { alertCalls.push(p); }
  });
  ctx.registry.list = () => { throw new Error('registry unavailable'); };
  try {
    await assert.rejects(
      () => buildT4ForRequest(ctx, {
        baseUrl: 'http://127.0.0.1:7788',
        query: new URLSearchParams('quality=all&play=0')
      }),
      /registry unavailable/
    );
    assert.equal(alertCalls.length, 1);
    assert.equal(alertCalls[0].kind, 't4');
    assert.equal(alertCalls[0].error.message, 'registry unavailable');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('T4 与 TVBox 出口成功但 0 条时通知空产物', async () => {
  for (const kind of ['t4', 'tvbox']) {
    const alertCalls = [];
    const { dir, ctx } = await makeExportCtx([], {
      notifyExportFailure: async (p) => { alertCalls.push(p); }
    });
    try {
      const opts = {
        baseUrl: 'http://127.0.0.1:7788',
        query: new URLSearchParams('quality=all&play=0')
      };
      const result = kind === 't4'
        ? await buildT4ForRequest(ctx, opts)
        : await buildOutletForRequest(ctx, 'tvbox', opts);
      assert.equal(result.count, 0);
      assert.equal(alertCalls.length, 1, `${kind} 空产物应触发告警回调`);
      assert.equal(alertCalls[0].kind, kind);
      assert.equal(alertCalls[0].count, 0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});
