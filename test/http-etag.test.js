import test from 'node:test';
import assert from 'node:assert/strict';
import { sendJsonStable } from '../src/server/http.js';

function mockRes(headers = {}) {
  return {
    req: { headers },
    headers: {},
    status: 0,
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, extra = {}) {
      this.status = status;
      for (const [k, v] of Object.entries(extra)) this.headers[k.toLowerCase()] = v;
      return this;
    },
    end(body) { this.body = body; }
  };
}

test('稳定 JSON 带 ETag，If-None-Match 命中返回 304', () => {
  const payload = { code: 0, msg: 'ok', data: { sites: [{ key: 'a' }] } };
  const first = mockRes();
  sendJsonStable(first, 200, payload);
  assert.equal(first.status, 200);
  assert.match(first.headers.etag, /^"[0-9a-f]{16}"$/);

  const second = mockRes({ 'if-none-match': first.headers.etag });
  sendJsonStable(second, 200, payload);
  assert.equal(second.status, 304);
  assert.equal(second.body, undefined);

  const third = mockRes({ 'if-none-match': '"other"' });
  sendJsonStable(third, 200, payload);
  assert.equal(third.status, 200);
  assert.ok(third.body.length > 0);
});
