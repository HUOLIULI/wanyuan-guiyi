import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkFeatures } from '../scripts/check-features.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

test('功能主表：计数、文件行号、路由与前端调用全部可核验', () => {
  const r = checkFeatures();
  assert.deepEqual(r.problems, [], r.problems.join('\n'));
  assert.equal(r.features, 190);
  assert.equal(r.entries, 383);
  assert.equal(r.actionEntries, 377);
  assert.equal(r.autoEntries, 6);
  assert.equal(r.calls, 111);
  assert.equal(r.routes, 183);
  assert.equal(r.visibility['默认可见'], 58);
  assert.equal(r.visibility['需展开或切换'], 320);
  assert.equal(r.visibility['仅深链可达'], 5);
  assert.equal(r.visibility['默认隐藏实际不可达'], 0);
  assert.equal(r.unreachable, 0);
});

test('巡检单条恢复/保护重新接线，且仍只走既有接口', () => {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/server/admin/features.json'), 'utf8'));
  const ids = new Set(data.features.flatMap((f) => (f.entries || []).map((e) => e.id)));
  assert.equal(ids.has('maintenance.patrol.e7'), true);
  assert.equal(ids.has('maintenance.patrol.e8'), true);
  const src = fs.readFileSync(path.join(ROOT, 'src/server/admin/app/45-patrol.js'), 'utf8');
  assert.match(src, /function\s+revivePatrolSource\s*\(/);
  assert.match(src, /function\s+togglePatrolKeep\s*\(/);
  assert.match(src, /\/api\/v1\/patrol\/revive/);
  assert.match(src, /\/api\/v1\/patrol\/keep/);
});
