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


test('源池带来源模块/源包身份，模块停了要标未运行', async () => {
  const modules = {
    get(id) {
      if (id === 'jdd') {
        return { statusInfo: () => ({ id, name: '聚多多', kind: 'service', status: 'ready', enabled: true, service: { state: 'running' } }) };
      }
      if (id === 'hongguo') {
        return { statusInfo: () => ({ id, name: '红果网关', kind: 'service', status: 'ready', enabled: true, service: { state: 'stopped' } }) };
      }
      return null;
    }
  };
  const ctx = {
    config: {},
    modules,
    registry: {
      list: () => [
        { id: 'jdd-1', name: '短剧源', module: 'jdd', pack: 'duanju', engine: 'jdd', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
        { id: 'hg-1', name: '红果源', module: 'hongguo', engine: 't4', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
        { id: 'pack-1', name: '源包源', module: 'packs-cn', pack: 'yingshi', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} }
      ]
    },
    iptv: null,
    catvod: null,
    ai: null
  };
  const out = await buildPool(ctx);
  const rows = new Map(out.items.map((x) => [x.id, x]));
  assert.equal(rows.get('jdd-1').moduleName, '聚多多');
  assert.equal(rows.get('jdd-1').moduleStatus, 'running');
  assert.equal(rows.get('jdd-1').moduleOnline, true);
  assert.equal(rows.get('jdd-1').packName, '短剧');
  assert.equal(rows.get('jdd-1').provider, 'jdd');
  assert.equal(rows.get('hg-1').moduleStatus, 'stopped');
  assert.equal(rows.get('hg-1').moduleOnline, false);
  // 源包导入的条目也要能看出是「影视」包，不是一个孤零零的 drpy 源
  assert.equal(rows.get('pack-1').moduleName, 'packs-cn');
  assert.match(rows.get('pack-1').packName, /影视/);
});
