import test from 'node:test';
import assert from 'node:assert/strict';
import { findFallback } from '../src/core/play-fallback.js';

function gateway(overrides = {}) {
  return {
    play: async () => ({ url: 'https://cdn.example.com/a.m3u8' }),
    search: async () => ({ items: [] }),
    detail: async () => ({ chapters: [{ id: 'c1', url: 'https://site.example.com/1' }] }),
    ...overrides
  };
}

test('跨源兜底：当前源可播时不搜其他源', async () => {
  let searched = false;
  const r = await findFallback(gateway({ search: async () => { searched = true; return { items: [] }; } }), {
    source: 's1', id: 'ep1', title: '测试剧'
  });
  assert.equal(r.ok, true);
  assert.equal(r.fallback, false);
  assert.equal(searched, false);
});

test('跨源兜底：当前源失败后按标题换源', async () => {
  const r = await findFallback(gateway({
    play: async (source) => {
      if (source === 's1') throw new Error('404');
      return { url: 'https://cdn.example.com/ok.m3u8', type: 'video' };
    },
    search: async () => ({ items: [
      { sourceId: 's1', id: 'x', title: '测试剧' },
      { sourceId: 's2', id: 'y', title: '测试剧', sourceName: '备用站' }
    ] })
  }), { source: 's1', id: 'ep1', title: '测试剧' });
  assert.equal(r.ok, true);
  assert.equal(r.fallback, true);
  assert.equal(r.sourceId, 's2');
  assert.equal(r.url, 'https://cdn.example.com/ok.m3u8');
});

test('跨源兜底：全部失败时返回错误和尝试记录', async () => {
  const r = await findFallback(gateway({
    play: async () => { throw new Error('403'); },
    search: async () => ({ items: [{ sourceId: 's2', id: 'y', title: '测试剧' }] })
  }), { source: 's1', id: 'ep1', title: '测试剧' });
  assert.equal(r.ok, false);
  assert.ok(r.tried.length >= 2);
  assert.match(r.error, /403|没有取到/);
});
