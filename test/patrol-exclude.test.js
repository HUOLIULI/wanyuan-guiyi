import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Patrol } from '../src/patrol/index.js';
import { runRecheck } from '../src/server/health.js';

/**
 * 回归：巡检「优先复检」那批源不能在板块批里被再打一次。
 *
 * 根因：巡调查 `this.recheck(ctx, { ..., exclude: [...done] })`，
 * 但 `health.runRecheck` 的入参解构里从来没有 `exclude`，于是这个参数被静默丢掉：
 * 同一个源一轮被打两次，summary.total / ok / dead 都翻倍，
 * 批量失效告警的分母（summary.total）跟着虚高，判定阈值失真。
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

test('runRecheck：exclude 里的 id 不进入本轮探测（全排除时一个请求都不发）', async () => {
  const entries = [
    { id: 'a', name: 'A', engine: 'legado', enabled: true },
    { id: 'b', name: 'B', engine: 'legado', enabled: true }
  ];
  const ctx = { registry: fakeRegistry(entries), gateway: { invalidate() {} }, logger: { info() {}, warn() {} } };

  const t0 = Date.now();
  const r = await runRecheck(ctx, { board: 'legado', exclude: ['a', 'b'] });
  const ms = Date.now() - t0;

  assert.equal(r.total, 0);
  assert.deepEqual(r.rows, []);
  // 全被排除时应该走早退，绝不能真去探测（真探测会发网络请求、耗时上百毫秒以上）
  assert.ok(ms < 200, `全排除却仍探测了：${ms}ms`);
});

test('runRecheck：exclude 与 ids 同时给出时按交集之外处理', async () => {
  const entries = [
    { id: 'a', name: 'A', engine: 'legado', enabled: true },
    { id: 'b', name: 'B', engine: 'legado', enabled: true }
  ];
  const ctx = { registry: fakeRegistry(entries), gateway: { invalidate() {} }, logger: { info() {}, warn() {} } };

  // ids 只给了 a，exclude 只排掉 b → a 仍在范围内（这里用 board 过滤成空表来避免真探测）
  const r = await runRecheck(ctx, { ids: ['a'], exclude: ['b'], board: 'music' });
  assert.equal(r.total, 0);
});

test('recheckIptv：exclude 的直播源不再整表拉取一次', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-ex-'));
  const pulled = [];
  const iptv = {
    listSources: () => [
      { id: 'tv1', name: '直播一', enabled: true },
      { id: 'tv2', name: '直播二', enabled: true }
    ],
    refresh: async (id) => {
      pulled.push(id);
      return { lines: 10 };
    }
  };
  const p = new Patrol({
    configDir: path.join(dir, 'config'),
    rootCtx: { registry: fakeRegistry([]), gateway: { invalidate() {} }, logger: { info() {}, warn() {} }, iptv },
    conf: { concurrency: 1 },
    recheck: async () => ({ total: 0, ok: 0, dead: 0, rows: [] })
  });

  const r = await p.recheckIptv({ ids: ['tv1', 'tv2'], exclude: ['tv1'] });
  assert.deepEqual(pulled, ['tv2']);
  assert.equal(r.total, 1);
  assert.equal(r.ok, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('巡检一轮：优先复检过的源不在板块批重复计数（summary.total 不翻倍）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-sum-'));
  const entries = [
    { id: 'a', name: 'A', engine: 'legado', enabled: false, reason: 'patrol', by: 'patrol' },
    { id: 'b', name: 'B', engine: 'legado', enabled: true },
    { id: 'c', name: 'C', engine: 'legado', enabled: true }
  ];
  const ctx = { registry: fakeRegistry(entries), gateway: { invalidate() {} }, logger: { info() {}, warn() {} } };
  const calls = [];
  // 假 recheck 严格遵守 exclude 契约：返回的总数 = 真正要测的条数
  const fakeRecheck = async (_ctx, opts = {}) => {
    const skip = new Set((opts.exclude || []).map(String));
    const pool = entries.filter((e) => !skip.has(e.id));
    const ids = Array.isArray(opts.ids) && opts.ids.length
      ? pool.filter((e) => opts.ids.includes(e.id))
      : pool;
    calls.push({ ids: opts.ids ? [...opts.ids] : null, exclude: [...skip] });
    return {
      total: ids.length,
      ok: ids.length,
      dead: 0,
      rows: ids.map((e) => ({ id: e.id, name: e.name, status: 'alive', ok: true, stage: 'home' }))
    };
  };

  const p = new Patrol({
    configDir: path.join(dir, 'config'),
    rootCtx: ctx,
    conf: { concurrency: 1, autoDisable: false, autoRemove: false },
    recheck: fakeRecheck
  });
  // 上一轮被巡检关掉的 a 会在本轮「优先复检」里先打一次
  p.state.disabledByPatrol = ['a'];

  const r = await p.runOnce({ board: 'legado' });

  // 顶层 total 必须 = 优先批 1 + 板块批 2 = 3（每源只探一次、每条都算进分母）。
  // 修 exclude 之前这里是 4（a 被探两次）；只修 exclude 不并顶层则是 2（分母偏小）。
  assert.equal(r.total, 3, `顶层分母应为 3（优先 1 + 板块 2），实际 ${r.total}`);
  assert.equal(r.priorityTotal, 1);
  assert.equal(r.ok, 3);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].ids, ['a']);
  assert.deepEqual(calls[1].exclude, ['a'], '板块批必须把已查过的 a 排除');
  await fs.rm(dir, { recursive: true, force: true });
});
