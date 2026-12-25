import test from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter, isOutboundPath } from '../src/server/rate-limit.js';

test('出口限流按窗口计数并在窗口后恢复', () => {
  const rl = new RateLimiter({ limit: 2, windowMs: 1000 });
  const t = 1_000_000;
  assert.equal(rl.hit('ip', t).ok, true);
  assert.equal(rl.hit('ip', t + 1).ok, true);
  const blocked = rl.hit('ip', t + 2);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfter, 1);
  assert.equal(rl.hit('ip', t + 1001).ok, true);
  assert.equal(rl.hit('other', t + 2).ok, true);
});

test('限流只覆盖出口，不覆盖管理 API', () => {
  for (const p of ['/t4.json', '/t4/abc', '/api/abc/search', '/api.php/provide/vod', '/json/all.json', '/novel/x']) {
    assert.equal(isOutboundPath(p), true, p);
  }
  for (const p of ['/api/v1/health', '/api/v1/backups', '/admin', '/app', '/status']) {
    assert.equal(isOutboundPath(p), false, p);
  }
});
