/**
 * 本地启动安全闸门：回环可空口令，监听网卡必须有口令。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeBind, isLoopbackHost } from '../src/core/http.js';

test('回环地址识别', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.1.8'), false);
});

test('回环监听允许空 token', () => {
  assert.equal(assertSafeBind({ host: '127.0.0.1', token: '' }), true);
  assert.equal(assertSafeBind({ host: 'localhost', token: '' }), true);
});

test('监听所有网卡但没有 token 拒绝启动', () => {
  assert.throws(() => assertSafeBind({ host: '0.0.0.0', token: '' }), /拒绝启动/);
  assert.throws(() => assertSafeBind({ host: '192.168.1.8', token: '  ' }), /拒绝启动/);
});

test('监听所有网卡且有 token 允许启动', () => {
  assert.equal(assertSafeBind({ host: '0.0.0.0', token: 'secret' }), true);
});
