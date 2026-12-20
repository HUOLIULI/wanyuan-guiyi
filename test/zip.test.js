import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractZip, listZip } from '../src/core/zip.js';
import { makeZip } from './fixtures/zip-writer.js';

test('ZIP：解包 stored/deflate 文件并校验 CRC', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-zip-'));
  const zip = makeZip([
    { name: 'wanyuan/package.json', data: '{"version":"1.0.1"}\n' },
    { name: 'wanyuan/src/index.js', data: 'console.log("ok")\n' }
  ]);
  assert.equal(listZip(zip).length, 2);
  const out = await extractZip(zip, path.join(dir, 'out'));
  assert.equal(out.files.length, 2);
  assert.equal(await fs.readFile(path.join(dir, 'out/wanyuan/package.json'), 'utf8'), '{"version":"1.0.1"}\n');
  await fs.rm(dir, { recursive: true, force: true });
});

test('ZIP：拒绝 ../ 路径与损坏的 CRC', async () => {
  const badPath = makeZip([{ name: '../evil.js', data: 'x' }]);
  await assert.rejects(() => extractZip(badPath, path.join(os.tmpdir(), 'wy-zip-bad')), /不安全路径|路径越界/);

  const zip = makeZip([{ name: 'a.txt', data: 'hello' }]);
  zip[30 + 'a.txt'.length] ^= 0xff;
  await assert.rejects(() => extractZip(zip, path.join(os.tmpdir(), 'wy-zip-crc')), /CRC|解压失败/);
});
