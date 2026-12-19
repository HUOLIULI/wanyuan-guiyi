import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ensureExecutable } from '../src/kernel/exec-bin.js';

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wy-exec-test-'));
}

test('ensureExecutable 原地补执行位', async () => {
  const dir = await tempDir();
  try {
    const src = path.join(dir, 'demo-bin');
    await fs.writeFile(src, '#!/bin/sh\nexit 0\n');
    await fs.chmod(src, 0o644);
    const got = await ensureExecutable(src, { dataDir: path.join(dir, 'data') });
    assert.equal(got, src);
    const st = await fs.stat(src);
    assert.ok(st.mode & 0o111, '源文件应补上执行位');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('ensureExecutable 在 noexec/forceCopy 时复制到可执行目录', async () => {
  const dir = await tempDir();
  const execDir = path.join(dir, 'exec');
  const old = process.env.WANYUAN_EXEC_DIR;
  process.env.WANYUAN_EXEC_DIR = execDir;
  try {
    const src = path.join(dir, 'demo-bin');
    await fs.writeFile(src, '#!/bin/sh\nexit 0\n');
    await fs.chmod(src, 0o644);
    const got = await ensureExecutable(src, { dataDir: path.join(dir, 'data'), forceCopy: true });
    assert.ok(got.startsWith(execDir), '应复制到指定可执行目录');
    assert.notEqual(got, src);
    assert.equal(await fs.readFile(got, 'utf8'), '#!/bin/sh\nexit 0\n');
    const st = await fs.stat(got);
    assert.ok(st.mode & 0o111, '副本应带执行位');
  } finally {
    if (old === undefined) delete process.env.WANYUAN_EXEC_DIR;
    else process.env.WANYUAN_EXEC_DIR = old;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
