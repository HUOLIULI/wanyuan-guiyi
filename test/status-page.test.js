import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStatus } from '../src/server/status.js';

test('公开状态页只出聚合数字，不回显 token / 源地址', () => {
  const ctx = {
    version: '1.3.0',
    registry: {
      list: () => [
        { id: 'a', name: '源A', enabled: true, url: 'https://secret.example/a' },
        { id: 'b', name: '源B', enabled: false, url: 'https://secret.example/b' }
      ]
    },
    modules: { list: () => [{ id: 'm1', enabled: true }, { id: 'm2', enabled: false }] },
    accessLog: { stats: () => ({ total: 7, byStatus: { 200: 6, 500: 1 }, topRoutes: [{ path: '/t4.json', count: 6 }] }) },
    accessHistory: { total: 12, failed: 2, failRate: 16.7 },
    healthCache: { sources: { a: { ok: true }, b: { ok: false } } },
    config: { token: 'super-secret-token' }
  };
  const html = renderStatus(ctx);
  assert.match(html, /源池/);
  assert.match(html, /1 \/ 2/);
  assert.match(html, /1 正常 \/ 1 失败/);
  assert.match(html, /\/t4\.json/);
  assert.match(html, /近 7 天访问/);
  assert.match(html, /12 次 \/ 失败 2/);
  assert.equal(html.includes('super-secret-token'), false);
  assert.equal(html.includes('secret.example'), false);
  assert.equal(html.includes('源A'), false);
});
