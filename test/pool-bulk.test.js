import test from 'node:test';
import assert from 'node:assert/strict';
import { Router } from '../src/server/http.js';
import { registerPool } from '../src/server/pool.js';

function fakeRegistry() {
  const map = new Map([['a', { id: 'a', group: 'book', mediaType: 'novel', enabled: false }]]);
  return {
    get: (id) => map.get(id) || null,
    patch: (id, fields) => {
      const e = map.get(id);
      if (!e) return null;
      Object.assign(e, fields);
      return e;
    },
    setEnabled: (id, enabled) => {
      const e = map.get(id);
      if (!e) return null;
      e.enabled = enabled;
      return e;
    }
  };
}

function bodyReq(body) {
  return {
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body));
    }
  };
}

async function callPoolBulk(body) {
  const router = new Router();
  registerPool(router, {
    registry: fakeRegistry(),
    gateway: { invalidate: async () => {} },
    configDir: ''
  });
  const matched = router.match('POST', '/api/v1/pool/bulk');
  assert.ok(matched, 'pool/bulk 路由未注册');
  return matched.route.handler(bodyReq(body), new URL('http://127.0.0.1/api/v1/pool/bulk'), matched.params);
}

test('源池批量启停：单条失效不中断，逐条返回 ok/failed', async () => {
  const r = await callPoolBulk({
    keys: ['reg:a', 'reg:nope', 'live:x'],
    patch: { enabled: true }
  });
  assert.equal(r.updated, 1);
  assert.deepEqual(r.ok, ['reg:a']);
  assert.deepEqual(r.missing, ['reg:nope']);
  assert.deepEqual(r.failed, [
    { id: 'reg:nope', error: '源不存在' },
    { id: 'live:x', error: '直播源支持未启用' }
  ]);
});

test('源池批量改分类：直播/猫源跳过，缺失条目逐条给出失败原因', async () => {
  const r = await callPoolBulk({
    keys: ['reg:a', 'reg:nope', 'live:x', 'cat:y'],
    patch: { group: 'comic' }
  });
  assert.equal(r.updated, 1);
  assert.deepEqual(r.ok, ['reg:a']);
  assert.deepEqual(r.failed, [{ id: 'reg:nope', error: '源不存在' }]);
  assert.deepEqual(r.skipped, ['live:x', 'cat:y']);
});
