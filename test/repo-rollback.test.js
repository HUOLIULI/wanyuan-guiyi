import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepoManager } from '../src/repo/manager.js';

test('同步回滚：恢复同步前候选，并摘掉这次新增的源', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-repo-'));
  const before = {
    version: 1,
    upstreams: [{ id: 'up-1', name: '上游' }],
    candidates: { old: { fp: 'old', name: '旧源', status: 'alive', imported: true } },
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
  const after = {
    version: 1,
    upstreams: [{ id: 'up-1', name: '上游', lastSync: '2026-01-02T00:00:00.000Z' }],
    candidates: {
      old: { fp: 'old', name: '旧源', status: 'alive', imported: true },
      new: { fp: 'new', name: '新源', status: 'alive', imported: true }
    },
    updatedAt: '2026-01-02T00:00:00.000Z'
  };
  await fs.writeFile(path.join(dir, 'repo.json'), JSON.stringify(after));
  await fs.writeFile(path.join(dir, 'repo-journal.snapshot.json'), JSON.stringify(before));
  await fs.writeFile(path.join(dir, 'repo-journal.json'), JSON.stringify({ version: 1, last: { at: '2026-01-02', addedSourceIds: ['src-new'] }, history: [] }));

  const removed = [];
  const registry = {
    list: () => [{ id: 'src-old' }, { id: 'src-new' }],
    get: (id) => (id === 'src-new' ? { id } : null),
    remove: (id) => removed.push(id),
    save: async () => {}
  };
  const mgr = new RepoManager({ configDir: dir, registry, gateway: { invalidate() {} } });
  await mgr.load();
  const r = await mgr.rollbackLastSync();

  assert.equal(r.restored, true);
  assert.equal(r.removedSources, 1);
  assert.deepEqual(removed, ['src-new']);
  assert.deepEqual(Object.keys(mgr.state.candidates), ['old']);
  assert.equal(mgr.journal.last, null);
  assert.equal(mgr.journal.history[0].rolledBackAt ? true : false, true);
  await fs.rm(dir, { recursive: true, force: true });
});
