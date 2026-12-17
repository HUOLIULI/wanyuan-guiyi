import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePngPayload, normalizeSites, parsePayload, spiderUrlOf, tvboxConfigOf } from '../src/endpoints/parse.js';
import { entryFromTvBoxSite } from '../src/core/registry.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngWithConfig(config) {
  const b64 = Buffer.from(JSON.stringify(config), 'utf8').toString('base64');
  // 真实 PNG 的 IEND 是 12 字节块：长度 + 类型 + 0 数据 + CRC
  return Buffer.concat([PNG_SIG, Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.from([0, 0, 0, 0]), Buffer.from('TAG**' + b64)]);
}

test('PNG 尾部 base64 能解出 CatVod 配置', () => {
  const cfg = { sites: [{ key: 'a', name: 'A', api: 'csp_A' }], lives: [] };
  const buf = pngWithConfig(cfg);
  assert.equal(parsePayload(buf).format, 'png-config');
  assert.deepEqual(decodePngPayload(buf), cfg);
});

test('PNG 没有 ** 时不当配置', () => {
  const buf = Buffer.concat([PNG_SIG, Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.from([0, 0, 0, 0]), Buffer.from('not-a-config')]);
  assert.equal(decodePngPayload(buf), null);
  assert.equal(parsePayload(buf).format, 'png-image');
});

test('JSON 与 HTML 分别识别为配置 / 发布页', () => {
  const json = Buffer.from(JSON.stringify({ sites: [{ key: 'a', api: 'csp_A' }] }));
  assert.equal(parsePayload(json).format, 'json-config');
  assert.equal(parsePayload(Buffer.from('<!doctype html><html></html>')).format, 'homepage');
});

test('站点表去重并保留类型', () => {
  const sites = normalizeSites({
    sites: [
      { key: 'a', name: 'A', type: 3, api: 'csp_A' },
      { key: 'a', name: 'A2', type: 3, api: 'csp_A2' },
      { key: '', name: 'bad', api: 'csp_X' },
      { key: 'b', api: 'csp_B', searchable: 0 }
    ]
  });
  assert.deepEqual(sites.map((s) => s.key), ['a', 'b']);
  assert.equal(sites[0].type, 3);
  assert.equal(sites[1].searchable, false);
});

test('spider 的 ;md5; 尾缀要剥掉', () => {
  assert.equal(spiderUrlOf('https://x/a.png;md5;abc'), 'https://x/a.png');
});

test('csp_Xxx 不再被当成 drpy2 注册', async () => {
  const entry = await entryFromTvBoxSite({ key: 'Douban', name: '豆瓣', type: 3, api: 'csp_Douban' });
  assert.equal(entry, null);
});

test('外部接口能导出成 TVBox 配置，dex spider 原样保留', () => {
  const cfg = tvboxConfigOf({
    spider: 'https://x/spider.png;md5;abc',
    sites: [{ key: 'a', name: 'A', type: 3, api: 'csp_A', searchable: 0 }],
    lives: [{ name: '央视', url: 'http://x/live.m3u8' }]
  });
  assert.equal(cfg.spider, 'https://x/spider.png;md5;abc');
  assert.deepEqual(cfg.sites.map((s) => s.key), ['a']);
  assert.equal(cfg.sites[0].searchable, false);
  assert.equal(cfg.lives[0].name, '央视');
  // 再拿导出结果导一次，布尔值不能被翻成 true
  const again = tvboxConfigOf({ spider: cfg.spider, sites: cfg.sites });
  assert.equal(again.sites[0].searchable, false);
});

test('没有 spider 或站点时不给 TVBox 配置', () => {
  assert.equal(tvboxConfigOf({ spider: '', sites: [{ key: 'a', api: 'csp_A' }] }), null);
  assert.equal(tvboxConfigOf({ spider: 'https://x/a.png', sites: [] }), null);
});
