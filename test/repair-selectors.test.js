import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeContentSelectors, probeTocSelectors } from '../src/repair/toc.js';

test('目录探测器优先识别章节味更浓的容器', () => {
  const html = `<html><body>
    <div class="nav"><a href="/">首页</a><a href="/top">排行</a></div>
    <dl class="listmain">
      <dd><a href="/book/1/100.html">第一章 初见</a></dd>
      <dd><a href="/book/1/101.html">第二章 离开</a></dd>
      <dd><a href="/book/1/102.html">第三章 归来</a></dd>
    </dl>
  </body></html>`;
  const hits = probeTocSelectors(html, 'https://example.com/book/1/');
  assert.ok(hits.length > 0);
  assert.ok(['dl dd a', '.listmain dd a'].includes(hits[0].selector));
  assert.ok(hits[0].named >= 3);
});

test('正文探测器选最长正文容器，不把短导航当正文', () => {
  const body = '这是正文第一段。'.repeat(30);
  const html = `<html><body>
    <div class="nav">首页 目录 上一章 下一章</div>
    <div id="content">${body}</div>
    <div class="content">短</div>
  </body></html>`;
  const hits = probeContentSelectors(html);
  assert.ok(hits.length > 0);
  assert.equal(hits[0].selector, '#content');
  assert.ok(hits[0].chars > 100);
});
