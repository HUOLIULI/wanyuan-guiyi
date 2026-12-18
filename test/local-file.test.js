/**
 * API 的本地文件导入不能变成任意文件读取。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { safeLocalSourceFile } from '../src/core/registry.js';

test('本地源文件：应用目录内的示例文件放行', async () => {
  const real = await safeLocalSourceFile('examples/sources/legado-book.json');
  assert.match(real, /examples[\\/]sources[\\/]legado-book\.json$/);
});

test('本地源文件：应用目录外的文件拒绝，且不读取内容', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-file-'));
  const file = path.join(dir, 'secret.json');
  await fs.writeFile(file, '{"secret":true}');
  try {
    await assert.rejects(() => safeLocalSourceFile(file), /只能放在应用目录|WANYUAN_IMPORT_DIRS/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('本地源文件：不存在的文件给出明确错误', async () => {
  await assert.rejects(() => safeLocalSourceFile('examples/sources/not-there.json'), /不存在/);
});
