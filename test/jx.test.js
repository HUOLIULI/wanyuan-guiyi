import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { JxStore } from '../src/jx/store.js';
import { buildT4Config } from '../src/server/t4.js';

async function tempConfig(files = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-jx-'));
  const configDir = path.join(root, 'config');
  const dir = path.join(configDir, 'jx');
  await fs.mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), body);
  }
  return { root, configDir };
}

test('JX：drpy 形态的 jx/lazy 能读出元信息并返回 redirect', async () => {
  const { root, configDir } = await tempConfig({
    'web1.js': `
      const jx = {
        type: 0,
        ext: { flag: ['qq', 'qiyi'] },
        header: { 'User-Agent': MOBILE_UA },
        url: 'https://parser.example/player?url='
      };
      async function lazy(input, params) {
        return 'redirect://' + jx.url + encodeURIComponent(input) + '&from=' + params.flag;
      }
    `
  });
  const store = new JxStore({ configDir, rootDir: root });
  await store.load();
  const rule = store.list()[0];
  assert.equal(rule.name, 'web1');
  assert.equal(rule.type, 0);
  assert.equal(rule.ext.flag.join(','), 'qq,qiyi');
  assert.match(rule.header['User-Agent'], /Mozilla/);
  const out = await store.parse('web1', 'https://v.qq.com/x/1.html', { flag: 'qq' });
  assert.equal(out.code, 200);
  assert.match(out.redirect, /parser\.example\/player\?url=https%3A%2F%2Fv\.qq\.com/);
  assert.match(out.redirect, /from=qq/);
});

test('JX：JSON 规则请求接口并按 jsonPath 取直链', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: { play: 'https://cdn.example/a.m3u8' } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { root, configDir } = await tempConfig({
    'json1.json': JSON.stringify({
      name: 'json1',
      type: 1,
      url: `http://127.0.0.1:${server.address().port}/parse?url=`,
      jsonPath: '$.data.play',
      ext: { flag: ['youku'] }
    })
  });
  try {
    const store = new JxStore({ configDir, rootDir: root, config: { allowPrivate: true } });
    await store.load();
    const out = await store.parse('json1', 'https://v.youku.com/v_show/1.html', {});
    assert.equal(out.code, 200);
    assert.equal(out.url, 'https://cdn.example/a.m3u8');
  } finally {
    server.close();
  }
});

test('JX：T4 parses 指向本服务，token 放路径；自动嗅探是内置兜底', async () => {
  const { root, configDir } = await tempConfig({
    'web1.js': `const jx = { type: 0, ext: { flag: ['qq'] }, url: 'https://p.example/?url=' };
      async function lazy(input) { return 'redirect://' + jx.url + encodeURIComponent(input); }`
  });
  const store = new JxStore({ configDir, rootDir: root });
  await store.load();
  const parses = store.t4Parses({ baseUrl: 'http://127.0.0.1:7788', token: 'abc' });
  assert.equal(parses.length, 2);
  assert.equal(parses[0].name, 'web1');
  assert.equal(parses[1].name, '自动嗅探');
  // jx.url 存在时与 drpy-node 一样直接暴露外链；没有 util 时回落到本服务端点
  const noUrl = new JxStore({ configDir: (await tempConfig({})).configDir, rootDir: root });
  await noUrl.load();
  const autoOnly = noUrl.t4Parses({ baseUrl: 'http://x', token: '' });
  assert.equal(autoOnly.length, 1);
  assert.equal(autoOnly[0].name, '自动嗅探');
  assert.equal(autoOnly[0].url, 'http://x/parse/%E8%87%AA%E5%8A%A8%E5%97%85%E6%8E%A2?url=');

  const withApi = await tempConfig({
    'json1.json': JSON.stringify({ name: 'json1', type: 1, jsonPath: '$.url' })
  });
  const s2 = new JxStore({ configDir: withApi.configDir, rootDir: withApi.root });
  await s2.load();
  assert.equal(s2.t4Parses({ baseUrl: 'http://x', token: 'abc' })[0].url, 'http://x/parse/abc/json1?url=');
});

test('JX：播放兜底只认直链，web 跳转不会被误当成媒体', async () => {
  const { root, configDir } = await tempConfig({
    'direct.js': `const jx = { type: 1, ext: { flag: ['qq'] } };
      async function lazy(input) { return { url: 'https://cdn.example/a.m3u8' }; }`,
    'web.js': `const jx = { type: 0, ext: { flag: ['qq'] } };
      async function lazy(input) { return 'redirect://https://p.example/player?url=' + encodeURIComponent(input); }`
  });
  const store = new JxStore({ configDir, rootDir: root });
  await store.load();
  const out = await store.parseFor('https://v.qq.com/x/1.html', { flag: 'qq' });
  assert.equal(out.name, 'direct');
  assert.equal(out.url, 'https://cdn.example/a.m3u8');
});

test('JX：getHtml / axios / qs 兼容 drpy 规则常见写法', async () => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ url: 'https://cdn.example/compat.m3u8', body }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const { root, configDir } = await tempConfig({
    'compat.js': `
      const { getHtml } = $.require('./_lib.request.js');
      const jx = { type: 1 };
      async function lazy(input) {
        const a = await getHtml({ url: 'http://127.0.0.1:${port}/html', method: 'POST', data: qs.stringify({ u: input }) });
        const b = await axios.post('http://127.0.0.1:${port}/axios', { u: input });
        if (a.data.url !== b.data.url) throw new Error('response mismatch');
        return { url: a.data.url };
      }
    `
  });
  try {
    const store = new JxStore({ configDir, rootDir: root, config: { allowPrivate: true } });
    await store.load();
    const out = await store.parse('compat', 'https://v.qq.com/x/1.html', {});
    assert.equal(out.url, 'https://cdn.example/compat.m3u8');
  } finally {
    server.close();
  }
});

test('JX：CommonJS .cjs 的 module.exports 也能注册', async () => {
  const { root, configDir } = await tempConfig({
    'cjs.cjs': `
      module.exports = {
        jx: { type: 1, ext: { flag: ['qq'] }, url: '' },
        lazy: async (input) => ({ url: 'https://cdn.example/cjs.m3u8' })
      };
    `
  });
  const store = new JxStore({ configDir, rootDir: root });
  await store.load();
  assert.equal(store.list()[0].name, 'cjs');
  const out = await store.parse('cjs', 'https://v.qq.com/x/1.html', {});
  assert.equal(out.url, 'https://cdn.example/cjs.m3u8');
});

test('JX：T4 配置原样下发 parses', () => {
  const registry = { list: () => [] };
  const parses = [{ name: 'web1', type: 0, url: 'http://x/parse/web1?url=', ext: { flag: ['qq'] } }];
  const cfg = buildT4Config({ registry, baseUrl: 'http://x', parses });
  assert.deepEqual(cfg.parses, parses);
});
