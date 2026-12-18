import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureMusicSource } from '../src/server/music-bootstrap.js';

test('音乐开箱：没有音源时补内置源，已有源时不覆盖', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-music-'));
  await fs.mkdir(path.join(root, 'vendor/projects/lx-music-sync-server/data/users/source'), { recursive: true });
  await fs.writeFile(path.join(root, 'vendor/projects/lx-music-sync-server/data/迁移标记'), 'old\n');
  await fs.mkdir(path.join(root, 'apps/builtin/music/source'), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/念心音源.js'), '// source\n');

  const first = await ensureMusicSource({ root });
  assert.equal(first.installed, true);
  const dir = path.join(root, 'data/modules/music/lx/users/source/wanyuan');
  assert.equal(await fs.readFile(path.join(dir, '念心音源.js'), 'utf8'), '// source\n');
  assert.equal(await fs.readFile(path.join(root, 'data/modules/music/lx/迁移标记'), 'utf8'), 'old\n');
  const list = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8'));
  assert.equal(list.length, 1);
  assert.equal(list[0].enabled, true);
  assert.deepEqual(list[0].supportedSources, ['kg', 'tx', 'wy', 'kw', 'mg']);

  const second = await ensureMusicSource({ root });
  assert.equal(second.installed, false);
  assert.equal(second.reason, 'exists');
  await fs.rm(root, { recursive: true, force: true });
});
