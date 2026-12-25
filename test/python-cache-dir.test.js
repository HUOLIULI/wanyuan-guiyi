import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { resolvePythonCacheDir } from '../src/adapters/python/index.js';

/**
 * 回归：Python 源码缓存目录必须跟随 configDir（WANYUAN_CONFIG 隔离运行时不污染包体）。
 * 旧实现写死 path.resolve('config/.cache/python')，用隔离配置启动仍把 .py/.pyc 写进
 * 绿色包内的 config/.cache/python（V54 实测到 12 个 .py + 12 个 .pyc，360K）。
 */

test('默认跟随 configDir', () => {
  const dir = resolvePythonCacheDir({ configDir: '/tmp/wy-x/cfg' });
  assert.equal(dir, path.resolve('/tmp/wy-x/cfg/.cache/python'));
});

test('未给 configDir 时退回相对 config/', () => {
  const dir = resolvePythonCacheDir({});
  assert.equal(dir, path.resolve('config/.cache/python'));
});

test('pythonCacheDir 显式覆盖优先于 configDir', () => {
  const dir = resolvePythonCacheDir({ configDir: '/tmp/wy-x/cfg', pythonCacheDir: '/tmp/other/py' });
  assert.equal(dir, path.resolve('/tmp/other/py'));
});

test('相对 pythonCacheDir 按 cwd 解析（保持旧行为）', () => {
  const dir = resolvePythonCacheDir({ pythonCacheDir: 'tmp-py' });
  assert.equal(dir, path.resolve('tmp-py'));
});
