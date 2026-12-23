/**
 * 制源 v1：裸 CMS 回包 / 单站点 {api} 的识别与预览。
 *
 * 全部用注入的 fetchImpl + lookup，不访问真实站点；CMS 只解析文本，不执行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeCmsApi,
  cmsPayloadShape,
  siteFromCmsResponse,
  siteFromTvBoxSitePayload
} from '../src/core/intake/cms.js';
import { preview, previewPayload } from '../src/core/intake/preview.js';
import { commit } from '../src/core/intake/commit.js';
import { SourceRegistry } from '../src/core/registry.js';
import { buildT4Config } from '../src/server/t4.js';

const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
const json = (body) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'content-type': 'application/json; charset=utf-8' }
});
const text = (body, type = 'text/plain; charset=utf-8') => new Response(body, {
  status: 200,
  headers: { 'content-type': type }
});
const CMS = {
  class: [{ type_id: 1, type_name: '电影' }, { type_id: 2, type_name: '剧集' }],
  list: [{ vod_id: 1, vod_name: '测试片' }]
};

test('归一 CMS 接口：只删动作参数，保留 token 并排序', () => {
  assert.equal(
    normalizeCmsApi('https://api.example.com/api.php/provide/vod/?ac=list&pg=1&token=b&key=a'),
    'https://api.example.com/api.php/provide/vod?key=a&token=b'
  );
  assert.equal(normalizeCmsApi('https://api.example.com/api.php/provide/vod'), 'https://api.example.com/api.php/provide/vod');
  assert.equal(normalizeCmsApi('ftp://api.example.com/x'), '');
});

test('CMS 形状：class/list 至少一条 type_/vod_ 才算，空回包单独识别', () => {
  assert.deepEqual(cmsPayloadShape(CMS), { isCms: true, hasItems: true });
  assert.deepEqual(cmsPayloadShape({ class: [], list: [] }), { isCms: true, hasItems: false });
  assert.equal(cmsPayloadShape({ sites: [] }), null);
  assert.deepEqual(cmsPayloadShape({ class: ['电影'], list: [] }), { isCms: true, hasItems: false });
});

test('siteFromCmsResponse：JSON/XML 命中，书源/HTML/播放清单不命中', () => {
  const site = siteFromCmsResponse({
    url: 'https://api.example.com/api.php/provide/vod?ac=list',
    text: JSON.stringify(CMS)
  });
  assert.equal(site.api, 'https://api.example.com/api.php/provide/vod');
  assert.equal(site.by, 'ai');
  assert.match(site.fromUrl, /ac=list/);

  const xml = siteFromCmsResponse({
    url: 'https://api.example.com/api.php/provide/vod',
    text: '<rss><class><ty id="1">电影</ty></class><list><video><id>1</id></video></list></rss>'
  });
  assert.equal(xml.api, 'https://api.example.com/api.php/provide/vod');

  assert.equal(siteFromCmsResponse({
    url: 'https://api.example.com/api.php/provide/vod',
    text: JSON.stringify({ class: [], list: [] })
  }), null);
  assert.equal(siteFromCmsResponse({
    url: 'https://api.example.com/api.php/provide/vod',
    text: '<html><body>no</body></html>'
  }), null);
  assert.equal(siteFromCmsResponse({
    url: 'https://api.example.com/movie.m3u8?ac=list',
    text: JSON.stringify(CMS)
  }), null);
});

test('单站点 {api}：保留 name/type/header，聚合 sites[] 不截胡', () => {
  const site = siteFromTvBoxSitePayload({
    name: '单站',
    api: 'https://api.example.com/api.php/provide/vod',
    type: 0,
    header: { Referer: 'https://example.com/' }
  }, { url: 'https://example.com/site.json' });
  assert.equal(site.name, '单站');
  assert.equal(site.api, 'https://api.example.com/api.php/provide/vod');
  assert.equal(site.by, 'ai');
  assert.equal(site.header.Referer, 'https://example.com/');
  assert.equal(siteFromTvBoxSitePayload({ sites: [{ api: 'https://x' }] }), null);
  assert.equal(siteFromTvBoxSitePayload({ api: 'csp_Douban' }), null);
});

test('URL 预览：裸 CMS + ?ac=list 生成一张 tvbox-json 卡，地址归一', async () => {
  const plan = await preview({
    urls: ['https://api.example.com/api.php/provide/vod?ac=list&pg=1'],
    fetchImpl: async () => json(CMS),
    lookup
  });
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.items.length, 1);
  const card = plan.items[0];
  assert.equal(card.engine, 'tvbox-json');
  assert.equal(card.mediaType, 'video');
  assert.equal(card.endpoint, 'https://api.example.com/api.php/provide/vod');
  assert.equal(card.generated, true);
  assert.equal(card.entry.by, 'ai');
  assert.equal(card.entry.url, 'https://api.example.com/api.php/provide/vod');
  assert.match(card.entry.fromUrl, /ac=list/);
  assert.ok(card.entry.generatedAt);
});

test('URL 预览：XML CMS 也能识别，不落 HTML 错误分支', async () => {
  const plan = await preview({
    urls: ['https://api.example.com/api.php/provide/vod?ac=list'],
    fetchImpl: async () => text(
      '<rss version="5.1"><class><ty id="1">电影</ty></class><list><video><id>1</id><name>片</name></video></list></rss>',
      'application/xml'
    ),
    lookup
  });
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].engine, 'tvbox-json');
});

test('URL 预览：单站点 {api} 出卡，生成源带标记', async () => {
  const plan = await preview({
    urls: ['https://config.example.com/site.json'],
    fetchImpl: async () => json({ name: '单站', api: 'https://api.example.com/api.php/provide/vod' }),
    lookup
  });
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].name, '单站');
  assert.equal(plan.items[0].entry.by, 'ai');
});

test('URL 预览：bookSource JSON / sites[] 配置不被制源识别器抢走', async () => {
  const book = await preview({
    urls: ['https://example.com/book.json'],
    fetchImpl: async () => json({ bookSourceName: '书源', bookSourceUrl: 'https://book.example.com' }),
    lookup
  });
  assert.equal(book.items.length, 1);
  assert.equal(book.items[0].engine, 'legado');
  assert.equal(book.items[0].generated, undefined);

  const tvbox = await preview({
    urls: ['https://example.com/tvbox.json'],
    fetchImpl: async () => json({
      sites: [
        { name: 'A', api: 'https://a.example.com/api.php/provide/vod', type: 0 },
        { name: 'B', api: 'https://b.example.com/api.php/provide/vod', type: 0 }
      ]
    }),
    lookup
  });
  assert.equal(tvbox.items.length, 2);
  assert.equal(tvbox.items[0].generated, undefined);
});

test('CMS 回包只粘文本：缺接口地址给可行动错误', async () => {
  await assert.rejects(
    () => previewPayload(CMS),
    /缺少接口地址/
  );
  await assert.rejects(
    () => previewPayload({ class: [], list: [] }),
    /class\/list 是空的/
  );
});

test('预览到 T4 全链：preview 不写注册表，commit 后带标记进 sites[]', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-forge-'));
  try {
    const registry = new SourceRegistry({ configDir: dir, persist: false });
    const plan = await preview({
      registry,
      urls: ['https://api.example.com/api.php/provide/vod?ac=list'],
      fetchImpl: async () => json(CMS),
      lookup
    });
    assert.equal(registry.list().length, 0, 'preview 不能写注册表');
    const result = await commit(plan.items, { registry });
    assert.equal(result.count, 1);
    const entry = registry.list()[0];
    assert.equal(entry.engine, 'tvbox-json');
    assert.equal(entry.by, 'ai');
    assert.ok(entry.fromUrl);
    assert.ok(entry.generatedAt);
    const t4 = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788' });
    assert.equal(t4.sites.length, 1);
    assert.equal(t4.sites[0].wanyuanId, entry.id);

    // 生成标记必须落盘；老文件没有这两个字段也能读（读侧不依赖）。
    await registry.save();
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'sources.runtime.json'), 'utf8'));
    assert.equal(saved.sources[0].by, 'ai');
    assert.ok(saved.sources[0].fromUrl);
    assert.ok(saved.sources[0].generatedAt);
    const reloaded = new SourceRegistry({ configDir: dir, persist: false });
    await reloaded.load();
    assert.equal(reloaded.get(entry.id).fromUrl, entry.fromUrl);
    assert.equal(reloaded.get(entry.id).generatedAt, entry.generatedAt);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('同接口不同动作参数/名称：预览按接入点判重', async () => {
  const items = await previewPayload({
    sites: [
      siteFromTvBoxSitePayload({ name: '甲', api: 'https://api.example.com/api.php/provide/vod', type: 0 }),
      siteFromTvBoxSitePayload({ name: '乙', api: 'https://api.example.com/api.php/provide/vod?ac=list', type: 0 })
    ]
  });
  assert.equal(items.length, 2);
  assert.equal(items[1].duplicateOf, items[0].id);
});

test('单站点 {api} 指向内网：生成前被拦', async () => {
  const plan = await preview({
    urls: ['https://config.example.com/site.json'],
    fetchImpl: async () => json({ api: 'http://169.254.169.254/latest/meta-data' }),
    lookup
  });
  assert.equal(plan.items.length, 0);
  assert.match(plan.errors[0].error, /拒绝访问内网地址/);
});
