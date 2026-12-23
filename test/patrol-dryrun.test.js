import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Patrol } from '../src/patrol/index.js';

function fakeCtx() {
  const entries = [{ id: 'bad', name: '坏源', engine: 'legado', enabled: true }];
  return {
    entries,
    registry: {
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
    },
    gateway: { invalidate: () => {} },
    logger: { info() {}, warn() {} },
    iptv: null
  };
}

test('C3 原生 dryRun：算出会停用的源，但不改 enabled、不进巡检名单', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-patrol-'));
  const ctx = fakeCtx();
  const p = new Patrol({
    configDir: path.join(dir, 'config'),
    rootCtx: ctx,
    conf: { autoDisable: true, autoRemove: true, threshold: 1, concurrency: 1 },
    recheck: async () => ({
      total: 1,
      ok: 0,
      dead: 1,
      rows: [{ id: 'bad', name: '坏源', status: 'dead', ok: false, stage: 'home' }]
    })
  });
  const r = await p.runOnce({ board: 'legado', dryRun: true });
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.disabled.map((x) => x.id), ['bad']);
  assert.equal(ctx.entries[0].enabled, true);
  assert.deepEqual(p.listDisabledByPatrol(), []);
  assert.deepEqual(r.removedList, []);
  await fs.rm(dir, { recursive: true, force: true });
});
