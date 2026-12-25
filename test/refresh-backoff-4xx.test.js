/**
 * 4xx 退避策略定稿：
 *   404/410        → gone：不进退避阶梯、不计连续失败（地址没了，等 72h 是假象）
 *   401/403/429    → transient：30 分钟短退避，仍计数
 *   其它 4xx        → blocked：不退避、不计数（等人改配置）
 *   5xx / 网络类     → 保持 12/24/48/72h 阶梯
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { noteRefresh, retryDelayMs, clientStatusKind, SHORT_RETRY_MS, refreshSummary } from '../src/core/refresh-history.js';
import { SubscriptionManager } from '../src/subscriptions.js';
import { AlertService } from '../src/core/alerts.js';

const HOUR = 3600 * 1000;

test('404/410：不进退避阶梯，不计连续失败，只留 gone 证据', () => {
  for (const status of [404, 410]) {
    const rec = {};
    const at = 1_700_000_000_000;
    for (let i = 0; i < 3; i += 1) {
      noteRefresh(rec, { at: at + i, ok: false, error: `拉取失败：HTTP ${status}`, httpStatus: status, clientError: true });
    }
    assert.equal(rec.failCount, 0, `${status} 不应累计失败次数`);
    assert.equal(rec.nextRetryAt, 0, `${status} 不应设置退避`);
    assert.equal(rec.clientKind, 'gone');
    assert.equal(rec.history.at(-1).result, 'gone');
    assert.equal(rec.history.at(-1).httpStatus, status);
    assert.equal(clientStatusKind(status), 'gone');
  }
});

test('401/403/429：30 分钟短退避且计数', () => {
  for (const status of [401, 403, 429]) {
    const rec = {};
    const at = 1_700_000_000_000;
    noteRefresh(rec, { at, ok: false, error: `拉取失败：HTTP ${status}`, httpStatus: status });
    assert.equal(rec.failCount, 1, `${status} 要计数`);
    assert.equal(rec.nextRetryAt, at + SHORT_RETRY_MS, `${status} 应 30 分钟后重试，而不是 12h`);
    assert.equal(rec.clientKind, 'transient');
    assert.equal(rec.history.at(-1).shortBackoff, true);
    // 连续失败不升级到 72h
    noteRefresh(rec, { at: at + 1, ok: false, error: `拉取失败：HTTP ${status}`, httpStatus: status });
    assert.equal(rec.nextRetryAt, at + 1 + SHORT_RETRY_MS);
  }
});

test('其它 4xx（400/405/422）：不重试、不计数、标记 blocked', () => {
  for (const status of [400, 405, 422]) {
    const rec = {};
    noteRefresh(rec, { at: 1_700_000_000_000, ok: false, error: `拉取失败：HTTP ${status}`, httpStatus: status });
    assert.equal(rec.failCount, 0);
    assert.equal(rec.nextRetryAt, 0);
    assert.equal(rec.clientKind, 'blocked');
    assert.equal(rec.history.at(-1).result, 'blocked');
  }
});

test('5xx / 网络类仍走 12/24/48/72h 阶梯', () => {
  const rec = {};
  const at = 1_700_000_000_000;
  const expect = [12 * HOUR, 24 * HOUR, 48 * HOUR, 72 * HOUR, 72 * HOUR];
  expect.forEach((ms, i) => {
    noteRefresh(rec, { at: at + i, ok: false, error: 'upstream 500' });
    assert.equal(rec.nextRetryAt, at + i + ms, `第 ${i + 1} 次应为 ${ms / HOUR}h`);
    assert.equal(rec.clientKind, '');
  });
  assert.equal(retryDelayMs(9), 72 * HOUR);
});

test('成功一次即清空失败计数、退避与 4xx 标记', () => {
  const rec = { failCount: 4, nextRetryAt: 123, httpStatus: 429, clientError: true, clientKind: 'transient' };
  noteRefresh(rec, { at: 1_700_000_000_000, ok: true, lines: 3 });
  assert.deepEqual(refreshSummary(rec), {
    failCount: 0,
    nextRetryAt: 0,
    backoff: false,
    clientKind: '',
    httpStatus: 0,
    history: rec.history.slice(-3)
  });
});

test('订阅真拉 404：failCount 保持 0、不退避、不发 4xx 告警', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-4xx-'));
  const server = http.createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('gone');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/tvbox.json`;
  const sent = [];
  const payloads = [];
  try {
    // 真实 AlertService：阈值 3、webhook 指向本机 404 服务；4xx 必须在它内部被拦成 client-error
    const alerts = new AlertService({
      config: { enabled: true, webhook: 'http://127.0.0.1:9/hook', thresholds: { subscriptionFail: 3 } },
      logger: { info() {}, warn() {}, error() {}, debug() {} }
    });
    const origFetch = globalThis.fetch;
    // 只拦 webhook，别把订阅自己的 fetch 也接管掉（否则 404 场景直接消失）
    const hookUrl = 'http://127.0.0.1:9/hook';
    globalThis.fetch = async (u, opt) => {
      const url = String(u?.url || u);
      if (url.startsWith(hookUrl)) {
        sent.push({ u: url, opt });
        return { ok: true, status: 200, text: async () => '' };
      }
      return origFetch(u, opt);
    };
    const mgr = new SubscriptionManager({
      configDir: dir,
      registry: { importPayload: async () => [] },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      allowPrivate: true,
      alerts: {
        notifySubscriptionFailure: async (payload) => {
          payloads.push(payload);
          return alerts.notifySubscriptionFailure(payload);
        }
      }
    });
    test.after(() => { globalThis.fetch = origFetch; });
    await mgr.load();
    const created = await mgr.add({ url, name: '本机 404 源' });
    const sub = mgr.find(created.id);
    assert.equal(sub.failCount, 0, '404 不应累计失败次数');
    assert.equal(Number(sub.nextRetryAt) || 0, 0, '404 不应设置退避');
    assert.equal(sub.httpStatus, 404);
    assert.equal(sub.clientKind, 'gone');
    assert.equal(mgr.status().backoff, 0);
    // 连刷两次仍然不进阶梯
    await mgr.refreshOne(created.id);
    await mgr.refreshOne(created.id);
    assert.equal(mgr.find(created.id).failCount, 0);
    assert.equal(sent.length, 0, '4xx 不得触发订阅失败告警（webhook 零请求）');
    assert.equal(payloads.length, 3);
    assert.ok(payloads.every((p) => p.clientError === true && p.httpStatus === 404), JSON.stringify(payloads[0]));
    assert.equal(sub.lastAlert?.reason, 'client-error');
  } finally {
    await new Promise((r) => server.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('4xx 后再遇网络错误（status 0）：httpStatus/clientError 不残留旧值', async () => {
  const { noteRefresh, refreshSummary } = await import('../src/core/refresh-history.js');
  const rec = {};
  noteRefresh(rec, { at: 1_000, ok: false, error: 'HTTP 404', httpStatus: 404 });
  let s = refreshSummary(rec, 1_000);
  assert.equal(s.httpStatus, 404);
  assert.equal(rec.clientError, true);
  // 下一次是同一条源爆了网络错误：状态应回到「非客户端错误」，不能残留 404。
  noteRefresh(rec, { at: 2_000, ok: false, error: 'fetch failed ECONNRESET' });
  s = refreshSummary(rec, 2_000);
  assert.equal(s.httpStatus, 0);
  assert.equal(rec.clientError, false);
  assert.equal(s.clientKind, '');
  assert.equal(s.history.at(-1).httpStatus, undefined);
});
