import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Patrol } from '../src/patrol/index.js';

/**
 * 回归（V56）：lastFailedIds 是「上一轮全部真实失败 id」的去重基线，
 * 不能在 500 条处截断。旧实现写入（runOnce）与加载（load）都 `.slice(-500)`：
 * 520 个源同时失败时，最早的 20 个 id 不落盘；重启或下一轮这些源仍失败时，
 * 会被误判为「新增失效」，冷却过期后可能重复触发批量告警。
 *
 * 本用例用注入式 recheck 构造 520 个确定性失败，不发起任何网络请求。
 */
function registryOf(entries) {
  return {
    list: () => entries,
    get: (id) => entries.find((e) => e.id === id) || null,
    setEnabled: (id, enabled) => {
      const e = entries.find((x) => x.id === id);
      if (e) e.enabled = enabled;
      return e || null;
    },
    patch: () => null,
    remove: () => false,
    save: async () => {}
  };
}

function makeRecheck(entries) {
  return async (_ctx, opts = {}) => {
    const skip = new Set((opts.exclude || []).map(String));
    const ids = entries.filter((e) => !skip.has(e.id)).map((e) => e.id);
    return {
      total: ids.length,
      ok: 0,
      dead: ids.length,
      rows: ids.map((id) => ({
        id,
        name: id,
        engine: 'tvbox-json',
        ok: false,
        status: 'api-degraded',
        error: 'fetch failed (deterministic closed loopback port)'
      }))
    };
  };
}

test('520 源全部失败：lastFailedIds 完整保留 520 个，第二轮新增为 0；重启加载后仍为 520', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-baseline520-'));
  const entries = Array.from({ length: 520 }, (_, i) => {
    const id = `bulk-${String(i + 1).padStart(3, '0')}`;
    return { id, name: id, engine: 'tvbox-json', mediaType: 'video', enabled: true };
  });
  const notified = [];
  const alerts = {
    batchDeadThreshold: (total) => Math.max(5, Math.ceil(Number(total || 0) * 0.1)),
    notifyBatchDead: async (payload) => {
      notified.push(payload);
    }
  };
  const makePatrol = () => new Patrol({
    configDir: path.join(dir, 'cfg'),
    rootCtx: {
      registry: registryOf(entries),
      gateway: { invalidate() {} },
      alerts,
      logger: { info() {}, warn() {} }
    },
    conf: { concurrency: 8, autoDisable: false, autoRemove: false },
    recheck: makeRecheck(entries)
  });

  const first = makePatrol();
  const r1 = await first.runOnce({ board: 'tvbox' });
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(r1.total, 520);
  assert.equal(r1.batchInvalid.threshold, 52);
  assert.equal(r1.batchInvalid.newCount, 520);
  assert.equal(first.state.lastFailedIds.length, 520,
    '写入基线不得在 500 处截断（旧实现为 500）');
  assert.ok(first.state.lastFailedIds.includes('bulk-001'),
    '最早失败的 id 必须保留（旧 slice(-500) 会丢掉前 20 个）');
  assert.ok(first.state.lastFailedIds.includes('bulk-520'));
  assert.equal(notified.length, 1);

  const second = await first.runOnce({ board: 'tvbox' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(second.batchInvalid.newCount, 0, '持续失败的同一批源第二轮不得算新增');
  assert.equal(first.state.lastFailedIds.length, 520);
  assert.equal(notified.length, 1, '去重生效时不得再次告警');

  // 模拟重启：新实例从 <configDir>/../.runtime/patrol.json 加载
  const stateFile = path.join(dir, '.runtime', 'patrol.json');
  const raw = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(raw.lastFailedIds.length, 520, '落盘文件必须是完整 520 个 id');
  assert.ok(raw.lastFailedIds.includes('bulk-001'));

  const restarted = makePatrol();
  await restarted.load();
  assert.equal(restarted.state.lastFailedIds.length, 520,
    '重启加载同样不得截断（旧 load() slice(-500)）');
  assert.ok(restarted.state.lastFailedIds.includes('bulk-001'));

  await fs.rm(dir, { recursive: true, force: true });
});
