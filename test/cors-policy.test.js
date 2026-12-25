/**
 * CORS 策略：默认 `*`（既有壳子兼容），可切来源白名单或关闭。
 *
 * 为什么默认不收紧跟：DSPlayer/TVBox/网页播放器都从任意来源拉出口，
 * 默认收紧会一次性打断所有既有部署；收紧是显式配置动作。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { corsHeaders, configureCors, normalizeCorsPolicy, currentCorsPolicy } from '../src/server/http.js';

test('归一化：默认 *、数组白名单、关闭', () => {
  assert.equal(normalizeCorsPolicy(undefined), '*');
  assert.equal(normalizeCorsPolicy(''), '*');
  assert.equal(normalizeCorsPolicy('*'), '*');
  assert.deepEqual(normalizeCorsPolicy(['https://a.example', ' http://127.0.0.1:7788 ']), ['https://a.example', 'http://127.0.0.1:7788']);
  assert.deepEqual(normalizeCorsPolicy('https://only.example'), ['https://only.example']);
  assert.equal(normalizeCorsPolicy(false), false);
  assert.equal(normalizeCorsPolicy('off'), false);
  assert.deepEqual(normalizeCorsPolicy([]), '*', '空数组退回 * 而不是意外全禁');
});

test('默认策略：原有行为不变，任何来源都拿到 *', () => {
  configureCors(undefined);
  const h = corsHeaders('https://any.example');
  assert.equal(h['Access-Control-Allow-Origin'], '*');
  assert.equal(h['Access-Control-Allow-Methods'], 'GET,POST,PATCH,DELETE,OPTIONS');
  assert.equal(h['Access-Control-Allow-Headers'], 'Content-Type,Authorization');
  // 不带 Origin（服务端到服务端、原生播放器）也给 *，避免壳子行为变化
  assert.equal(corsHeaders('')['Access-Control-Allow-Origin'], '*');
});

test('白名单命中：回显来源 + Vary: Origin（不能用 *，否则带凭证会被浏览器拒）', () => {
  configureCors(['https://a.example', 'http://127.0.0.1:7788']);
  const hit = corsHeaders('https://a.example');
  assert.equal(hit['Access-Control-Allow-Origin'], 'https://a.example');
  assert.equal(hit.Vary, 'Origin');
  assert.equal('Access-Control-Allow-Credentials' in hit, false, '不回凭证头，避免误开分布式凭证');
});

test('白名单未命中：不下发 ACAO，只回 Vary（浏览器按同源拦）', () => {
  configureCors(['https://a.example']);
  const miss = corsHeaders('https://evil.example');
  assert.equal('Access-Control-Allow-Origin' in miss, false, JSON.stringify(miss));
  assert.equal(miss.Vary, 'Origin');
  // 方法/头仍列出，方便命中方预检；未命中方拿不到 ACAO 就过不了浏览器
  assert.equal(miss['Access-Control-Allow-Methods'], 'GET,POST,PATCH,DELETE,OPTIONS');
  // 无 Origin 的请求（原生壳子/服务端）不属于跨域，不下发 ACAO 也不报错
  assert.equal('Access-Control-Allow-Origin' in corsHeaders(''), false);
});

test('关闭策略：一条 CORS 头都不下发，但预检方法表仍在（同源页面照常用）', () => {
  configureCors(false);
  assert.equal(currentCorsPolicy(), false);
  const h = corsHeaders('https://a.example');
  assert.equal('Access-Control-Allow-Origin' in h, false);
  assert.equal(h.Vary, undefined);
  assert.equal(h['Access-Control-Allow-Methods'], 'GET,POST,PATCH,DELETE,OPTIONS');
  configureCors(undefined); // 复位，避免影响同进程其它测试
});

test('传 res 时按请求 Origin 判定（等价于直接把 origin 字符串传进去）', () => {
  configureCors(['https://a.example']);
  const res = { req: { headers: { origin: 'https://a.example' } } };
  assert.equal(corsHeaders(res)['Access-Control-Allow-Origin'], 'https://a.example');
  const other = { req: { headers: { origin: 'https://b.example' } } };
  assert.equal('Access-Control-Allow-Origin' in corsHeaders(other), false);
  configureCors(undefined);
});
