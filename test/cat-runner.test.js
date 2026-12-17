import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { callablePort } = require('../src/catvod/port.cjs');

test('猫源端口桩既能当函数调，也能隐式转成数字', () => {
  const p = callablePort(9301);
  assert.equal(p(), 9301);
  assert.equal(Number(p), 9301);
  assert.equal(`${p}`, '9301');
  assert.equal(p + 1, 9302);
});
