import test from 'node:test';
import assert from 'node:assert/strict';
import { checkFeatures } from '../scripts/check-features.mjs';

test('功能主表：计数、文件行号、路由与前端调用全部可核验', () => {
  const r = checkFeatures();
  assert.deepEqual(r.problems, [], r.problems.join('\n'));
  assert.equal(r.features, 189);
  assert.equal(r.entries, 383);
  assert.equal(r.actionEntries, 377);
  assert.equal(r.autoEntries, 6);
  assert.equal(r.calls, 110);
  assert.equal(r.routes, 183);
});
