import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Patrol } from '../src/patrol/index.js';

/**
 * 回归：批量失效告警的**分母**必须等于本轮真实探活条数。
 *
 * 根因（V51 实测）：`runOnce` 里优先复检那批只写 `summary.priority`，
 * 顶层 `summary.total/ok/dead` 只累加板块批。板块批用 `exclude` 跳过了优先批，
 * 于是 120 源 + 优先 30 时顶层 total 只有 90，告警阈值 max(5, ceil(total*10%))
 * 被算成 9 而不是 12；对外「巡检了 N 条」的数字也和真实探活条数不符。
 */

function fakeRegistry(entries) {
  return {
    list: () => entries,
    get: (id) => entries.find((e) => e.id === id) || null,
    setEnabled: (id, enabled, meta) => {
      const e = entries.find((x) => x.id === id);
      if (!e) return null;
      e.enabled = enabled;
      e.reason = enabled ? '' : (meta?.reason || 'manual');
      e.by = meta?.by || '';
      return e;
    },
    patch: () => null,
    remove: () => false,
    save: async () => {}
  };
}

test('120 源 + 优先批 30：顶层 total=120、阈值=12、优先批不重复计数', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-den-'));
  const entries = [];
  for (let i = 1; i <= 120; i += 1) {
    const id = `s${String(i).padStart(3, '0')}`;
    // 前 30 条上一轮被巡检关掉 → 本轮走优先复检
    entries.push({ id, name: id, engine: 'legado', enabled: i > 30, reason: i <= 30 ? 'patrol' : '', by: 'patrol' });
  }
  const probed = [];
  const fakeRecheck = async (_ctx, opts = {}) => {
    const skip = new Set((opts.exclude || []).map(String));
    const pool = entries.filter((e) => !skip.has(e.id));
    const ids = Array.isArray(opts.ids) && opts.ids.length ? pool.filter((e) => opts.ids.includes(e.id)) : pool;
    ids.forEach((e) => probed.push(e.id));
    return {
      total: ids.length,
      ok: 0,
      dead: ids.length,
      rows: ids.map((e) => ({ id: e.id, name: e.name, status: 'dead', ok: false, stage: 'home' }))
    };
  };

  const notified = [];
  const alerts = {
    batchDeadThreshold: (total) => Math.max(5, Math.ceil(Number(total || 0) * 0.1)),
    notifyBatchDead: async (payload) => { notified.push(payload); }
  };

  const p = new Patrol({
    configDir: path.join(dir, 'config'),
    rootCtx: { registry: fakeRegistry(entries), gateway: { invalidate() {} }, logger: { info() {}, warn() {} }, alerts },
    conf: { concurrency: 4, autoDisable: false, autoRemove: false },
    recheck: fakeRecheck
  });
  p.state.disabledByPatrol = entries.slice(0, 30).map((e) => e.id);

  const r = await p.runOnce({ board: 'legado' });
  // 稍等旁路告警
  await new Promise((res) => setTimeout(res, 30));

  assert.equal(r.priorityTotal, 30, '优先批条数应单独可读');
  assert.equal(r.total, 120, `分母应为 120，实际 ${r.total}`);
  assert.equal(r.dead, 120);
  // 每个源恰好探一次（优先批 30 + 板块批 90）
  assert.equal(probed.length, 120, `探活次数应为 120，实际 ${probed.length}`);
  assert.equal(new Set(probed).size, 120, '同一源一轮内不得被探两次');
  assert.equal(r.batchInvalid.total, 120);
  assert.equal(r.batchInvalid.threshold, 12, `阈值应为 12（ceil(120*10%)），实际 ${r.batchInvalid.threshold}`);
  assert.equal(r.batchInvalid.newCount, 120);
  assert.equal(r.batchInvalid.failed, 120);
  assert.ok(notified.length >= 1, '应收敛到一次批量失效告警');
  assert.equal(notified[0].total, 120, '告警载荷里的 total 也必须是 120');
  await fs.rm(dir, { recursive: true, force: true });
});

test('唯一死源被优先批复检：顶层 dead 只记一次，阈值按全量算', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-den2-'));
  const entries = [
    { id: 'x', name: 'X', engine: 'legado', enabled: false, reason: 'patrol', by: 'patrol' },
    { id: 'y1', name: 'Y1', engine: 'legado', enabled: true },
    { id: 'y2', name: 'Y2', engine: 'legado', enabled: true }
  ];
  const fakeRecheck = async (_ctx, opts = {}) => {
    const skip = new Set((opts.exclude || []).map(String));
    const pool = entries.filter((e) => !skip.has(e.id));
    const ids = Array.isArray(opts.ids) && opts.ids.length ? pool.filter((e) => opts.ids.includes(e.id)) : pool;
    return {
      total: ids.length,
      ok: 0,
      dead: ids.length,
      rows: ids.map((e) => ({ id: e.id, name: e.name, status: 'dead', ok: false, stage: 'home' }))
    };
  };
  const alerts = { batchDeadThreshold: (n) => Math.max(5, Math.ceil(n * 0.1)), notifyBatchDead: async () => {} };
  const p = new Patrol({
    configDir: path.join(dir, 'config'),
    rootCtx: { registry: fakeRegistry(entries), gateway: { invalidate() {} }, logger: { info() {}, warn() {} }, alerts },
    conf: { concurrency: 2, autoDisable: false, autoRemove: false },
    recheck: fakeRecheck
  });
  p.state.disabledByPatrol = ['x'];

  const r = await p.runOnce({ board: 'legado' });
  assert.equal(r.total, 3, `分母应为 3（优先 1 + 板块 2），实际 ${r.total}`);
  assert.equal(r.dead, 3);
  assert.equal(r.batchInvalid.threshold, 5, '3 源时走最小阈值 5');
  await fs.rm(dir, { recursive: true, force: true });
});
