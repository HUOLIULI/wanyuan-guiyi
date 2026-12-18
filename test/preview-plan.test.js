/**
 * 预览计划：提交必须回到用户看过的快照，过期/超量要能被清理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PreviewPlanStore } from '../src/core/intake/plan-store.js';

test('预览计划：put 后能按 id 取回同一份 items', () => {
  const store = new PreviewPlanStore();
  const items = [{ id: 'a', entry: { id: 'a', name: 'A' } }];
  const saved = store.put({ items, summary: { total: 1 }, errors: [] });
  const got = store.get(saved.id);
  assert.equal(got.items[0].id, 'a');
  assert.deepEqual(got.items[0].entry, { id: 'a', name: 'A' });
  assert.ok(got.expiresAt > Date.now());
});

test('预览计划：过期后取不到', () => {
  let now = 1000;
  const store = new PreviewPlanStore({ ttlMs: 5000, now: () => now });
  const saved = store.put({ items: [{ id: 'a' }] });
  assert.ok(store.get(saved.id));
  now += 6000;
  assert.equal(store.get(saved.id), null);
});

test('预览计划：超过上限时淘汰最旧的一份', () => {
  const store = new PreviewPlanStore({ max: 2 });
  const first = store.put({ items: [] });
  store.put({ items: [] });
  store.put({ items: [] });
  assert.equal(store.size, 2);
  assert.equal(store.get(first.id), null);
});

test('预览计划：删除后不可再提交', () => {
  const store = new PreviewPlanStore();
  const saved = store.put({ items: [] });
  assert.equal(store.delete(saved.id), true);
  assert.equal(store.get(saved.id), null);
  assert.equal(store.delete(saved.id), false);
});
