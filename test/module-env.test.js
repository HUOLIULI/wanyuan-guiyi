/**
 * 模块子进程环境：默认不带主服务的口令、AI Key 和代理凭证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleChildEnv } from '../src/core/module-env.js';

test('模块环境：剥离令牌、API Key、代理凭证，保留运行必需变量', () => {
  const env = moduleChildEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/user',
      NODE_ENV: 'production',
      WANYUAN_TOKEN: 'wy-secret',
      WANYUAN_AI_KEY: 'sk-secret',
      WANYUAN_AI_BASE: 'https://api.example.com',
      WANYUAN_PROXY: 'http://user:pass@127.0.0.1:7890',
      OPENAI_API_KEY: 'sk-openai',
      GITHUB_TOKEN: 'ghp_secret',
      HTTP_PROXY: 'http://user:pass@proxy:8080',
      LANG: 'zh_CN.UTF-8'
    },
    { DANMU_API_PORT: '5321' }
  );

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/user');
  assert.equal(env.NODE_ENV, 'production');
  assert.equal(env.LANG, 'zh_CN.UTF-8');
  assert.equal(env.DANMU_API_PORT, '5321');
  assert.equal(env.WANYUAN_AI_BASE, 'https://api.example.com');

  for (const key of ['WANYUAN_TOKEN', 'WANYUAN_AI_KEY', 'WANYUAN_PROXY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'HTTP_PROXY']) {
    assert.equal(env[key], undefined, `${key} 不应传给模块子进程`);
  }
});

test('模块环境：manifest 显式声明的变量可以覆盖默认剥离', () => {
  const env = moduleChildEnv({ WANYUAN_TOKEN: 'parent', PATH: '/usr/bin' }, { WANYUAN_TOKEN: 'module-only' });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.WANYUAN_TOKEN, 'module-only');
});
