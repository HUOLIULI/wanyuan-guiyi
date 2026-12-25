import test from 'node:test';
import assert from 'node:assert/strict';
import { SCORE_WEIGHTS, scoreSource, scoreSources } from '../src/core/source-score.js';

const now = Date.parse('2026-12-24T02:00:00Z');

test('四因子评分：高可用低延迟高稳定高新鲜拿高分', () => {
  const r = scoreSource({
    entry: { id: 'a', name: 'A', enabled: true },
    row: { ok: true, at: now, ms: 100, fail: [] },
    access: { total: 10, failed: 0, avgMs: 100, maxFailStreak: 0, lastAt: now },
    now
  });
  assert.equal(r.coldStart, false);
  assert.equal(r.evidence, 'mixed');
  assert.ok(r.score >= 90, `score=${r.score}`);
  assert.equal(r.factors.availability, 100);
  assert.equal(r.factors.stability, 100);
  assert.equal(r.factors.freshness, 100);
});

test('四因子评分：连续失败降稳定性，失败样本降可用率', () => {
  const r = scoreSource({
    entry: { id: 'b', name: 'B' },
    row: { ok: false, at: now, ms: 4000, fail: ['search', 'detail'] },
    access: { total: 10, failed: 8, avgMs: 4000, maxFailStreak: 5, lastAt: now },
    now
  });
  assert.ok(r.score < 50, `score=${r.score}`);
  assert.equal(r.factors.availability, 20);
  assert.equal(r.factors.stability, 0);
});

test('四因子评分：无体检无访问是冷启动，给中性分并显式标记', () => {
  const r = scoreSource({ entry: { id: 'c', name: 'C' }, now });
  assert.equal(r.coldStart, true);
  assert.equal(r.evidence, 'cold');
  assert.equal(r.score, 50);
  assert.equal(r.samples, 0);
});

test('四因子评分：只有体检时用体检时间算新鲜度，旧记录会降分', () => {
  const fresh = scoreSource({ entry: { id: 'd' }, row: { ok: true, at: now, ms: 200 }, now });
  const old = scoreSource({ entry: { id: 'd' }, row: { ok: true, at: now - 14 * 86_400_000, ms: 200 }, now });
  assert.ok(fresh.score > old.score);
  assert.ok(fresh.factors.freshness > old.factors.freshness);
});

test('四因子排序：按分数降序，冷启动排后面但不隐藏', () => {
  const entries = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }];
  const r = scoreSources(entries, { b: { ok: true, at: now, ms: 120 } }, [
    { id: 'a', total: 10, failed: 0, avgMs: 100, maxFailStreak: 0, lastAt: now }
  ], { now });
  assert.equal(r.total, 3);
  assert.equal(r.coldStart, 1);
  assert.deepEqual(r.items.map((x) => x.id), ['a', 'b', 'c']);
  assert.equal(r.average > 0, true);
  assert.equal(Object.keys(SCORE_WEIGHTS).length, 4);
});
