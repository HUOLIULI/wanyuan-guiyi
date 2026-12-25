/**
 * 订阅路由不能丢字段：新建时 body.enabled 若不透传，manager 会把「先登记、稍后再开」
 * 的订阅静默改成启用，定时刷新立刻开跑并推高失败告警。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { Router } from '../src/server/http.js';
import { registerSubs } from '../src/server/subs.js';

function bodyReq(payload) {
  const req = Readable.from([Buffer.from(JSON.stringify(payload))]);
  req.headers = { 'content-type': 'application/json' };
  return req;
}

function makeRouter(calls) {
  const router = new Router();
  registerSubs(router, {
    subs: {
      status: () => ({ total: 0 }),
      list: () => [],
      add: async (input) => {
        calls.push(input);
        return { id: 'sub-x', ...input, existed: false };
      },
      refreshAll: async () => ({}),
      refreshOne: async () => ({}),
      setEnabled: async () => ({}),
      remove: async () => true
    }
  });
  return router;
}

async function invoke(router, method, pathname, payload) {
  const hit = router.match(method, pathname);
  assert.ok(hit, `路由未注册：${method} ${pathname}`);
  return hit.route.handler(bodyReq(payload), new URL(`http://127.0.0.1${pathname}`), hit.params);
}

test('POST /api/v1/subs 透传 enabled=false', async () => {
  const calls = [];
  const router = makeRouter(calls);
  await invoke(router, 'POST', '/api/v1/subs', { url: 'https://example.com/tvbox.json', name: '测试', enabled: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].enabled, false);
});

test('POST /api/v1/subs 默认启用（不传 enabled 时为 true）', async () => {
  const calls = [];
  const router = makeRouter(calls);
  await invoke(router, 'POST', '/api/v1/subs', { url: 'https://example.com/tvbox.json' });
  assert.equal(calls[0].enabled, true);
});
