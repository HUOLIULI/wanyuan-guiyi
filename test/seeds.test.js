/**
 * 种子清单：内置模板生成、清单解析、展开去重、导出回环，以及路由级贯通。
 *
 * 模板只描述接口形态，用例里所有域名都是 example.com 这类占位，
 * 不依赖任何真实第三方站点（不会为了「跑通」去访问外网）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  SEED_TEMPLATES,
  SeedError,
  buildFromTemplate,
  expandSeedList,
  exportSeedList,
  inferTemplate,
  isHttpUrl,
  normalizeUrl,
  parseSeedList,
  templateCards,
  templateOf,
  urlKey
} from '../src/core/seed-list.js';
import { SourceRegistry } from '../src/core/registry.js';
import { Router } from '../src/server/http.js';
import { registerSourceRoutes } from '../src/server/routes/sources.js';

// ---------------- 纯函数：模板 ----------------

test('模板：卡片只暴露表单字段，不含 build 函数', () => {
  const cards = templateCards();
  assert.equal(cards.length, SEED_TEMPLATES.length);
  for (const c of cards) {
    assert.ok(c.id && c.label && c.desc, `模板 ${c.id} 缺字段`);
    assert.equal(c.build, undefined, `模板 ${c.id} 把 build 下发了`);
    for (const p of c.params || []) assert.ok(p.key && p.label, `模板 ${c.id} 参数缺 key/label`);
  }
});

test('模板：苹果CMS 生成默认路径，自定义路径逐字保留', () => {
  assert.deepEqual(buildFromTemplate('maccms.api', { host: 'example.com' }).urls, [
    'https://example.com/api.php/provide/vod/'
  ]);
  assert.deepEqual(buildFromTemplate('maccms.api', { host: 'http://example.com', path: '/v2/api.php/provide/vod/' }).urls, [
    'http://example.com/v2/api.php/provide/vod/'
  ]);
});

test('模板：域名带路径 / 非法 / 空都报明确错误，不悄悄截断', () => {
  assert.throws(() => buildFromTemplate('maccms.api', {}), SeedError);
  assert.throws(() => buildFromTemplate('maccms.api', { host: 'example.com/abc' }), /只填主机名/);
  assert.throws(() => buildFromTemplate('maccms.api', { host: 'exa mple.com' }), /不合法/);
  assert.throws(() => buildFromTemplate('maccms.api', { host: 'ftp://example.com' }), SeedError);
  assert.throws(() => buildFromTemplate('nope.nope', { url: 'https://a.com' }), /未知模板/);
  assert.throws(() => templateOf(''), SeedError);
});

test('模板：url.batch 多行清单里有一行不是地址就整体拒绝并指出首行', () => {
  const ok = buildFromTemplate('url.batch', { text: 'https://a.example.com/api.php/provide/vod/\n片名,https://b.example.com/x.json' });
  assert.equal(ok.text.split('\n').length, 2);
  assert.throws(() => buildFromTemplate('url.batch', { text: 'https://a.example.com/x\n不是地址' }), /有 1 行不是 http/);
  assert.throws(() => buildFromTemplate('url.batch', { text: '   ' }), /至少要有一行/);
});

test('模板：每种 url 型模板都能生成一条合法地址', () => {
  for (const tpl of SEED_TEMPLATES.filter((t) => t.kind === 'url')) {
    const params = {};
    for (const p of tpl.params) params[p.key] = p.key === 'host' ? 'example.com' : 'https://example.com/a.json';
    const built = buildFromTemplate(tpl.id, params);
    assert.equal(built.urls.length, 1, `${tpl.id} 应生成 1 条`);
    assert.ok(isHttpUrl(built.urls[0]), `${tpl.id} 生成的不是 http(s)：${built.urls[0]}`);
  }
});

// ---------------- 纯函数：解析与展开 ----------------

test('归一化与去重键：补协议、折叠多斜杠、忽略 hash 与尾斜杠、主机小写', () => {
  assert.equal(normalizeUrl('example.com/a//b'), 'https://example.com/a/b');
  assert.equal(normalizeUrl('http://Example.com/x#frag'), 'http://example.com/x#frag');
  assert.equal(urlKey('https://Example.com/a/'), urlKey('https://example.com/a'));
  assert.equal(urlKey('https://example.com/a#x'), urlKey('https://example.com/a'));
  assert.notEqual(urlKey('https://example.com/a?x=1'), urlKey('https://example.com/a'));
  assert.equal(normalizeUrl('ftp://example.com/a'), '');
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
});

test('清单解析：JSON items 支持字符串与对象两种写法', () => {
  const list = parseSeedList(
    JSON.stringify({ name: '我的清单', items: ['https://a.example.com/x.json', { template: 'maccms.api', params: { host: 'b.example.com' }, name: 'B站' }] })
  );
  assert.equal(list.name, '我的清单');
  assert.equal(list.items.length, 2);
  assert.equal(list.items[1].template, 'maccms.api');
  assert.equal(list.items[1].name, 'B站');
});

test('清单解析：纯地址 / 「名称,地址」 / Markdown 列表 都能吃，注释行跳过', () => {
  const list = parseSeedList(['# 注释', '- 片源A: https://a.example.com/x.json', '* https://b.example.com/y.m3u', 'C源,https://c.example.com/z.py'].join('\n'));
  const names = list.items.map((i) => i.name);
  // 「# 注释」行被跳过，所以是 3 条而不是 4 条。
  assert.deepEqual(names, ['片源A', '', 'C源']);
  assert.equal(list.items.length, 3);
  // `.json` 既可能是 Legado 订阅也可能是 TVBox 配置，形态不可辨就退回 url.raw（猜错会改坏地址）。
  assert.equal(list.items[0].template, 'url.raw');
  assert.equal(list.items[1].template, 'iptv.m3u');
  assert.equal(list.items[2].template, 'py.source');
});

test('清单解析：坏 JSON 与空清单都报可行动的错误', () => {
  assert.throws(() => parseSeedList('{oops'), /解析失败/);
  assert.throws(() => parseSeedList('   '), /清单是空的/);
  assert.throws(() => parseSeedList('{"a":1}'), /items/);
});

test('展开：同地址去重、坏条目只记错误不整批失败、汇总口径自洽', () => {
  const list = parseSeedList(
    JSON.stringify({
      items: [
        { template: 'maccms.api', params: { host: 'example.com' } },
        { template: 'maccms.api', params: { host: 'example.com' } }, // 同一条，应判重
        { template: 'maccms.api', params: {} }, // 缺域名，应报错
        { template: 'url.raw', params: { url: 'https://b.example.com/x.json' } }
      ]
    })
  );
  const out = expandSeedList(list);
  assert.equal(out.summary.total, 4);
  assert.equal(out.urls.length, 2);
  assert.equal(out.summary.expanded, 2);
  assert.equal(out.summary.duplicates, 1);
  assert.equal(out.summary.errors, 1);
  assert.match(out.errors[0].reason, /域名/);
  assert.equal(out.duplicates[0].sameAs, 0);
  assert.equal(out.text.split('\n').length, 2);
});

test('导出：能再导入（模板往返后地址不变）', () => {
  const entries = [
    { name: 'A', fromUrl: 'https://a.example.com/api.php/provide/vod/' },
    { name: 'B', fromUrl: 'https://b.example.com/live.m3u8' },
    { name: '无接入点' },
    { name: 'C', fromUrl: 'https://c.example.com/whatever/path' }
  ];
  const list = exportSeedList(entries, { name: '回归清单' });
  assert.equal(list.items.length, 3, '没有 http(s) 接入点的源不该进清单');
  assert.equal(list.kind, 'wanyuan-seed-list');
  assert.equal(list.name, '回归清单');
  const back = expandSeedList(parseSeedList(JSON.stringify(list)));
  // 导出带名称：再展开时是「名称,地址」写法，地址本身逐字不变。
  assert.deepEqual(back.urls.sort(), [
    'A,https://a.example.com/api.php/provide/vod/',
    'B,https://b.example.com/live.m3u8',
    'C,https://c.example.com/whatever/path'
  ]);
  assert.equal(back.summary.errors, 0);
});

test('猜模板：路径形态决定模板，猜不出退回 url.raw（保证无损）', () => {
  assert.equal(inferTemplate('https://a.example.com/api.php/provide/vod/').template, 'maccms.api');
  assert.equal(inferTemplate('https://a.example.com/live.m3u').template, 'iptv.m3u');
  assert.equal(inferTemplate('https://a.example.com/s.py').template, 'py.source');
  assert.equal(inferTemplate('https://a.example.com/subscribe.json').template, 'legado.subscribe');
  const odd = inferTemplate('https://a.example.com/x/y');
  assert.equal(odd.template, 'url.raw');
  assert.equal(odd.params.url, 'https://a.example.com/x/y');
});

// ---------------- 路由级贯通 ----------------

async function seedServer() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-seeds-'));
  const registry = new SourceRegistry({ configDir: dir, persist: false });
  await registry.load();
  const ctx = {
    configDir: dir,
    config: { repo: {} },
    registry,
    gateway: { invalidate() {}, drop() {} },
    logger: { warn() {}, info() {} }
  };
  const router = new Router();
  registerSourceRoutes(router, ctx);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const matched = router.match(req.method, url.pathname);
    if (!matched) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    try {
      const data = await matched.route.handler(req, url, matched.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(err.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const call = async (method, pathname, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const json = await res.json();
    return { status: res.status, json };
  };
  return {
    call,
    registry,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
}

test('HTTP：模板列表 → 模板展开 → 清单展开（都不入库）', async () => {
  const s = await seedServer();
  try {
    const tpls = await s.call('GET', '/api/v1/seeds/templates');
    assert.equal(tpls.status, 200);
    assert.ok(tpls.json.templates.length >= 5);
    assert.equal(tpls.json.templates.find((t) => t.id === 'maccms.api').label.includes('MacCMS'), true);

    const one = await s.call('POST', '/api/v1/seeds/expand', { template: 'maccms.api', params: { host: 'example.com' } });
    assert.equal(one.status, 200);
    assert.deepEqual(one.json.urls, ['https://example.com/api.php/provide/vod/']);

    const bad = await s.call('POST', '/api/v1/seeds/expand', { template: 'maccms.api', params: {} });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /域名/);

    const many = await s.call('POST', '/api/v1/seeds/expand', {
      text: 'https://a.example.com/x.json\nhttps://a.example.com/x.json\nmbox,https://b.example.com/api.php/provide/vod/'
    });
    assert.equal(many.status, 200);
    assert.equal(many.json.summary.total, 3);
    assert.equal(many.json.summary.duplicates, 1);
    assert.equal(s.registry.list().length, 0, '展开不应入库');
  } finally {
    await s.close();
  }
});

test('HTTP：清单一键导入默认 dryRun，传 dryRun:false 才真正入库', async () => {
  const s = await seedServer();
  try {
    const text = 'https://a.example.com/api.php/provide/vod/';
    const dry = await s.call('POST', '/api/v1/seeds/import', { text });
    assert.equal(dry.status, 200);
    assert.equal(dry.json.dryRun, true);
    assert.equal(s.registry.list().length, 0, 'dryRun 不应入库');

    const real = await s.call('POST', '/api/v1/seeds/import', { text, dryRun: false });
    assert.equal(real.status, 200);
    assert.equal(real.json.dryRun, false);
    assert.equal(typeof real.json.count, 'number');
    assert.equal(s.registry.list().length, real.json.count);
  } finally {
    await s.close();
  }
});

test('HTTP：空清单不炸，返回 0 条并带上错误', async () => {
  const s = await seedServer();
  try {
    const r = await s.call('POST', '/api/v1/seeds/import', { text: JSON.stringify({ items: [{ template: 'maccms.api', params: {} }] }) });
    assert.equal(r.status, 200);
    assert.equal(r.json.summary.total, 0);
    assert.equal(r.json.errors.length, 1);
    assert.equal(r.json.items.length, 0);
  } finally {
    await s.close();
  }
});

test('HTTP：导出当前源池为清单，导出结果能再展开（不依赖真实站点）', async () => {
  const s = await seedServer();
  try {
    await s.registry.register({
      id: 'seed-a',
      name: '清单源A',
      engine: 'maccms',
      mediaType: 'movie',
      raw: { api: 'https://a.example.com/api.php/provide/vod/' }
    });
    const r = await s.call('POST', '/api/v1/seeds/export', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.scanned, 1);
    assert.equal(r.json.count, 1);
    assert.equal(r.json.list.items[0].name, '清单源A');
    const back = expandSeedList(parseSeedList(JSON.stringify(r.json.list)));
    assert.deepEqual(back.urls, ['清单源A,https://a.example.com/api.php/provide/vod/']);
  } finally {
    await s.close();
  }
});

test('HTTP：清单地址不是 http(s) 一律 400，不去拉内网', async () => {
  const s = await seedServer();
  try {
    const r = await s.call('POST', '/api/v1/seeds/fetch', { url: 'file:///etc/passwd' });
    assert.equal(r.status, 400);
    const r2 = await s.call('POST', '/api/v1/seeds/expand', { url: 'ftp://example.com/list.txt' });
    assert.equal(r2.status, 400);
  } finally {
    await s.close();
  }
});
