import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway } from '../src/core/gateway.js';

test('聚合搜索：同作品跨源合并为一条，并保留 sources 供换源', async () => {
  const entries = [
    { id: 's1', name: '源一', enabled: true, mediaType: 'video', engine: 'drpy3', channel: 'pure' },
    { id: 's2', name: '源二', enabled: true, mediaType: 'video', engine: 'drpy3', channel: 'pure' }
  ];
  const registry = {
    list: () => entries,
    get: (id) => entries.find((e) => e.id === id) || null
  };
  const gateway = new Gateway({ registry, config: {}, logger: null });
  gateway.runtime = async (id) => ({
    adapter: { capabilities: () => ({ search: true }) },
    call: async () => ({
      items: id === 's1'
        ? [{ title: '庆余年 第一季 高清', author: '猫腻', id: 'a' }, { title: '庆余年·第一季', author: '猫腻', id: 'a2' }]
        : [{ title: '庆余年第一季', author: '猫腻', id: 'b' }, { title: '别的剧', author: '' }]
    })
  });
  const out = await gateway.search({ keyword: '庆余年', limit: 20 });
  assert.equal(out.collapsed, 1);
  const hit = out.items.find((x) => /庆余年/.test(x.title));
  assert.ok(hit);
  assert.equal(hit.sourceCount, 2);
  assert.equal(hit.sources.length, 2);
  assert.deepEqual(hit.sources.map((s) => s.id).sort(), ['s1', 's2']);
  assert.ok(hit.sources.every((s) => s.itemId), '换源需要带各源自己的条目 ID');
  assert.ok(out.items[0].title.includes('庆余年'));
});

test('聚合搜索：limit 截断但保留 total/hasMore，同一源内重复标题不虚增 sourceCount', async () => {
  const entries = [
    { id: 's1', name: '源一', enabled: true, mediaType: 'video', engine: 'drpy3', channel: 'pure' },
    { id: 's2', name: '源二', enabled: true, mediaType: 'video', engine: 'drpy3', channel: 'pure' }
  ];
  const registry = { list: () => entries, get: (id) => entries.find((e) => e.id === id) || null };
  const gateway = new Gateway({ registry, config: {}, logger: null });
  gateway.runtime = async (id) => ({
    adapter: { capabilities: () => ({ search: true }) },
    call: async () => ({
      items: id === 's1'
        ? [{ title: '庆余年 第一季', id: 'a' }, { title: '庆余年 第二季', id: 'a2' }]
        : [{ title: '庆余年第一季', id: 'b' }, { title: '别的剧', id: 'c' }]
    })
  });
  const all = await gateway.search({ keyword: '庆余年', limit: 0 });
  const hit = all.items.find((x) => /庆余年/.test(x.title));
  assert.equal(hit.sourceCount, 2);
  assert.equal(all.total, 2);
  assert.equal(all.hasMore, false);
  const one = await gateway.search({ keyword: '庆余年', limit: 1 });
  assert.equal(one.items.length, 1);
  assert.equal(one.total, 2);
  assert.equal(one.count, 1);
  assert.equal(one.hasMore, true);
});
