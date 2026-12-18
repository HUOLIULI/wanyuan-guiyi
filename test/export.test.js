/**
 * 导出契约：三条裸路由、两种壳子形态、成人闸门。
 *
 * 这些是管理台公告与壳子下载的共同底座。以前 /api/v1/export 公告 438 条，
 * /export/tvbox.json 却是 404，且 TVBox 与 T4 输出同一份 T4 形态，用户无法判断
 * “我该填哪个”。这里把「地址存在」「形态不同」「默认不出成人」钉死。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EXPORT_ROUTES,
  buildExportPayload,
  exportOptions,
  pickEntries
} from '../src/server/export.js';

const entries = [
  { id: 'book-1', name: '书源一', mediaType: 'novel', engine: 'legado', enabled: true, channel: 'pure', raw: { searchUrl: '/s?q=' } },
  { id: 'film-1', name: '影视一', mediaType: 'video', engine: 'drpy3', enabled: true, channel: 'pure', raw: {} },
  { id: 'film-off', name: '停用影视', mediaType: 'video', engine: 'drpy3', enabled: false, channel: 'pure', raw: {} },
  { id: 'adult-1', name: '圣人源', mediaType: 'video', engine: 'drpy3', enabled: true, channel: 'adult', raw: {} }
];

function makeCtx() {
  return {
    config: { token: 'tok' },
    configDir: '/tmp/wanyuan-export-does-not-exist',
    gateway: {},
    jx: null,
    registry: {
      list(opts = {}) {
        return entries.filter((e) => {
          if (opts.enabled !== undefined && (e.enabled !== false) !== opts.enabled) return false;
          if (opts.channel && opts.channel !== 'all' && e.channel !== opts.channel) return false;
          return true;
        });
      }
    }
  };
}

test('三条裸导出路由都注册且格式不混用', () => {
  assert.equal(EXPORT_ROUTES['/export/t4.json'].kind, 't4');
  assert.equal(EXPORT_ROUTES['/export/tvbox.json'].kind, 'tvbox');
  assert.equal(EXPORT_ROUTES['/export/legado.json'].kind, 'legado');
  assert.equal(EXPORT_ROUTES['/export/t4-adult.json'].channel, 'adult');
});

test('T4 导出写 /t4，TVBox 导出写 /api，不能同内容重名', () => {
  const ctx = makeCtx();
  const opts = { baseUrl: 'http://127.0.0.1:7788', token: 'tok', channel: 'pure', exclude: null };
  const t4 = buildExportPayload(ctx, 't4', opts);
  const tv = buildExportPayload(ctx, 'tvbox', opts);

  assert.equal(t4.count, 2);
  assert.equal(tv.count, 2);
  for (const s of t4.data.sites) assert.match(s.api, /^http:\/\/127\.0\.0\.1:7788\/t4\/tok\//);
  for (const s of tv.data.sites) {
    assert.match(s.api, /^http:\/\/127\.0\.0\.1:7788\/api\/tok\//);
    assert.ok(!s.api.includes('/t4/'), s.api);
  }
  // 同一源在两份配置里 key 相同，壳子收藏不漂移
  assert.deepEqual(t4.data.sites.map((s) => s.key), tv.data.sites.map((s) => s.key));
});

test('默认纯净口径不包含圣人源，停用源默认也不出', () => {
  const ctx = makeCtx();
  const pure = pickEntries(ctx, { channel: 'pure' });
  assert.deepEqual(pure.map((e) => e.id), ['book-1', 'film-1']);
  const withDisabled = pickEntries(ctx, { channel: 'pure', includeDisabled: true });
  assert.ok(withDisabled.some((e) => e.id === 'film-off'));
  const adult = pickEntries(ctx, { channel: 'adult' });
  assert.deepEqual(adult.map((e) => e.id), ['adult-1']);
});

test('成人出口关闭时，显式 channel=adult/all 直接 403，不生成配置', async () => {
  const ctx = makeCtx();
  ctx.channels = {
    isOpen: () => false,
    assertOpen: () => {
      const err = new Error('圣人出口未启用');
      err.status = 403;
      throw err;
    }
  };
  await assert.rejects(() => exportOptions(ctx, new URLSearchParams('channel=adult'), {}), /圣人出口未启用|403/);
  await assert.rejects(() => exportOptions(ctx, new URLSearchParams('channel=all'), {}), /圣人出口未启用|403/);
});

test('Legado 导出只保留有书源结构的源', () => {
  const ctx = makeCtx();
  const out = buildExportPayload(ctx, 'legado', {
    board: 'legado', channel: 'pure', exclude: null
  });
  assert.equal(out.count, 1);
  assert.equal(out.data[0].searchUrl, '/s?q=');
});

test('Legado 导出不会把缺 raw 的源写成空对象', () => {
  const ctx = makeCtx();
  ctx.registry = {
    list: () => [{ id: 'bad-book', name: '坏书源', mediaType: 'novel', engine: 'legado', enabled: true, channel: 'pure' }]
  };
  const out = buildExportPayload(ctx, 'legado', { board: 'legado', channel: 'pure', exclude: null });
  assert.equal(out.count, 0);
  assert.equal(out.data.length, 0);
  assert.equal(out.skipped[0].id, 'bad-book');
});
