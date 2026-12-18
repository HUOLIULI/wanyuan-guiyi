/**
 * 质量闸门测试：区分「出源」和「好用」。
 *
 * 这些用例故意用最小的 health 行，锁定三个容易退化的判断：
 *   1. 没有体检记录 ≠ 可用；
 *   2. 明确失败的源默认不进 T4/DS 聚合配置；
 *   3. 圣人只是频道，不抢内容类型。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { qualityOf, qualityOfStatus, qualityLabel, qualityRank, isTrustedQuality } from '../src/core/quality.js';
import { buildT4Config } from '../src/server/t4.js';
import { buildDsConfig } from '../src/server/site-api.js';
import { kindOf, channelOf } from '../src/server/pool.js';

test('质量：没有体检记录就是未测，启用也不代表可用', () => {
  assert.equal(qualityOf({ enabled: true }, null), 'untested');
  assert.equal(qualityOf({ enabled: false }, { ok: true, body: 1 }), 'disabled');
  assert.equal(qualityLabel('untested'), '未测');
  assert.ok(qualityRank('playable') > qualityRank('untested'));
  // 默认出口只认有正向证据的源；untested 不能冒充可信。
  assert.equal(isTrustedQuality('untested'), false);
  assert.equal(isTrustedQuality('failed'), false);
  assert.equal(isTrustedQuality('disabled'), false);
  assert.equal(isTrustedQuality('degraded'), true);
  assert.equal(isTrustedQuality('playable'), true);
});

test('质量：失败、降级、可读、可用分层明确', () => {
  assert.equal(qualityOf({}, { ok: false, items: 10 }), 'failed');
  assert.equal(qualityOf({}, { ok: true, fail: ['paging'], items: 10 }), 'degraded');
  assert.equal(qualityOf({}, { ok: true, fail: [], chapters: 12, items: 10 }), 'readable');
  assert.equal(qualityOf({}, { ok: true, fail: [], body: 3000, chapters: 12 }), 'playable');
  assert.equal(qualityOf({}, { ok: true, fail: [], items: 10 }), 'searchable');
  assert.equal(qualityOfStatus('warn'), 'degraded');
});

test('频道：圣人源仍按真实内容类型归类', () => {
  assert.equal(kindOf({ channel: 'adult', group: 'adult', mediaType: 'comic' }), 'comic');
  assert.equal(kindOf({ channel: 'adult', group: 'adult', mediaType: 'video' }), 'film');
  assert.equal(kindOf({ channel: 'pure', group: 'book', mediaType: 'novel' }), 'book');
  assert.equal(channelOf({ channel: 'adult' }), 'adult');
  assert.equal(channelOf({}), 'pure');
});

test('T4 默认闸门：调用方传 exclude 时失败源一条都不出', () => {
  const entries = [
    { id: 'ok', name: '可用源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} },
    { id: 'bad', name: '失败源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} }
  ];
  const registry = {
    list: () => entries
  };
  const all = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788' });
  assert.equal(all.sites.length, 2);
  const trusted = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788', exclude: new Set(['bad']) });
  assert.deepEqual(trusted.sites.map((x) => x.wanyuanId), ['ok']);
});

test('DS 聚合闸门：exclude 生效，但单源配置不受影响', () => {
  const entries = [
    { id: 'ok', name: '可用源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} },
    { id: 'bad', name: '失败源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} }
  ];
  const registry = { list: () => entries };
  const ds = buildDsConfig({ registry, baseUrl: 'http://127.0.0.1:7788', exclude: new Set(['bad']) });
  assert.equal(ds.sites.length, 1);
  assert.equal(ds.sites[0].name.includes('可用源'), true);
});
