import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadHealth } from '../src/server/health.js';

test('体检缓存返回副本，调用方改行不会污染下一次读取', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-health-'));
  const file = path.join(dir, 'health.json');
  await fs.writeFile(file, JSON.stringify({ at: 1, sources: { a: { id: 'a', ok: true } } }));
  const ctx = { configDir: dir, registry: { list: () => [{ id: 'a' }] } };
  try {
    const first = await loadHealth(ctx);
    assert.equal(first.sources.a.ok, true);
    first.sources.a.ok = false;
    first.sources.b = { id: 'b', ok: false };
    const second = await loadHealth(ctx);
    assert.equal(second.sources.a.ok, true, '缓存行不能被上一次调用改坏');
    assert.equal(second.sources.b, undefined, '新增行不能混进缓存');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
