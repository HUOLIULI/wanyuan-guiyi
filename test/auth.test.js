/**
 * 模块前端鉴权：/m/music/ 的 HTML 带 ?token= 能打开，但页面里的 css/js 是绝对路径，
 * 浏览器请求它们时不会带 query。没有 Cookie 兜底时，LX 页面就是一堆无样式裸 HTML。
 * 这里钉死：Cookie 往返、大小写、URL 编码、错误值都不放行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { authCookie, checkAuth, readAuthCookie } from '../src/server/http.js';

function reqWithCookie(cookie) {
  return { headers: cookie ? { cookie } : {}, socket: {} };
}
function urlOf(q = '') {
  return new URL(`http://127.0.0.1:7788/m/music/${q}`);
}

test('authCookie 是 HttpOnly/SameSite=Lax，且值可还原', () => {
  const header = authCookie('a b&c');
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  assert.match(header, /wy_token=a%20b%26c/);
  assert.equal(readAuthCookie(reqWithCookie(header)), 'a b&c');
});

test('checkAuth 接受模块页种下的 Cookie', () => {
  const req = reqWithCookie(authCookie('wy-secret'));
  assert.equal(checkAuth(req, urlOf(), 'wy-secret'), true);
  assert.equal(checkAuth(req, urlOf(), 'other'), false);
});

test('checkAuth 不让误判的路径段顶掉有效 Cookie', () => {
  const req = reqWithCookie(authCookie('wy-secret'));
  // /api/custom-source/list 会被 /api/<token>/<key> 路由误读成 pathToken=custom-source；
  // 此时正确的 Cookie 仍然必须放行，否则 LX 页面的自定义源列表直接 401。
  assert.equal(checkAuth(req, urlOf(), 'wy-secret', 'custom-source'), true);
});

test('checkAuth 仍接受 query / Bearer / 路径 token', () => {
  const bare = { headers: {}, socket: {} };
  assert.equal(checkAuth(bare, urlOf('?token=abc'), 'abc'), true);
  assert.equal(checkAuth({ headers: { authorization: 'Bearer abc' }, socket: {} }, urlOf(), 'abc'), true);
  assert.equal(checkAuth(bare, urlOf(), 'abc', 'abc'), true);
  assert.equal(checkAuth(bare, urlOf('?token=bad'), 'abc'), false);
});

test('损坏的 Cookie 不抛异常也不放行', () => {
  const req = reqWithCookie('wy_token=%E0%A4%A; other=1');
  assert.equal(readAuthCookie(req), '');
  assert.equal(checkAuth(req, urlOf(), 'abc'), false);
});
