import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureMusicSource, parseSourceMeta, validateSourceScript } from '../src/server/music-bootstrap.js';

const MINI_SOURCE = `
/** @name 测试音源 @version 1.0.0 @author test */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, () => 'ok');
send(EVENT_NAMES.inited, { status: true, sources: {} });
`;

test('音乐开箱：没有音源时按 id 补齐随包源，已有源时不覆盖', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-music-'));
  await fs.mkdir(path.join(root, 'vendor/projects/lx-music-sync-server/data/users/source'), { recursive: true });
  await fs.writeFile(path.join(root, 'vendor/projects/lx-music-sync-server/data/迁移标记'), 'old\n');
  await fs.mkdir(path.join(root, 'apps/builtin/music/source'), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/念心音源.js'), MINI_SOURCE);
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/星澜聚合音源.js'), MINI_SOURCE.replace('测试音源', '星澜聚合音源'));

  const first = await ensureMusicSource({ root });
  assert.equal(first.installed.length, 2);
  const dir = path.join(root, 'data/modules/music/lx/users/source/wanyuan');
  assert.match(await fs.readFile(path.join(dir, '念心音源.js'), 'utf8'), /测试音源/);
  assert.equal(await fs.readFile(path.join(root, 'data/modules/music/lx/迁移标记'), 'utf8'), 'old\n');
  const list = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8'));
  assert.equal(list.length, 2);
  assert.equal(list.every((x) => x.enabled === true), true);
  assert.deepEqual(list.find((x) => x.id === '念心音源.js').supportedSources, ['kg', 'tx', 'wy', 'kw', 'mg']);

  // 用户主动停用其中一个、并改了一个字段，第二次启动必须保留。
  list[0].enabled = false;
  list[0].note = 'mine';
  await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify(list, null, 2));
  const second = await ensureMusicSource({ root });
  assert.equal(second.installed.length, 0);
  assert.equal(second.reason, 'exists');
  const after = JSON.parse(await fs.readFile(path.join(dir, 'sources.json'), 'utf8'));
  assert.equal(after[0].enabled, false);
  assert.equal(after[0].note, 'mine');
  await fs.rm(root, { recursive: true, force: true });
});

test('音源元信息与语法校验：能读版本，拒绝非 LX 脚本', () => {
  const meta = parseSourceMeta('/** @name 甲 @version v2.3.4 @author 乙 */');
  assert.equal(meta.name, '甲');
  assert.equal(meta.version, '2.3.4');
  const block = parseSourceMeta(`/*!\n * @name 星澜聚合音源 (StellarWave)\n * @description 融合版\n * @version v4.0.1\n * @author 星澜团队\n * @homepage https://example.test/x\n * @license MIT\n */`);
  assert.equal(block.name, '星澜聚合音源 (StellarWave)');
  assert.equal(block.version, '4.0.1');
  assert.equal(block.author, '星澜团队');
  assert.equal(block.license, 'MIT');
  assert.equal(validateSourceScript(MINI_SOURCE), true);
  assert.throws(() => validateSourceScript('console.log(1)'), /globalThis\.lx/);
});
