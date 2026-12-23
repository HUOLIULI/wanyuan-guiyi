import test from 'node:test';
import assert from 'node:assert/strict';
import { bulkPatch, normalizeBulkPatch } from '../src/server/bulk.js';
import { applyEnabledState } from '../src/core/enabled-state.js';

/** 内存版注册表：实现 bulkPatch 用到的 get / patch / setEnabled。 */
function fakeRegistry(entries) {
  const map = new Map(entries.map((e) => [e.id, { ...e }]));
  return {
    get: (id) => map.get(id) || null,
    patch: (id, fields) => {
      const e = map.get(id);
      if (!e) return null;
      Object.assign(e, fields);
      return e;
    },
    setEnabled: (id, enabled, meta) => {
      const e = map.get(id);
      if (!e) return null;
      applyEnabledState(e, enabled, meta);
      return e;
    },
    all: () => [...map.values()]
  };
}

test('批量改分类：字典外的值直接拒，不写半条', () => {
  const registry = fakeRegistry([{ id: 'a', group: 'book', mediaType: 'novel' }]);
  assert.throws(() => bulkPatch(registry, { ids: ['a'], patch: { group: '玄幻' } }), /分类不在字典里/);
  assert.equal(registry.get('a').group, 'book');
});

test('批量改分类：不存在的 id 单独计数，其余照改', () => {
  const registry = fakeRegistry([
    { id: 'a', group: 'book', mediaType: 'novel' },
    { id: 'b', group: 'book', mediaType: 'novel' }
  ]);
  const r = bulkPatch(registry, { ids: ['a', 'b', 'nope'], patch: { group: 'comic' } });
  assert.equal(r.updated, 2);
  assert.deepEqual(r.missing, ['nope']);
  assert.deepEqual(r.ok, ['a', 'b']);
  assert.deepEqual(r.failed, [{ id: 'nope', error: '源不存在' }]);
  assert.equal(registry.get('a').group, 'comic');
});

test('批量改分类：空分类=按媒体类型重判，不留未分类', () => {
  const registry = fakeRegistry([{ id: 'a', group: 'comic', mediaType: 'novel' }]);
  bulkPatch(registry, { ids: ['a'], patch: { group: '' } });
  assert.equal(registry.get('a').group, 'book');
});

test('批量启停：缺 group/enabled 时明确报错，而不是静默不改', () => {
  assert.throws(() => normalizeBulkPatch({}), /group 或 enabled/);
  assert.deepEqual(normalizeBulkPatch({ enabled: false }), { enabled: false });
});
