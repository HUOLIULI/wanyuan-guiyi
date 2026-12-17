import test from 'node:test';
import assert from 'node:assert/strict';
import { backendRoutes, checkDom, checkWiring, frontendCalls, isRouted, parseCallArg } from '../scripts/check-ui.mjs';
import { readAdminFont } from '../src/server/admin-assets.js';

test('管理台引用的 id 都在页面上，按钮都有落点，没有重复 id', () => {
  const dom = checkDom();
  assert.deepEqual(dom.missingIds, [], '有脚本引用了页面上不存在的 id');
  assert.deepEqual(dom.orphanButtons, [], '有按钮在脚本里没有出现（点了没反应）');
  assert.deepEqual(dom.dup, [], '页面有重复 id');
  assert.ok(dom.ids > 100 && dom.refs > 100, '页面或脚本规模异常');
});

test('前端调用的接口都能在后端找到路由', () => {
  const { unrouted, calls } = checkWiring();
  assert.deepEqual(unrouted, [], `这些接口没有路由：${unrouted.join(', ')}`);
  assert.ok(calls > 40, '接口调用数量异常，检查解析是否失效');
});

test('接线检查本身能识别错误路径', () => {
  const routes = backendRoutes();
  assert.equal(isRouted('/api/v1/sources/:id', routes), true);
  assert.equal(isRouted('/api/v1/definitely-not-here', routes), false);
});

test('拼接调用能把动态段折成 :id', () => {
  const src = "api('/api/v1/automation/' + j.id + '/run', { method: 'POST' })";
  const idx = src.indexOf('api(') + 4;
  assert.equal(parseCallArg(src, idx), '/api/v1/automation/:id/run');
  assert.equal(parseCallArg("api('/api/v1/cat/sites' + (force ? '?force=1' : ''))", 4), '/api/v1/cat/sites');
});

test('字体静态资源只放行字体目录，不允许目录穿越', () => {
  const css = readAdminFont('misans.css');
  assert.equal(css.type, 'text/css; charset=utf-8');
  assert.match(css.body.toString('utf8'), /MiSans/);

  const woff = readAdminFont('JetBrainsMono-Regular.woff2');
  assert.equal(woff.type, 'font/woff2');
  assert.ok(woff.body.length > 10000);

  assert.equal(readAdminFont('../admin.js'), null);
  assert.equal(readAdminFont('..%2Fadmin.js'), null);
  assert.equal(readAdminFont('nope.woff2'), null);
});
