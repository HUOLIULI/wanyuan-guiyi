/** T4 / DSPlayer 黑盒契约：字段、key、api、播放闸门、成人闸门。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildT4ForRequest } from '../src/server/export.js';
import { buildT4Config, playResponse } from '../src/server/t4.js';

const entries = [
  { id: 'book-1', name: '书源', engine: 'legado', mediaType: 'novel', enabled: true, channel: 'pure', group: 'book', raw: { searchUrl: '/s' } },
  { id: 'film-good', name: '影视好', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', group: 'film', raw: {} },
  { id: 'film-bad', name: '影视无播放证据', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', group: 'film', raw: {} }
];

async function makeCtx() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-t4-contract-'));
  await fs.writeFile(path.join(dir, 'health.json'), JSON.stringify({
    at: Date.now(),
    sources: {
      'book-1': { ok: true, at: Date.now() },
      'film-good': { ok: true, at: Date.now(), play: 1, playOk: 1, playAt: Date.now() },
      'film-bad': { ok: true, at: Date.now(), play: 0, playOk: 0, playStatus: 'error', playAt: Date.now() }
    }
  }));
  return {
    dir,
    ctx: {
      config: { token: 'tok', quality: { requirePlayForVideo: false, allowNeedsParse: true } },
      configDir: dir,
      gateway: {},
      jx: null,
      registry: {
        list(opts = {}) {
          return entries.filter((e) => {
            if (opts.enabled !== undefined && (e.enabled !== false) !== opts.enabled) return false;
            if (opts.channel && opts.channel !== 'all' && e.channel !== opts.channel) return false;
            if (opts.group && e.group !== opts.group) return false;
            return true;
          });
        }
      }
    }
  };
}

test('T4 顶层字段与 site 契约稳定', async () => {
  const { ctx, dir } = await makeCtx();
  const out = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted') });
  assert.equal(out.count, 3);
  for (const key of ['spider', 'sites', 'parses', 'lives', 'wallpaper', 'flag']) assert.ok(key in out.data, key);
  assert.ok(Array.isArray(out.data.parses));
  for (const site of out.data.sites) {
    assert.ok(site.key && site.key.length >= 8, site.key);
    assert.equal(site.type, 4);
    assert.match(site.api, /^http:\/\/127\.0\.0\.1:7788\/t4\/tok\//);
    assert.ok(site.wanyuanId);
    assert.ok(site['类型']);
  }
  await fs.rm(dir, { recursive: true, force: true });
});

test('T4 播放闸门只放行有播放证据的影视/听书源', async () => {
  const { ctx, dir } = await makeCtx();
  const out = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted&play=1') });
  assert.deepEqual(out.data.sites.map((s) => s.wanyuanId).sort(), ['book-1', 'film-good']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('成人出口未开启时，T4 显式 all/adult 直接 403', async () => {
  const { ctx, dir } = await makeCtx();
  ctx.channels = { isOpen: () => false, assertOpen: () => { throw Object.assign(new Error('未开启'), { status: 403 }); } };
  await assert.rejects(
    () => buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('channel=all') }),
    /未开启|403/
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test('RSS 适配器不声明可搜索（即使 raw 带 searchUrl）', () => {
  const cfg = buildT4Config({
    baseUrl: 'http://127.0.0.1:7788',
    token: 'tok',
    registry: {
      list: () => [{ id: 'rss-1', name: '短剧RSS', engine: 'legado-rss', mediaType: 'rss', enabled: true, channel: 'pure', raw: { searchUrl: '/s' } }]
    }
  });
  assert.equal(cfg.sites.length, 1);
  assert.equal(cfg.sites[0].searchable, 0);
});

test('猫源搜索证据：实测 0 条只关 searchable，不挡首页/分类', () => {
  const cfg = buildT4Config({
    baseUrl: 'http://127.0.0.1:7788',
    token: 'tok',
    registry: {
      list: () => [
        { id: 'cat-empty', name: '猫源空搜', engine: 'catvod', mediaType: 'video', enabled: true, channel: 'pure', raw: { searchable: true } },
        { id: 'cat-ok', name: '猫源能搜', engine: 'catvod', mediaType: 'video', enabled: true, channel: 'pure', raw: { searchable: true } },
        { id: 'cat-nosearch', name: '猫源无搜索', engine: 'catvod', mediaType: 'video', enabled: true, channel: 'pure', raw: { searchable: false } }
      ]
    },
    searchOff: new Set(['cat-empty'])
  });
  const byId = Object.fromEntries(cfg.sites.map((s) => [s.wanyuanId, s]));
  assert.equal(byId['cat-empty'].searchable, 0);
  assert.equal(byId['cat-empty'].filterable, 1);
  assert.equal(byId['cat-ok'].searchable, 1);
  assert.equal(byId['cat-nosearch'].searchable, 0);
});


test('T4 播放：磁力链接原样透传，不做 HTTP 解析', async () => {
  const calls = [];
  const ctx = {
    config: { token: 'tok' },
    gateway: {
      async play(id, opts) {
        calls.push({ id, opts });
        return { url: 'magnet:?xt=urn:btih:abc&dn=movie', parse: 0, headers: {} };
      }
    },
    jx: { hasRules: () => true, parseFor: async () => { throw new Error('不应调用 JX'); } }
  };
  const r = await playResponse(ctx, 'film-good', { play: '正片$magnet:?xt=urn:btih:abc&dn=movie', flag: '磁力' }, { mediaType: 'video' }, 'http://127.0.0.1:7788');
  assert.equal(r.parse, 0);
  assert.equal(r.url, 'magnet:?xt=urn:btih:abc&dn=movie');
  assert.equal(r.protocol, 'magnet');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.id, 'magnet:?xt=urn:btih:abc&dn=movie');
});
