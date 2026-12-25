/**
 * 配置档出口合同：T4、TVBox、Legado 和单源 API 必须用同一套范围与请求令牌。
 * 这些用例专门防止「配置里筛了，单源 API 又漏回去」的旁路。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDsConfig, handleSiteApi } from '../src/server/site-api.js';
import { exportTvbox, exportLegado } from '../src/server/export.js';
import { t4KeyOf } from '../src/server/t4.js';

const entries = [
  { id: 'film', name: '电影源', engine: 'catvod', mediaType: 'video', board: 'tvbox', group: 'film', channel: 'pure', enabled: true, raw: {} },
  { id: 'novel', name: '小说源', engine: 'legado', mediaType: 'novel', board: 'legado', group: 'book', channel: 'pure', enabled: true, raw: { bookSourceName: '小说源' } }
];
const registry = { list: () => entries };
const profile = { id: 'pf_test', scope: { board: '', group: 'film', mediaType: '', only: 'trusted', live: true } };

test('配置档：TVBox 聚合配置只出范围内源，api 用配置档令牌', () => {
  const out = buildDsConfig({ registry, baseUrl: 'http://127.0.0.1:7788', token: 'wy_pf_test', profile });
  assert.deepEqual(out.sites.map((x) => x.wanyuanId), ['film']);
  assert.match(out.sites[0].api, /\/api\/wy_pf_test\//);
  assert.equal(out.sites[0].api.includes('wy-main'), false);
});

test('配置档：TVBox 导出与聚合配置同一范围', () => {
  const ctx = { registry, jx: null, modules: null };
  const out = exportTvbox(ctx, { baseUrl: 'http://127.0.0.1:7788', token: 'wy_pf_test', profile });
  assert.deepEqual(out.sites.map((x) => x.wanyuanId), ['film']);
});

test('配置档：Legado 导出按范围筛书源，不把影视源塞进书源', () => {
  const ctx = { registry, jx: null, modules: null };
  const out = exportLegado(ctx, { profile: { scope: { mediaType: 'novel' } } });
  assert.equal(out.total, 1);
  assert.equal(out.sources[0].bookSourceName, '小说源');
});

test('配置档：单源 API 详情使用请求令牌，不用主令牌', async () => {
  const key = t4KeyOf('film');
  const ctx = {
    registry: { list: () => entries },
    gateway: {
      detail: async () => ({
        id: '1',
        title: '测试影片',
        lines: [{ name: '线路一', episodes: [{ name: '第1集', url: 'http://up.example/play/1' }] }]
      })
    },
    modules: null
  };
  const out = await handleSiteApi(ctx, key, { ac: 'detail', ids: '1' }, 'http://127.0.0.1:7788', 'wy_pf_test', { ...profile, scope: { ...profile.scope, group: '' } });
  assert.match(out.list[0].vod_play_url, /\/t4\/wy_pf_test\//);
  assert.equal(out.list[0].vod_play_url.includes('wy-main'), false);
});

test('配置档：逐源集合在 TVBox/T4 构建里也生效', () => {
  const out = buildDsConfig({
    registry,
    baseUrl: 'http://127.0.0.1:7788',
    token: 'wy_pf_test',
    profile: { id: 'pf_one', scope: { sources: ['novel'], live: true } }
  });
  assert.deepEqual(out.sites.map((x) => x.wanyuanId), ['novel']);
});

test('配置档：CMS /api.php 只聚合范围内源', async () => {
  const { handleCms } = await import('../src/server/cms.js');
  const homes = [];
  const ctx = {
    registry,
    config: {},
    gateway: {
      home: async (id) => {
        homes.push(id);
        return {
          classes: [{ id: 'c1', name: '电影' }],
          items: [{ id: id + '-1', title: id + '影片' }]
        };
      }
    }
  };
  const url = new URL('http://127.0.0.1:7788/api.php/provide/vod?ac=list');
  const out = await handleCms(ctx, url, { profile: { id: 'pf_cms', scope: { sources: ['film'] } } });
  assert.deepEqual(homes, ['film']);
  assert.equal(out.list.length, 1);
  assert.equal(out.list[0].vod_id, 'film::film-1');
  assert.deepEqual(out.class.map((c) => c.type_id), ['film::c1']);
});

test('配置档：CMS 搜索把源集合传给 gateway，不搜范围外', async () => {
  const { handleCms } = await import('../src/server/cms.js');
  const calls = [];
  const ctx = {
    registry,
    config: {},
    gateway: {
      search: async (opts) => {
        calls.push(opts.sources);
        return { items: [], total: 0 };
      }
    }
  };
  const url = new URL('http://127.0.0.1:7788/api.php/provide/vod?ac=videolist&wd=测试');
  await handleCms(ctx, url, { profile: { id: 'pf_cms', scope: { sources: ['film'] } } });
  assert.deepEqual(calls, [['film']]);
});

test('配置档：CMS 范围外单源与分类返回 403', async () => {
  const { handleCms } = await import('../src/server/cms.js');
  const ctx = {
    registry,
    config: {},
    gateway: {
      home: async () => ({ classes: [], items: [] }),
      category: async () => ({ list: [] })
    }
  };
  const scope = { sources: ['film'] };
  await assert.rejects(
    handleCms(ctx, new URL('http://x/api.php/provide/vod?ac=list&source=novel'), { profile: { id: 'pf_cms', scope } }),
    /不在当前配置档范围内/
  );
  await assert.rejects(
    handleCms(ctx, new URL('http://x/api.php/provide/vod?ac=category&t=novel%3A%3Ac1'), { profile: { id: 'pf_cms', scope } }),
    /不在当前配置档范围内/
  );
});
