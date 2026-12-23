import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { probeVerdict } from '../src/server/health/search.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const APP = path.join(ROOT, 'src/server/admin/app');

function loadShared() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(APP, '00-shared.js'), 'utf8'), sandbox);
  return sandbox;
}

test('单源测试判定：直接读服务端 status/health 契约，slow 算可用', () => {
  const { __wyTestVerdict: verdict } = loadShared();

  assert.equal(verdict({ status: 'alive', ms: 12 }).ok, true);
  assert.equal(verdict({ status: 'alive' }).label, '可用');
  // 服务端 probeVerdict 把 slow 归为可用但降级；前端不能把它报成“有问题”
  assert.equal(verdict({ status: 'slow', health: { ok: true, degraded: true } }).ok, true);
  assert.equal(verdict({ status: 'slow', health: { ok: true, degraded: true } }).label, '可用但偏慢');
  assert.equal(verdict({ status: 'empty' }).ok, false);
  assert.equal(verdict({ status: 'empty' }).label, '能连上但搜不到');
  assert.equal(verdict({ status: 'timeout' }).label, '有问题');
  assert.equal(verdict({ status: 'dead' }).label, '有问题');
  // 服务端顶层没有 ok 是当前契约；health.ok 是同一份判定，前端两者都认
  assert.equal(verdict({ status: 'alive', health: { ok: true } }).ok, true);
  assert.equal(verdict({}).ok, false);
});

test('两个测试调用点共用同一谓词，全仓不再有第二份 status 白名单', () => {
  const files = ['20-sources.js', '25-pool-30-actions.js', '30-tvbox.js'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(APP, f), 'utf8');
    assert.match(src, /__wyTestVerdict\(r\)/, `${f} 没有走共享判定`);
    assert.doesNotMatch(src, /r\.status\s*===\s*['"]alive['"]/, `${f} 仍有第二份 status 白名单`);
    assert.doesNotMatch(src, /r\.ok\s*\?\s*['"]可用['"]/, `${f} 仍直接读 r.ok`);
  }
  // 共享谓词只允许定义一次
  const defs = fs.readdirSync(APP)
    .filter((n) => n.endsWith('.js'))
    .filter((n) => /function\s+testVerdict\s*\(/.test(fs.readFileSync(path.join(APP, n), 'utf8')));
  assert.deepEqual(defs, ['00-shared.js']);
});

test('批量结果摘要：成功/失败/缺失/跳过逐条可读，失败明细不吞', () => {
  const { __wyBulkSummary: summary } = loadShared();
  const r = summary({
    updated: 97,
    ok: new Array(97).fill('x'),
    failed: [{ id: 'reg:bad1', error: '上游 503' }, { id: 'reg:bad2', error: '源不存在' }],
    missing: ['reg:nope'],
    skipped: ['live:x']
  }, '停用', 101);

  assert.equal(r.updated, 97);
  assert.equal(r.failed.length, 2);
  assert.match(r.text, /已停用 97\/101 条/);
  assert.match(r.text, /失败 2 条/);
  assert.match(r.text, /缺失 1 条/);
  assert.match(r.text, /跳过 1 条/);
  assert.match(r.detail, /reg:bad1：上游 503/);
  assert.match(r.detail, /reg:bad2：源不存在/);
});

test('源池批量动作不再只 toast 选中数，失败明细有落点', () => {
  const src = fs.readFileSync(path.join(APP, '25-pool-30-actions.js'), 'utf8');
  assert.match(src, /__wyBulkSummary\(r, noun \|\| '更新', keys\.length\)/);
  assert.match(src, /renderPoolBulkResult\(view\)/);
  assert.doesNotMatch(src, /toast\(msg \|\| \('已执行：更新 '/);
  const page = fs.readFileSync(path.join(ROOT, 'src/server/admin/page.html'), 'utf8');
  assert.match(page, /id="poolBulkResult"/);
});


test('C4 服务端单源测试补顶层 ok：AI/非 AI 两分支与 probeVerdict 同口径', () => {
  assert.equal(probeVerdict('alive').ok, true);
  assert.equal(probeVerdict('slow').ok, true);
  assert.equal(probeVerdict('empty').ok, false);
  assert.equal(probeVerdict('dead').ok, false);
  const src = fs.readFileSync(path.join(ROOT, 'src/server/routes/sources.js'), 'utf8');
  const hits = [...src.matchAll(/const ok = health\?\.ok === true \|\| probeVerdict\(report\.status\)\.ok;/g)];
  assert.equal(hits.length, 2, 'AI 分支与非 AI 分支必须同一口径');
  assert.match(src, /return \{ \.\.\.report, ok, health \}/);
});
