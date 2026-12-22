import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ensureExecutable, binaryArch, binaryCandidates, isNoExecPath, resolveExecutable } from '../src/kernel/exec-bin.js';

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wy-exec-test-'));
}

function elf(machine) {
  const buf = Buffer.alloc(20);
  buf[0] = 0x7f;
  buf.write('ELF', 1, 'ascii');
  buf[4] = 2;
  buf[5] = 1;
  buf.writeUInt16LE(2, 16);
  buf.writeUInt16LE(machine, 18);
  return buf;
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

test('Android noexec 路径能被识别，普通目录不误判', () => {
  assert.equal(isNoExecPath('/storage/emulated/0/dsplayer/server/node/wanyuan'), true);
  assert.equal(isNoExecPath('/sdcard/dsplayer/server/node'), true);
  assert.equal(isNoExecPath('/mnt/media_rw/xxx'), true);
  assert.equal(isNoExecPath('/home/user/wanyuan'), false);
});

test('二进制架构：arm64 优先选 *-arm64 并跳过 x64 文件', async () => {
  const dir = await tempDir();
  const old = process.env.WANYUAN_EXEC_DIR;
  process.env.WANYUAN_EXEC_DIR = path.join(dir, 'exec');
  try {
    const x64 = path.join(dir, 'music-dl');
    const arm64 = path.join(dir, 'music-dl-arm64');
    await fs.writeFile(x64, elf(62));
    await fs.writeFile(arm64, elf(183));
    assert.equal(await binaryArch(x64), 'x64');
    assert.equal(await binaryArch(arm64), 'arm64');
    assert.deepEqual(binaryCandidates('music-dl', 'arm64'), ['music-dl-arm64', 'music-dl']);

    const got = await resolveExecutable(x64, { arch: 'arm64', dataDir: path.join(dir, 'data'), forceCopy: true });
    assert.ok(got.path, got.reason);
    assert.equal(path.basename(got.candidate), 'music-dl-arm64');
    assert.equal(await binaryArch(got.path), 'arm64');
  } finally {
    if (old === undefined) delete process.env.WANYUAN_EXEC_DIR;
    else process.env.WANYUAN_EXEC_DIR = old;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('二进制架构：只有 x64 时 arm64 给出可读错误而不是硬启动', async () => {
  const dir = await tempDir();
  try {
    const x64 = path.join(dir, 'hongguo');
    await fs.writeFile(x64, elf(62));
    const got = await resolveExecutable(x64, { arch: 'arm64', dataDir: path.join(dir, 'data') });
    assert.equal(got.path, '');
    assert.equal(got.mismatch, true);
    assert.match(got.reason, /架构不匹配/);
    assert.match(got.reason, /hongguo-arm64/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
