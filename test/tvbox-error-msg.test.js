import test from 'node:test';
import assert from 'node:assert/strict';
import { tvboxErrorMessage } from '../src/adapters/tvbox/errors.js';

test('TVBox 空结果但带正常提示，不判错', () => {
  assert.equal(tvboxErrorMessage({ code: 1, msg: '数据列表', list: [] }), '');
  assert.equal(tvboxErrorMessage({ code: 1, list: [] }), '');
});

test('TVBox 空结果且 msg 明确失败，判为上游错误', () => {
  assert.match(tvboxErrorMessage({ code: 1, msg: '搜索失败: 红果: 请求超时(10000ms)', list: [] }), /搜索失败/);
  assert.match(tvboxErrorMessage({ code: 1, message: 'upstream timeout', list: [] }), /timeout/);
});

test('TVBox 有列表时忽略 msg', () => {
  assert.equal(tvboxErrorMessage({ code: 1, msg: '部分线路失败', list: [{ vod_id: 1 }] }), '');
});
