import test from 'node:test';
import assert from 'node:assert/strict';
import { jitterDelay } from '../src/core/jitter.js';

test('调度抖动落在 ±pct 边界内且可复现', () => {
  assert.equal(jitterDelay(100_000, 0.1, () => 0), 90_000);
  assert.equal(jitterDelay(100_000, 0.1, () => 1), 110_000);
  assert.equal(jitterDelay(100_000, 0.1, () => 0.5), 100_000);
  assert.equal(jitterDelay(100_000, 0, () => 0.9), 100_000);
  // 比例被夹在 0～0.5，配置写错也不会把周期抖成负数或翻倍
  assert.equal(jitterDelay(100_000, 9, () => 0), 50_000);
});
