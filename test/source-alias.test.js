import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SourceRegistry } from '../src/core/registry.js';

test('同名源合并：主源保留，别名不进源池，旧 id 仍能解析；可撤销', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-alias-'));
  const registry = new SourceRegistry({ configDir: dir, persist: true });
  await registry.register({ id: 'keep', name: '同名源', engine: 'legado', mediaType: 'novel', raw: { bookSourceUrl: 'https://a.example', searchUrl: '/s?q=' } });
  await registry.register({ id: 'old', name: '同名源', engine: 'legado', mediaType: 'novel', raw: { bookSourceUrl: 'https://b.example', searchUrl: '/s?q=' } });
  const r = await registry.mergeSources('keep', ['old']);
  assert.deepEqual(r.merged, ['old']);
  assert.deepEqual(registry.list().map((e) => e.id), ['keep']);
  assert.equal(registry.get('old').id, 'keep');
  assert.equal(registry.getRaw('old').enabled, false);
  await registry.unmergeSource('old');
  assert.deepEqual(registry.list().map((e) => e.id).sort(), ['keep', 'old']);
  assert.equal(registry.get('old').id, 'old');
  await fs.rm(dir, { recursive: true, force: true });
});
