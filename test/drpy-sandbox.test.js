import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, curlSync } from '../src/adapters/drpy/sandbox.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pdfa } from '../src/adapters/drpy/compat.js';
import { createAdapter } from '../src/adapters/index.js';

test('curlSync 真的把 URL 传给 curl，同步 fetch 能补全相对地址', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wy-curl-test-'));
  const host = pathToFileURL(dir + path.sep).href;
  fs.writeFileSync(path.join(dir, 'probe.txt'), 'ok-file');
  try {
    assert.equal(curlSync(`${host}probe.txt`).content.trim(), 'ok-file');
    const sandbox = createSandbox({
      code: 'var rule = {};',
      kind: 'drpy2',
      adapter: { id: 'drpy-fetch-fixture', host, ctxObject: null, source: {}, client: {} }
    });
    sandbox.init();
    const result = await sandbox.runHook('setResult(fetch("probe.txt"))', '');
    assert.equal(result.trim(), 'ok-file');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('drpy2 setResult 与 MY_* 全局可回传结果', async () => {
  const sandbox = createSandbox({
    code: 'var rule = {};',
    kind: 'drpy2',
    adapter: { id: 'drpy-fixture', host: 'https://example.com', ctxObject: null, source: {}, client: {} }
  });
  sandbox.init();
  sandbox.buildCtx({ page: 3, classId: 'film', key: '测试' });
  const result = await sandbox.runHook(
    "setResult({ list: [{ vod_id: '1' }], cate: MY_CATE, page: MY_PAGE, key: KEY });",
    ''
  );
  assert.equal(result.cate, 'film');
  assert.equal(result.page, 3);
  assert.equal(result.key, '测试');
  assert.equal(result.list[0].vod_id, '1');
});

test('drpy2 get/post 别名不会落到 ReferenceError', async () => {
  const sandbox = createSandbox({
    code: 'var rule = {};',
    kind: 'drpy2',
    adapter: { id: 'drpy-fixture-2', host: 'https://example.com', ctxObject: null, source: {}, client: {} }
  });
  sandbox.init();
  assert.equal(typeof sandbox.ctx.get, 'function');
  assert.equal(typeof sandbox.ctx.post, 'function');
});

test('pdfa 不写属性时返回节点 HTML，脚本才能继续抠 href/title', () => {
  const html = '<div class="list"><a href="/v/1" title="甲">甲</a><a href="/v/2" title="乙">乙</a></div>';
  const rows = pdfa(html, '.list a');
  assert.equal(rows.length, 2);
  assert.match(rows[0], /href="\/v\/1"/);
  assert.equal(pdfa(html, '.list a&&Text')[0], '甲');
});

test('drpy2 模板源会执行 hostJs，并从 class_parse 取分类', async () => {
  const entry = {
    id: 'drpy-hostjs',
    name: '模板源',
    engine: 'drpy2',
    mediaType: 'video',
    raw: `
      var rule = {
        title: '模板源',
        host: '',
        hostJs: $js.toString(() => { HOST = 'https://tpl.example'; }),
        class_parse: $js.toString(() => {
          rule.classes = [{ type_id: '1', type_name: '电影' }, { type_id: '2', type_name: '剧集' }];
          input = rule.classes;
        })
      };
    `
  };
  const adapter = createAdapter(entry, {});
  await adapter.init();
  assert.equal(adapter.host, 'https://tpl.example');
  const home = await adapter.home();
  assert.deepEqual(home.classes.map((x) => x.id), ['1', '2']);
  assert.equal(home.classes[0].name, '电影');
});

test('muban 模板赋值和 local/Crypto 全局不再抛 ReferenceError', async () => {
  const sandbox = createSandbox({
    code: "muban.vfed.二级.title = 'h1&&Text'; var rule = {};",
    kind: 'drpy2',
    adapter: { id: 'drpy-fixture-3', host: 'https://example.com', ctxObject: null, source: {}, client: {} }
  });
  sandbox.init();
  assert.equal(sandbox.ctx.muban.vfed.二级.title, 'h1&&Text');
  assert.equal(typeof sandbox.ctx.local.get, 'function');
  assert.equal(typeof sandbox.ctx.Crypto.SHA256, 'function');
  await sandbox.ctx.local.set('cache', 'k', 'v');
  assert.equal(await sandbox.ctx.local.get('cache', 'k'), 'v');
});

test('TVBox __jsEvalReturn 钩子会被取回，JSON 字符串首页能解析', async () => {
  const source = {
    id: 'js-spider-fixture',
    name: 'JS Spider',
    engine: 'drpy2',
    mediaType: 'video',
    headers: {},
    raw: `export function __jsEvalReturn() {
      return {
        home() { return JSON.stringify({ class: [{ type_id: '1', type_name: '电影' }] }); },
        homeVod() { return JSON.stringify({ list: [{ vod_id: 'v1', vod_name: '测试片' }] }); }
      };
    }`
  };
  const adapter = createAdapter(source, {});
  await adapter.init();
  const home = await adapter.home();
  assert.equal(home.classes[0].name, '电影');
  assert.equal(home.items[0].title, '测试片');
});

test('TVBox __jsEvalReturn 的 category/search 按 TVBox 签名调用，不把 ctx 当 tid/wd', async () => {
  const seen = {};
  const source = {
    id: 'js-spider-args',
    name: 'JS Spider Args',
    engine: 'drpy2',
    mediaType: 'video',
    headers: {},
    raw: `export function __jsEvalReturn() {
      return {
        category(tid, pg, filter, extend) {
          globalThis.__seen = { tid, pg, filter, extend };
          return JSON.stringify({ list: [] });
        },
        search(wd, quick, pg) {
          globalThis.__seen = { wd, quick, pg };
          return JSON.stringify({ list: [] });
        }
      };
    }`
  };
  const adapter = createAdapter(source, {});
  await adapter.init();
  assert.equal(adapter.spiderHooks, true);
  await adapter.category({ classId: 'movie', page: 2, extend: { area: '大陆' } });
  assert.equal(seen.tid, undefined);
  assert.equal(adapter.sandbox.ctx.globalThis.__seen.tid, 'movie');
  assert.equal(adapter.sandbox.ctx.globalThis.__seen.pg, 2);
  assert.deepEqual(adapter.sandbox.ctx.globalThis.__seen.extend, { area: '大陆' });
  await adapter.search({ keyword: '斗罗', page: 3 });
  assert.equal(adapter.sandbox.ctx.globalThis.__seen.wd, '斗罗');
  assert.equal(adapter.sandbox.ctx.globalThis.__seen.quick, 0);
  assert.equal(adapter.sandbox.ctx.globalThis.__seen.pg, 3);
});

test('drpy2 的 VODS/VOD 全局也能作为钩子结果回传', async () => {
  const sandbox = createSandbox({
    code: 'var rule = {};',
    kind: 'drpy2',
    adapter: { id: 'drpy-vods', host: 'https://example.com', ctxObject: null, source: {}, client: {} }
  });
  sandbox.init();
  const list = await sandbox.runHook('VODS = [{ vod_name: "甲", vod_id: "/v/1" }]', '');
  assert.equal(list[0].vod_name, '甲');
  const vod = await sandbox.runHook('VOD = { vod_name: "乙", vod_id: "/v/2" }', '');
  assert.equal(vod.vod_name, '乙');
});
