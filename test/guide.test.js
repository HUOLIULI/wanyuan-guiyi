import assert from 'node:assert/strict';
import test from 'node:test';
import { renderGuide } from '../src/server/guide.js';
import { isAuthFreePath } from '../src/server/auth-paths.js';

test('新手说明：版本和端口来自运行态，模板占位符不残留', () => {
  const html = renderGuide({ version: '1.0.0', config: { server: { port: 8899 } } });
  assert.match(html, /v1\.0\.0/);
  assert.match(html, /8899/);
  assert.doesNotMatch(html, /__VERSION__|__PORT__/);
  assert.match(html, /先把它跑起来/);
});

test('新手说明：不要求 token，进不去管理台时也能看到', () => {
  assert.equal(isAuthFreePath('/guide'), true);
  assert.equal(isAuthFreePath('/guide/'), true);
});
