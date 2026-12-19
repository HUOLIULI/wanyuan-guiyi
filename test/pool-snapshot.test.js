import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPool } from '../src/server/pool.js';

test('源池快照是接入页计数的唯一口径', async () => {
  const ctx = {
    config: {},
    registry: {
      list: () => [
        { id: 'book-1', name: '书源', engine: 'legado', mediaType: 'novel', enabled: true, channel: 'pure', raw: {} },
        { id: 'film-1', name: '影视源', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
        { id: 'adult-1', name: '圣人源', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'adult', raw: {} }
      ]
    },
    iptv: null,
    catvod: null,
    ai: null
  };
  const out = await buildPool(ctx);
  assert.equal(out.stats.total, 3);
  assert.equal(out.stats.registry, 3);
  assert.equal(out.stats.registryPure, 2);
  assert.equal(out.stats.registryAdult, 1);
  // 没有体检证据就不能算可信；成人源也不能混进纯净出口的未可信数。
  assert.equal(out.stats.trusted, 0);
  assert.equal(out.stats.registryPureUntrusted, 2);
  assert.equal(out.stats.registryPureUntrusted + out.stats.trusted, out.stats.registryPure);
});

test('Web 源入口复用 /app/?source= 并带当前 token', async () => {
  const { webSourceOf } = await import('../src/server/pool.js');
  const out = webSourceOf(
    { id: '书源 1', name: '山海', mediaType: 'novel', engine: 'legado' },
    'http://127.0.0.1:7788',
    'wy-test'
  );
  assert.equal(out.ok, true);
  assert.equal(out.type, 3);
  assert.equal(out.name, '山海');
  assert.match(out.api, /^http:\/\/127\.0\.0\.1:7788\/app\/\?source=/);
  assert.match(out.api, /token=wy-test$/);
  assert.ok(out.api.includes(encodeURIComponent('书源 1')));
});
