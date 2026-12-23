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
  assert.equal(r.visibility['默认可见'], 53);
  assert.equal(r.visibility['需展开或切换'], 325);
  assert.equal(r.visibility['仅深链可达'], 5);
  assert.equal(r.visibility['默认隐藏实际不可达'], 0);
  assert.equal(r.unreachable, 0);
});
