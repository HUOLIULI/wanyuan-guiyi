import test from 'node:test';
import assert from 'node:assert/strict';
import { registerDouyinLoginRoutes } from '../src/server/routes/douyin-login.js';

test('抖音登录接口挂载在统一 API 下，并且有手动导入兜底', () => {
  const routes = [];
  const router = {
    get: (path) => routes.push(['GET', path]),
    post: (path) => routes.push(['POST', path])
  };
  registerDouyinLoginRoutes(router, {});
  assert.deepEqual(routes, [
    ['GET', '/api/v1/douyin/login/status'],
    ['POST', '/api/v1/douyin/login/start'],
    ['POST', '/api/v1/douyin/login/stop'],
    ['POST', '/api/v1/douyin/login/import']
  ]);
});
