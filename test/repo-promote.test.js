import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepoManager } from '../src/repo/manager.js';

test('候选默认观察 2 轮，手动入库后标记 promoted', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-repo-promote-'));
  const candidate = {
    fp: 'fp1',
    endpointFp: 'ep1',
    endpoint: 'https://example.com',
    upstreamId: 'u1',
    name: '候选源',
    engine: 'legado',
    mediaType: 'novel',
    group: '仓库',
    status: 'alive',
    streak: 1,
    promotion: 'watching',
    imported: false,
    sourceId: '',
    firstSeen: new Date().toISOString(),
    lastSeen: new Date().toISOString(),
    entry: { name: '候选源', engine: 'legado', mediaType: 'novel', url: 'https://example.com', raw: { bookSourceUrl: 'https://example.com' } }
  };
  await fs.writeFile(path.join(dir, 'repo.json'), JSON.stringify({ version: 1, upstreams: [], candidates: { fp1: candidate }, updatedAt: '' }));
  const registry = {
    get: () => null,
    list: () => [],
    register: async (entry) => ({ ...entry, id: entry.id }),
    save: async () => {}
  };
  try {
    const repo = new RepoManager({ configDir: dir, registry, config: { repo: {} } });
    await repo.load();
    assert.equal(repo.promoteAfter, 2);
    assert.equal(repo.stats().watching, 1);
    const id = await repo.importCandidate('fp1');
    assert.ok(id);
    const rec = repo.state.candidates.fp1;
    assert.equal(rec.imported, true);
    assert.equal(rec.promotion, 'promoted');
    assert.equal(rec.streak, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
