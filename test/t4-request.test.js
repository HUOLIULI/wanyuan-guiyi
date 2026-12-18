import test from 'node:test';
import assert from 'node:assert/strict';
import { buildT4ForRequest } from '../src/server/export.js';

test('T4 请求适配层把 cat 映射为分类，并走同一份配置构建器', async () => {
  const entries = [
    { id: 'book-1', name: '书源', engine: 'legado', mediaType: 'novel', enabled: true, channel: 'pure', group: 'book', raw: { searchUrl: '/s' } },
    { id: 'film-1', name: '影视源', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', group: 'film', raw: {} }
  ];
  const ctx = {
    config: { token: 'tok' },
    configDir: '/tmp/wanyuan-t4-request-does-not-exist',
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
  };
  const out = await buildT4ForRequest(ctx, {
    baseUrl: 'http://127.0.0.1:7788',
    query: new URLSearchParams('cat=book&quality=all')
  });
  assert.equal(out.count, 1);
  assert.equal(out.data.sites[0].wanyuanId, 'book-1');
  assert.match(out.data.sites[0].name, /\[书\]/);
});
