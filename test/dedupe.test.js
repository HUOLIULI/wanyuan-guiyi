import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeKey, duplicateGroups } from '../src/core/dedupe.js';

test('语义查重：剥掉清晰度/版本噪声，保留季号', () => {
  assert.equal(dedupeKey('【高清】庆余年 第二季（完结）'), dedupeKey('庆余年第二季 TXT精校版'));
  assert.notEqual(dedupeKey('庆余年 第一季'), dedupeKey('庆余年 第二季'));
  assert.equal(dedupeKey('   '), '');
});

test('语义查重：同组至少两条，默认跳过停用源', () => {
  const r = duplicateGroups([
    { key: 'a', id: 'a', name: '庆余年 第二季', kind: 'film', status: 'ok' },
    { key: 'b', id: 'b', name: '【高清】庆余年第二季', kind: 'film', status: 'ok' },
    { key: 'c', id: 'c', name: '庆余年 第一季', kind: 'film', status: 'ok' },
    { key: 'd', id: 'd', name: '孤勇者', kind: 'music', status: 'off' },
    { key: 'e', id: 'e', name: '孤勇者（高清）', kind: 'music', status: 'off' }
  ]);
  assert.equal(r.totalGroups, 1);
  assert.equal(r.totalSources, 2);
  assert.equal(r.groups[0].count, 2);
});
