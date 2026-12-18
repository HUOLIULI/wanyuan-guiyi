import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { normalizeRepoConfig } from '../src/kernel/repo.js';
import { planTreeUpdate, planMirrorUpdate, extractTarGz, hashTree, hashMappedTree, isIgnored } from '../src/kernel/upstream.js';

function tarHeader(name, size, mode = 0o644, type = '0') {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write(mode.toString(8).padStart(7, '0'), 100, 8, 'ascii');
  h.write('0000000', 108, 8, 'ascii');
  h.write('0000000', 116, 8, 'ascii');
  h.write(size.toString(8).padStart(11, '0'), 124, 12, 'ascii');
  h.write('00000000000', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  return h;
}

function makeTar(entries) {
  const chunks = [];
  for (const [name, content] of entries) {
    const body = Buffer.from(content);
    chunks.push(tarHeader(name, body.length), body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('repo 配置：接受字符串、git+ 前缀、package repository 对象并清掉井号', () => {
  assert.equal(normalizeRepoConfig('https://github.com/a/b').owner, 'a');
  const fromPkg = normalizeRepoConfig({ type: 'git', url: 'git+https://github.com/XCQ0607/lxserver.git#readme' });
  assert.equal(fromPkg.url, 'https://github.com/XCQ0607/lxserver');
  assert.equal(fromPkg.owner, 'XCQ0607');
  assert.equal(fromPkg.branch, 'main');
  assert.equal(fromPkg.autoApply, false);
  assert.equal(normalizeRepoConfig({ url: 'https://github.com/a/b', autoApply: true }).autoApply, true);
  assert.throws(() => normalizeRepoConfig({ url: 'https://github.com/a/b', subdir: '../etc' }), /子目录/);
});

test('repo 配置：支持多路径映射与源库镜像', () => {
  const repo = normalizeRepoConfig({
    url: 'https://github.com/twobirdsfly/Hentai-Park',
    branch: 'main',
    mirror: true,
    paths: [
      { from: 'assets/sources', to: 'plugin/sources' },
      { from: 'assets/runtime/park_runtime.js', to: 'plugin/runtime/park_runtime.js' }
    ]
  });
  assert.equal(repo.mirror, true);
  assert.deepEqual(repo.paths, [
    { from: 'assets/sources', to: 'plugin/sources' },
    { from: 'assets/runtime/park_runtime.js', to: 'plugin/runtime/park_runtime.js' }
  ]);
  assert.throws(() => normalizeRepoConfig({ url: 'https://github.com/a/b', paths: [{ from: '../x', to: 'y' }] }), /子目录/);
  assert.throws(() => normalizeRepoConfig({ url: 'https://github.com/a/b', paths: [{ from: 'x' }] }), /from\/to/);
});

test('路径映射：目录展开、单文件落点正确', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-map-'));
  try {
    await fs.mkdir(path.join(dir, 'assets', 'sources'), { recursive: true });
    await fs.mkdir(path.join(dir, 'assets', 'runtime'), { recursive: true });
    await fs.writeFile(path.join(dir, 'assets', 'sources', 'a.js'), 'a');
    await fs.writeFile(path.join(dir, 'assets', 'sources', 'index.json'), '{}');
    await fs.writeFile(path.join(dir, 'assets', 'runtime', 'park_runtime.js'), 'r');
    const tree = await hashMappedTree(dir, [
      { from: 'assets/sources', to: 'plugin/sources' },
      { from: 'assets/runtime/park_runtime.js', to: 'plugin/runtime/park_runtime.js' }
    ]);
    assert.deepEqual(Object.keys(tree).sort(), [
      'plugin/runtime/park_runtime.js',
      'plugin/sources/a.js',
      'plugin/sources/index.json'
    ]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('源库镜像：上游为准，覆盖本地改动但保留本地新增', () => {
  const plan = planMirrorUpdate({
    baseline: { 'plugin/sources/a.js': '1', 'plugin/sources/gone.js': '1' },
    local: { 'plugin/sources/a.js': 'local', 'plugin/sources/gone.js': '1', 'plugin/sources/mine.js': 'x' },
    incoming: { 'plugin/sources/a.js': '2', 'plugin/sources/new.js': '1' }
  });
  assert.deepEqual(plan.update, ['plugin/sources/a.js']);
  assert.deepEqual(plan.add, ['plugin/sources/new.js']);
  assert.deepEqual(plan.delete, ['plugin/sources/gone.js']);
  assert.deepEqual(plan.conflict, []);
});

test('上游对比：只替换本地没改过的文件', () => {
  const plan = planTreeUpdate({
    baseline: { 'a.js': '1', 'b.js': '1', 'gone.js': '1', 'keep.js': '1' },
    local: { 'a.js': '1', 'b.js': 'local', 'gone.js': '1', 'keep.js': '1' },
    incoming: { 'a.js': '2', 'b.js': '2', 'keep.js': '1', 'new.js': '1' }
  });
  assert.deepEqual(plan.update, ['a.js']);
  assert.deepEqual(plan.add, ['new.js']);
  assert.deepEqual(plan.delete, ['gone.js']);
  assert.deepEqual(plan.conflict.map((c) => c.path), ['b.js']);
  assert.equal(plan.unchanged, 1);
});

test('上游对比：本地删过的文件不会被上游重新塞回来', () => {
  const plan = planTreeUpdate({
    baseline: { 'a.js': '1' },
    local: {},
    incoming: { 'a.js': '2' }
  });
  assert.deepEqual(plan.add, []);
  assert.deepEqual(plan.conflict.map((c) => c.reason), ['本地已删除，上游仍存在']);
});

test('上游对比：上游删除但本地改过时保留本地', () => {
  const plan = planTreeUpdate({
    baseline: { 'a.js': '1' },
    local: { 'a.js': 'local' },
    incoming: {}
  });
  assert.deepEqual(plan.delete, []);
  assert.equal(plan.conflict[0].path, 'a.js');
});

test('上游对比：本地新增且上游同路径时算冲突', () => {
  const plan = planTreeUpdate({
    baseline: {},
    local: { 'a.js': 'local' },
    incoming: { 'a.js': 'up' }
  });
  assert.deepEqual(plan.add, []);
  assert.equal(plan.conflict[0].reason, '本地与上游都改过');
});

test('忽略规则：运行数据、依赖、日志不参与对比', () => {
  assert.equal(isIgnored('node_modules/x.js', ['node_modules']), true);
  assert.equal(isIgnored('data/users.json', ['data']), true);
  assert.equal(isIgnored('cache/a/b', ['cache']), true);
  assert.equal(isIgnored('src/index.js', ['node_modules', 'data']), false);
});

test('tar.gz：剥掉仓库根目录并落盘文件', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-tar-'));
  try {
    const gz = makeTar([
      ['owner-repo-sha/package.json', '{"name":"x"}'],
      ['owner-repo-sha/src/index.js', 'hello']
    ]);
    await extractTarGz(gz, dir, { stripFirst: true });
    assert.equal(await fs.readFile(path.join(dir, 'package.json'), 'utf8'), '{"name":"x"}');
    assert.equal(await fs.readFile(path.join(dir, 'src/index.js'), 'utf8'), 'hello');
    const tree = await hashTree(dir, { ignore: [] });
    assert.deepEqual(Object.keys(tree).sort(), ['package.json', 'src/index.js']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('tar.gz：拒绝跳出目标目录的路径', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-tar-'));
  try {
    const gz = makeTar([['owner-repo-sha/../../evil.js', 'x']]);
    await assert.rejects(() => extractTarGz(gz, dir, { stripFirst: true }), /不安全路径/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
