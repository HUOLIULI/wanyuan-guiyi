import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EpgManager } from '../src/iptv/epg.js';

const NOW = Date.parse('2026-12-24T08:30:00+08:00');

function row(channel, title, start, stop) {
  return { channel, title, start, stop, desc: '' };
}

function source(id, name, { error = '' } = {}) {
  return { id, name, url: `https://example.com/${id}.xml`, enabled: true, error };
}

function cache(channels, programmes, { age = 0 } = {}) {
  return { channels, programmes, updatedAt: NOW - age };
}

test('tvg-id 自动对齐：频道名对不上也能用 M3U 的 tvg-id 找到节目单', () => {
  const m = new EpgManager({ configDir: '/tmp/wy-epg-unused' });
  m.state.sources = [source('a', '源 A')];
  m.cache.sources.a = cache(
    [{ id: '545932', names: ['CCTV-1 综合'] }],
    [row('545932', '早间新闻', NOW - 3600000, NOW + 3600000)]
  );
  const channels = [
    { name: '综合频道', tvgId: '545932', epgId: '' },
    { name: '综合频道', tvgId: '999999', epgId: '' }
  ];
  m.decorate(channels, NOW);
  assert.equal(channels[0].epg.now.title, '早间新闻');
  assert.equal(channels[0].epg.id, '545932');
  assert.equal(channels[1].epg, null);

  const guide = m.guide({ name: '综合频道', tvgId: '545932', at: NOW });
  assert.equal(guide.channelId, '545932');
  assert.equal(guide.total, 1);
  assert.equal(guide.now.title, '早间新闻');
  assert.equal(guide.sourceName, '源 A');
});

test('多节目单源优先级：同一频道只用排在前面的、真有节目的那个源，不跨源拼接', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-epg-priority-'));
  const m = new EpgManager({ configDir: dir });
  m.state.sources = [source('a', '源 A'), source('b', '源 B')];
  m.cache.sources.a = cache(
    [{ id: 'a1', names: ['同一频道'] }],
    [row('a1', 'A 节目', NOW - 1800000, NOW + 1800000)]
  );
  m.cache.sources.b = cache(
    [{ id: 'b1', names: ['同一频道'] }],
    [row('b1', 'B 节目', NOW - 1800000, NOW + 1800000)]
  );

  const first = m.decorate([{ name: '同一频道' }], NOW)[0];
  assert.equal(first.epg.now.title, 'A 节目');
  assert.equal(first.epg.sourceName, '源 A');
  assert.equal(first.epg.total, 1);

  const moved = await m.move('b', 'up');
  assert.equal(moved.moved, true);
  assert.equal(moved.to, 1);
  assert.equal(moved.sources[0].id, 'b');
  assert.equal(moved.sources[0].priority, 1);

  const second = m.decorate([{ name: '同一频道' }], NOW)[0];
  assert.equal(second.epg.now.title, 'B 节目');
  assert.equal(second.epg.sourceName, '源 B');
  assert.equal(second.epg.total, 1);

  const again = await m.move('b', 'up');
  assert.equal(again.moved, false);
  assert.equal(again.priority, 1);
  await fs.rm(dir, { recursive: true, force: true });
});

test('优先级回退：前面的源没这个台，或节目表过期时，才用后面的/旧的', () => {
  const m = new EpgManager({ configDir: '/tmp/wy-epg-unused' });
  m.state.sources = [source('a', '源 A'), source('b', '源 B')];
  m.cache.sources.a = cache([{ id: 'a1', names: ['同一频道'] }], []);
  m.cache.sources.b = cache(
    [{ id: 'b1', names: ['同一频道'] }],
    [row('b1', 'B 节目', NOW - 1800000, NOW + 1800000)]
  );
  assert.equal(m.decorate([{ name: '同一频道' }], NOW)[0].epg.now.title, 'B 节目');

  m.cache.sources.a = cache(
    [{ id: 'a1', names: ['同一频道'] }],
    [row('a1', 'A 旧节目', NOW - 1800000, NOW + 1800000)],
    { age: 49 * 3600000 }
  );
  m.index = null;
  m.matchCache.clear();
  assert.equal(m.decorate([{ name: '同一频道' }], NOW)[0].epg.now.title, 'B 节目');

  m.cache.sources.b.programmes = [];
  assert.equal(m.decorate([{ name: '同一频道' }], NOW)[0].epg.now.title, 'A 旧节目');
});

test('同名不同频道 ID：候选按源顺序排，节目单只来自最终选中的那个源', () => {
  const m = new EpgManager({ configDir: '/tmp/wy-epg-unused' });
  m.state.sources = [source('a', '源 A'), source('b', '源 B')];
  m.cache.sources.a = cache(
    [{ id: 'a1', names: ['CCTV-1 综合'] }],
    [row('a1', 'A 新闻', NOW - 1800000, NOW + 1800000)]
  );
  m.cache.sources.b = cache(
    [{ id: 'b1', names: ['CCTV-1 综合'] }],
    [row('b1', 'B 新闻', NOW - 1800000, NOW + 1800000)]
  );
  const list = m.candidates('CCTV1');
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((x) => x.sourceId), ['a', 'b']);
  const guide = m.guide({ name: 'CCTV1', at: NOW });
  assert.equal(guide.candidates, 2);
  assert.equal(guide.total, 1);
  assert.equal(guide.now.title, 'A 新闻');
});
