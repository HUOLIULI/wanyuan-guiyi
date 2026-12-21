/** 源池登录入口：只把真正的 http(s) 地址给壳子，不能把 Legado 的 JS loginUrl 当链接执行。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loginPageOf } from '../src/server/pool.js';

test('登录入口：优先 loginUrl / loginPage，支持相对路径，拒绝 javascript:', () => {
  assert.equal(loginPageOf({ raw: { loginUrl: 'https://site.example/login' } }), 'https://site.example/login');
  assert.equal(
    loginPageOf({ raw: { bookSourceUrl: 'https://site.example/book', loginPage: '/login' } }),
    'https://site.example/login'
  );
  assert.equal(loginPageOf({ raw: { bookSourceUrl: 'https://site.example/book' } }), 'https://site.example/book');
  assert.equal(loginPageOf({ raw: { loginUrl: 'javascript:alert(1)', bookSourceUrl: 'https://site.example/' } }), 'https://site.example/');
  assert.equal(loginPageOf({ raw: { loginPage: '/login' } }), '');
});
