/**
 * 代理凭证隔离：跨域目标不能收到源站 Cookie/Authorization。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeProxyHeaders } from '../src/core/gateway.js';

const headers = {
  Cookie: 'sid=secret',
  Authorization: 'Bearer secret',
  Referer: 'https://www.example.com/book',
  'User-Agent': 'WanYuan',
  'X-Api-Key': 'secret'
};
const entry = { url: 'https://example.com/api.php/provide/vod' };

test('同站目标保留凭证头', () => {
  assert.deepEqual(sanitizeProxyHeaders(headers, 'https://example.com/img/a.jpg', entry), headers);
});

test('源站子域保留凭证头', () => {
  assert.deepEqual(sanitizeProxyHeaders(headers, 'https://img.example.com/a.jpg', entry), headers);
});

test('跨域目标剥离 Cookie/Authorization/自定义密钥', () => {
  const out = sanitizeProxyHeaders(headers, 'https://evil.test/steal', entry);
  assert.equal(out.Cookie, undefined);
  assert.equal(out.Authorization, undefined);
  assert.equal(out['X-Api-Key'], undefined);
  assert.equal(out.Referer, headers.Referer);
});

test('显式 mediaHosts 允许跨域媒体带凭证', () => {
  const withCdn = { ...entry, mediaHosts: ['cdn.example.net'] };
  assert.deepEqual(sanitizeProxyHeaders(headers, 'https://cdn.example.net/a.jpg', withCdn), headers);
});

test('未知/非法目标不携带任何请求头', () => {
  assert.deepEqual(sanitizeProxyHeaders(headers, 'not-a-url', entry), {});
});
