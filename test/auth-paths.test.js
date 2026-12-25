import test from 'node:test';
import assert from 'node:assert/strict';
import { isAuthFreePath } from '../src/server/auth-paths.js';

test('壳子直填的纯净配置免 token', () => {
  for (const p of ['/t4.json', '/t4/pure.json', '/json/all.json', '/json/pure.json', '/export/t4.json', '/export/tvbox.json', '/export/legado.json']) {
    assert.equal(isAuthFreePath(p), true, p);
  }
});

test('圣人出口和后台接口必须带 token', () => {
  for (const p of ['/t4-adult.json', '/t4/adult.json', '/json/adult.json', '/export/t4-adult.json', '/api/v1/pool', '/api/v1/shells']) {
    assert.equal(isAuthFreePath(p), false, p);
  }
});

test('LX 页面与静态资源免 token，其他模块 API 不免', () => {
  assert.equal(isAuthFreePath('/m/music/'), true);
  assert.equal(isAuthFreePath('/m/music/assets/fontawesome/webfonts/fa-solid-900.woff2'), true);
  assert.equal(isAuthFreePath('/m/jdd/'), false);
  assert.equal(isAuthFreePath('/m/jdd/api/list'), false);
  assert.equal(isAuthFreePath('/api/custom-source/list'), true);
  assert.equal(isAuthFreePath('/api/status'), true);
});

test('管理台随包 hls.js 免 token，页面脚本可加载', () => {
  assert.equal(isAuthFreePath('/admin/hls.min.js'), true);
});

test('模块声明的 webAlias 仍可免 token', () => {
  assert.equal(isAuthFreePath('/jdd/anything', true), true);
  assert.equal(isAuthFreePath('/jdd/anything', false), false);
});
