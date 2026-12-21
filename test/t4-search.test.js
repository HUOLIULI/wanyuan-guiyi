import test from 'node:test';
import assert from 'node:assert/strict';
import { handleT4, t4KeyOf } from '../src/server/t4.js';
import { parseFallbackDramaId, fallbackDramaSearch } from '../src/server/routes/hongguo.js';

test('T4 搜索按普通对象参数分发（短剧兜底调用形态）', async () => {
  const entry = {
    id: 'cat-niuer-duanjuxingya',
    name: '短剧|星芽',
    mediaType: 'video',
    enabled: true
  };
  let seen = null;
  const ctx = {
    registry: { list: () => [entry] },
    gateway: {
      search: async (args) => {
        seen = args;
        return { items: [{ id: '927', title: '闪婚：娇妻，乖乖受宠！' }], total: 1 };
      }
    },
    modules: null
  };

  const out = await handleT4(ctx, t4KeyOf(entry.id), { wd: '闪婚', pg: '1' });

  assert.equal(seen.keyword, '闪婚');
  assert.deepEqual(seen.sources, [entry.id]);
  assert.equal(out.list.length, 1);
  assert.equal(out.list[0].vod_name, '闪婚：娇妻，乖乖受宠！');
});


test('短剧兜底 ID 解析：带源 key、多个 ID、旧 xy 前缀', () => {
  assert.deepEqual(parseFallbackDramaId('fb:90201a70:927'), { key: '90201a70', ids: ['927'] });
  assert.deepEqual(parseFallbackDramaId('fb:90201a70:927,928'), { key: '90201a70', ids: ['927', '928'] });
  assert.deepEqual(parseFallbackDramaId('xy:927'), { key: t4KeyOf('cat-niuer-duanjuxingya'), ids: ['927'] });
  assert.equal(parseFallbackDramaId('927'), null);
  assert.equal(parseFallbackDramaId('fb:xxx:1'), null);
  assert.equal(parseFallbackDramaId('fb:90201a70:1,fb:fbd10a27:2'), null);
});


test('短剧兜底链：星芽空结果时跳到小猫', async () => {
  const star = { id: 'cat-niuer-duanjuxingya', name: '短剧|星芽', mediaType: 'video', enabled: true };
  const cat = { id: 'cat-niuer-duanjuqimiao', name: '短剧|小猫', mediaType: 'video', enabled: true };
  const ctx = {
    registry: { list: () => [star, cat] },
    gateway: {
      search: async ({ sources }) => (
        sources[0] === star.id
          ? { items: [], total: 0 }
          : { items: [{ id: '9', title: '小猫结果' }], total: 1 }
      )
    },
    modules: null,
    config: {}
  };

  const out = await fallbackDramaSearch(ctx, {}, '闪婚', 1);

  assert.equal(out.entry.id, cat.id);
  assert.equal(out.list[0].vod_id, `fb:${t4KeyOf(cat.id)}:9`);
  assert.equal(out.list[0].vod_name, '小猫结果');
});


test('短剧兜底链：先成功的源直接返回，不等慢源', async () => {
  const star = { id: 'cat-niuer-duanjuxingya', name: '短剧|星芽', mediaType: 'video', enabled: true };
  const cat = { id: 'cat-niuer-duanjuqimiao', name: '短剧|小猫', mediaType: 'video', enabled: true };
  const ctx = {
    registry: { list: () => [star, cat] },
    gateway: {
      search: async ({ sources }) => {
        if (sources[0] === cat.id) await new Promise((r) => setTimeout(r, 300));
        return { items: [{ id: '1', title: sources[0] === star.id ? '快源' : '慢源' }], total: 1 };
      }
    },
    modules: null,
    config: {}
  };

  const t0 = Date.now();
  const out = await fallbackDramaSearch(ctx, {}, '闪婚', 1);
  const cost = Date.now() - t0;

  assert.equal(out.entry.id, star.id);
  assert.equal(out.list[0].vod_name, '快源');
  assert.ok(cost < 200, `应早于慢源返回，实际 ${cost}ms`);
});


test('短剧兜底链：首选源在优先窗口内返回时，不被更快的兜底源抢走', async () => {
  const star = { id: 'cat-niuer-duanjuxingya', name: '短剧|星芽', mediaType: 'video', enabled: true };
  const cat = { id: 'cat-niuer-duanjuqimiao', name: '短剧|小猫', mediaType: 'video', enabled: true };
  const ctx = {
    registry: { list: () => [star, cat] },
    gateway: {
      search: async ({ sources }) => {
        if (sources[0] === star.id) await new Promise((r) => setTimeout(r, 200));
        return { items: [{ id: '1', title: sources[0] === star.id ? '首选' : '更快' }], total: 1 };
      }
    },
    modules: null,
    config: {}
  };

  const out = await fallbackDramaSearch(ctx, {}, '闪婚', 1);

  assert.equal(out.entry.id, star.id);
  assert.equal(out.list[0].vod_name, '首选');
});

test('短剧兜底链：首选源超过优先窗口时让兜底源接管', async () => {
  const star = { id: 'cat-niuer-duanjuxingya', name: '短剧|星芽', mediaType: 'video', enabled: true };
  const cat = { id: 'cat-niuer-duanjuqimiao', name: '短剧|小猫', mediaType: 'video', enabled: true };
  const ctx = {
    registry: { list: () => [star, cat] },
    gateway: {
      search: async ({ sources }) => {
        if (sources[0] === star.id) await new Promise((r) => setTimeout(r, 1500));
        return { items: [{ id: '1', title: sources[0] === star.id ? '慢首选' : '兜底' }], total: 1 };
      }
    },
    modules: null,
    config: {}
  };

  const t0 = Date.now();
  const out = await fallbackDramaSearch(ctx, {}, '闪婚', 1);
  const cost = Date.now() - t0;

  assert.equal(out.entry.id, cat.id);
  assert.ok(cost < 1600, `应在优先窗口后接管，实际 ${cost}ms`);
});
