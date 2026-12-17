import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldFillUrlTemplate } from '../src/adapters/legado/index.js';

test('@js: 目录/章节地址里的花括号不按 URL 模板处理', () => {
  const js = '@js:\nvar o={a:1}; return o;';
  assert.equal(shouldFillUrlTemplate(js), false);
  assert.equal(shouldFillUrlTemplate('<js>var x = {}; x</js>'), false);
});

test('真正的 URL 模板仍然填值', () => {
  assert.equal(shouldFillUrlTemplate('https://a.com/list?b={$.data.bvid}'), true);
  assert.equal(shouldFillUrlTemplate('https://a.com/{{page}}.html'), true);
  assert.equal(shouldFillUrlTemplate('https://a.com/list'), false);
});
