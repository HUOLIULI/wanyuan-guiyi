import test from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox } from '../src/adapters/drpy/sandbox.js';

test('drpy2 setResult 与 MY_* 全局可回传结果', async () => {
  const sandbox = createSandbox({
    code: 'var rule = {};',
    kind: 'drpy2',
    adapter: { id: 'drpy-fixture', host: 'https://example.com', ctxObject: null, source: {}, client: {} }
  });
  sandbox.init();
  sandbox.buildCtx({ page: 3, classId: 'film', key: '测试' });
  const result = await sandbox.runHook(
    "setResult({ list: [{ vod_id: '1' }], cate: MY_CATE, page: MY_PAGE, key: KEY });",
    ''
  );
  assert.equal(result.cate, 'film');
  assert.equal(result.page, 3);
  assert.equal(result.key, '测试');
  assert.equal(result.list[0].vod_id, '1');
});

test('drpy2 get/post 别名不会落到 ReferenceError', async () => {
  const sandbox = createSandbox({
    code: 'var rule = {};',
    kind: 'drpy2',
    adapter: { id: 'drpy-fixture-2', host: 'https://example.com', ctxObject: null, source: {}, client: {} }
  });
  sandbox.init();
  assert.equal(typeof sandbox.ctx.get, 'function');
  assert.equal(typeof sandbox.ctx.post, 'function');
});
