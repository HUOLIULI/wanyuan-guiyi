import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AccessLog, normalizeAccessPath } from '../src/server/access-log.js';
import { sourceIdOfPath } from '../src/server/app.js';

test('访问日志折叠密钥路径、不记查询串', () => {
  assert.equal(normalizeAccessPath('/t4/secret-token?x=1'), '/t4/:key');
  assert.equal(normalizeAccessPath('/api/secret-token/search?wd=abc'), '/api/:key/search');
  assert.equal(normalizeAccessPath('/api/v1/t4/secret-token'), '/api/v1/t4/:key');
  assert.equal(normalizeAccessPath('/proxy/abc/1.m3u8'), '/proxy/:key');
  assert.equal(normalizeAccessPath('/t4.json?token=secret'), '/t4.json');
  // 带令牌的单源出口：source key 段也要折掉，否则日志里能直接拿去复拉那一份配置。
  assert.equal(normalizeAccessPath('/t4/secret-token/8932135798'), '/t4/:key/:src');
  assert.equal(normalizeAccessPath('/api/v1/t4/secret-token/8932135798'), '/api/v1/t4/:key/:src');
});

test('出口路径按源归因，不把 token 段当源', () => {
  const registry = {
    list: () => [{ id: 'abc123', name: '我的源', enabled: true, mediaType: 'video' }]
  };
  assert.equal(sourceIdOfPath(registry, '/t4/abc123'), 'abc123');
  assert.equal(sourceIdOfPath(registry, '/t4/token-value/abc123'), 'abc123');
  assert.equal(sourceIdOfPath(registry, '/api/abc123/search'), 'abc123');
  assert.equal(sourceIdOfPath(registry, '/novel/token-value/abc123'), 'abc123');
  assert.equal(sourceIdOfPath(registry, '/api/v1/health'), '');
  assert.equal(sourceIdOfPath(registry, '/t4.json'), '');
});

test('访问日志统计与 JSONL 落盘', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-access-'));
  const file = path.join(dir, 'access.jsonl');
  const log = new AccessLog({ file });
  try {
    log.record({ method: 'GET', path: '/t4.json?token=secret', status: 200, ms: 3 });
    log.record({ method: 'HEAD', path: '/t4/secret-token', status: 200, ms: 1, source: 'src-1' });
    log.record({ method: 'GET', path: '/api/v1/ping', status: 500, ms: 9 });
    const stats = log.stats();
    assert.equal(stats.total, 3);
    assert.equal(stats.byStatus['200'], 2);
    assert.equal(stats.byStatus['500'], 1);
    assert.deepEqual(stats.topRoutes.map((r) => r.path), ['/t4.json', '/t4/:key', '/api/v1/ping']);
    assert.deepEqual(stats.topSources, [{ id: 'src-1', count: 1 }]);
    await log.flush();
    const raw = await fs.readFile(file, 'utf8');
    assert.equal(raw.includes('secret'), false);
    assert.equal(raw.includes('"source":"src-1"'), true);
    assert.equal(raw.split('\n').filter(Boolean).length, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('访问历史按天聚合最近 7 天，失败率与源排行可读', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-access-history-'));
  const file = path.join(dir, 'access.jsonl');
  const now = Date.now();
  const rows = [
    { at: now - 1000, method: 'GET', path: '/t4.json', status: 200, ms: 2 },
    { at: now - 26 * 3600_000, method: 'GET', path: '/t4.json', status: 500, ms: 9, source: 'src-1' },
    { at: now - 8 * 86_400_000, method: 'GET', path: '/old', status: 200, ms: 1 }
  ];
  await fs.writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  try {
    const log = new AccessLog({ file });
    const h = await log.history({ days: 7, now });
    assert.equal(h.days, 7);
    assert.equal(h.series.length, 7);
    assert.equal(h.total, 2, '只统计最近 7 天；8 天前的记录不计入');
    assert.equal(h.failed, 1);
    assert.equal(h.series.at(-1).total, 1);
    assert.equal(h.series.at(-1).failed, 0);
    assert.deepEqual(h.topSources, [{ id: 'src-1', count: 1 }]);
    const h2 = await log.history({ days: 30, now });
    assert.equal(h2.total, 3);
    assert.equal(h2.failed, 1);
    assert.equal(h2.failRate, 33.3);
    assert.deepEqual(h2.topSources, [{ id: 'src-1', count: 1 }]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('按源聚合访问：成功率、平均延迟、最大连续失败', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-access-source-'));
  const file = path.join(dir, 'access.jsonl');
  const now = Date.now();
  const rows = [
    { at: now - 5000, method: 'GET', path: '/t4/:key', status: 200, ms: 100, source: 'src-1' },
    { at: now - 4000, method: 'GET', path: '/t4/:key', status: 500, ms: 300, source: 'src-1' },
    { at: now - 3000, method: 'GET', path: '/t4/:key', status: 502, ms: 500, source: 'src-1' },
    { at: now - 2000, method: 'GET', path: '/t4/:key', status: 200, ms: 200, source: 'src-1' },
    { at: now - 1000, method: 'GET', path: '/t4/:key', status: 200, ms: 900, source: 'src-2' },
    { at: now - 9 * 86_400_000, method: 'GET', path: '/t4/:key', status: 200, ms: 1, source: 'src-old' }
  ];
  await fs.writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  try {
    const log = new AccessLog({ file });
    const s = await log.sourceStats({ days: 7, now });
    assert.equal(s.totalSources, 2);
    const one = s.sources.find((x) => x.id === 'src-1');
    assert.equal(one.total, 4);
    assert.equal(one.failed, 2);
    assert.equal(one.successRate, 50);
    assert.equal(one.avgMs, 275);
    assert.equal(one.maxFailStreak, 2);
    const two = s.sources.find((x) => x.id === 'src-2');
    assert.equal(two.total, 1);
    assert.equal(two.maxFailStreak, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
