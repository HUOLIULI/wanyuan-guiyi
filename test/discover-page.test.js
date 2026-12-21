import test from 'node:test';
import assert from 'node:assert/strict';
import { Gateway } from '../src/core/gateway.js';

// 发现页必须真分页：第一页 / 第二页不能是同一批书，翻到底要明确停止。
test('discover 按 page 切片，第二页与第一页不重复', async () => {
  const picked = [
    ['觅涯', 'novel'], ['山海', 'novel'], ['笔趣阁', 'novel'], ['红袖招', 'novel'],
    ['动漫屋', 'comic'], ['豆包漫画', 'comic'], ['哔哩哔哩听书', 'audio'], ['275听书', 'audio']
  ];
  const registry = {
    list() {
      return picked.map(([name, mediaType], i) => ({ id: `s${i}`, name, mediaType, enabled: true, channel: 'pure' }));
    }
  };
  const gateway = new Gateway({ registry });
  gateway.home = async (id) => {
    const index = Number(String(id).slice(1));
    const type = picked[index][1];
    return {
      items: Array.from({ length: 30 }, (_, k) => ({
        id: `${id}-${k}`,
        title: `${type}书${index}-${k}`,
        author: `作者${k}`,
        cover: 'https://example.test/cover.jpg',
        lastChapter: `第${k}章`
      }))
    };
  };
  const first = await gateway.discover({ limit: 12, page: 1 });
  const second = await gateway.discover({ limit: 12, page: 2 });
  const third = await gateway.discover({ limit: 12, page: 3 });
  const ids = (d) => d.sections.flatMap((s) => s.items.map((x) => x.id));
  assert.equal(first.page, 1);
  assert.equal(first.hasMore, true);
  assert.equal(second.page, 2);
  assert.equal(second.featured, null);
  assert.equal(ids(first).filter((id) => ids(second).includes(id)).length, 0);
  assert.equal(third.hasMore, false);
});
