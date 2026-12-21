import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { generateSource } from '../src/ai/generator.js';

test('AI 造源：searchUrl 声明 POST 时真的发请求体，不降级成 GET', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      if (req.url === '/search') {
        res.end('<ul class="result"><li><a href="/detail/1" title="测试片">测试片</a></li><li><a href="/detail/2" title="测试片2">测试片2</a></li></ul>');
        return;
      }
      res.end('<ul class="list"><li><a href="/detail/1" title="测试片">测试片</a></li></ul>');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const result = await generateSource({
      url: `http://127.0.0.1:${port}/`,
      searchUrl: '/search,{"method":"POST","body":"s={{key}}"}',
      name: '本地 POST 造源站',
      mediaType: 'video',
      keyword: '测试片',
      verify: false,
      logger: { warn() {}, debug() {}, info() {} }
    });
    const post = seen.find((row) => row.url === '/search');
    assert.equal(post?.method, 'POST');
    assert.match(post?.body || '', /^s=/);
    assert.match(result.source.searchUrl, /"method":"POST"/);
    assert.equal(result.report.search.groups, 1);
  } finally {
    server.close();
  }
});
