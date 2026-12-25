import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalIdOf, identityOf } from '../src/core/identity.js';
import { duplicateGroups } from '../src/core/dedupe.js';

test('逻辑源身份：同站同路径稳定，路径/媒体类型不同则分开', () => {
  const a = { id: 'a', name: '站A', mediaType: 'novel', raw: { bookSourceUrl: 'https://Example.com/' } };
  const b = { id: 'b', name: '站A镜像', mediaType: 'novel', raw: { bookSourceUrl: 'https://example.com' } };
  const c = { id: 'c', name: '站A漫画', mediaType: 'comic', raw: { bookSourceUrl: 'https://example.com' } };
  const d = { id: 'd', name: '站A子路径', mediaType: 'novel', raw: { bookSourceUrl: 'https://example.com/sub' } };
  assert.equal(canonicalIdOf(a), canonicalIdOf(b));
  assert.notEqual(canonicalIdOf(a), canonicalIdOf(c));
  assert.notEqual(canonicalIdOf(a), canonicalIdOf(d));
});

test('逻辑源身份：无 URL 退回名称指纹，别名含名字/接入点/id', () => {
  const x = { id: 'x', name: '测试源（高清）', mediaType: 'novel', raw: { api: 'https://site.test/api.php' } };
  const sameName = { id: 'y', name: '测试源', mediaType: 'novel' };
  assert.equal(canonicalIdOf(x), canonicalIdOf({ ...x, id: 'z' }));
  assert.equal(canonicalIdOf(sameName), canonicalIdOf({ ...sameName, id: 'w' }));
  const id = identityOf(x);
  assert.equal(id.kind, 'site');
  assert.ok(id.aliases.includes('name:测试源'));
  assert.ok(id.aliases.includes('url:https://site.test/api.php'));
  assert.ok(id.aliases.includes('id:x'));
});

test('自动聚类：同站不同名、同名不同站都进候选，并标明原因', () => {
  const a = { key: 'a', id: 'a', name: '站A主源', kind: 'novel', canonicalId: 'src_site' };
  const b = { key: 'b', id: 'b', name: '站A镜像', kind: 'novel', canonicalId: 'src_site' };
  const c = { key: 'c', id: 'c', name: '同一部', kind: 'novel', canonicalId: 'src_one' };
  const d = { key: 'd', id: 'd', name: '同一部（高清）', kind: 'novel', canonicalId: 'src_two' };
  const e = { key: 'e', id: 'e', name: '无关源', kind: 'novel', canonicalId: 'src_other' };
  const r = duplicateGroups([a, b, c, d, e]);
  assert.equal(r.totalGroups, 2);
  const byReason = Object.fromEntries(r.groups.map((g) => [g.reason, g]));
  assert.equal(byReason.site.count, 2);
  assert.equal(byReason.name.count, 2);
  assert.equal(byReason.site.items[0].canonicalId, 'src_site');
});
