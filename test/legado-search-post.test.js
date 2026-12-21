import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { LegadoAdapter } from '../src/adapters/legado/index.js';
import { parseSearchRequest, fillSearchRequest, encodeSearchKeyword } from '../src/adapters/legado/search-request.js';

test('Legado searchUrl：解析 POST 选项并编码请求体', () => {
  const req = parseSearchRequest(
    'https://a.com/search.html,{"method":"POST","body":"s={{key}}","headers":{"Content-Type":"application/x-www-form-urlencoded"}}'
  );
  assert.equal(req.url, 'https://a.com/search.html');
  assert.equal(req.method, 'POST');
  assert.equal(req.body, 's={{key}}');
  assert.equal(req.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const filled = fillSearchRequest(req, { keyword: '斗罗', page: 1 });
  assert.equal(filled.body, 's=%E6%96%97%E7%BD%97');
});

test('Legado searchUrl：gbk 源按 gbk 编码关键词', () => {
  const req = parseSearchRequest('/s.php,{"method":"POST","body":"s={{key}}","charset":"gbk"}');
  assert.equal(fillSearchRequest(req, { keyword: '斗罗' }).body, 's=%b6%b7%c2%de');
  assert.equal(encodeSearchKeyword('斗罗', 'gbk'), '%b6%b7%c2%de');
});

test('Legado searchUrl：支持 URL 编码的请求选项', () => {
  const req = parseSearchRequest(
    'https://a.com/search,%7B%22method%22%3A%22POST%22%2C%22body%22%3A%22q%3D%7B%7Bkey%7D%7D%22%7D'
  );
  assert.equal(req.url, 'https://a.com/search');
  assert.equal(req.method, 'POST');
  assert.equal(req.body, 'q={{key}}');
});

test('Legado 适配器：POST 搜索真的按 POST 发，GET 不返回结果', async () => {
  let posted = '';
  let postedType = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.method === 'POST' && req.url === '/search') {
        posted = body;
        postedType = String(req.headers['content-type'] || '');
        res.end('<ul><li><a href="/book/1">测试书</a></li></ul>');
        return;
      }
      res.end('<ul></ul>');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const raw = {
    bookSourceName: 'POST 搜索测试',
    bookSourceUrl: `http://127.0.0.1:${port}`,
    bookSourceType: 0,
    searchUrl: `/search,{"method":"POST","body":"s={{key}}"}` ,
    ruleSearch: { bookList: 'li', name: 'a@text', bookUrl: 'a@href' },
    ruleBookInfo: {},
    ruleToc: {},
    ruleContent: {}
  };
  const adapter = new LegadoAdapter({ id: 'post-test', name: 'POST 搜索测试', engine: 'legado', mediaType: 'novel', raw });
  try {
    await adapter.init();
    const result = await adapter.search({ keyword: '斗罗', page: 1 });
    assert.equal(result.items.length, 1);
    assert.match(JSON.stringify(result.items[0]), /测试书/);
    assert.match(posted, /s=%E6%96%97%E7%BD%97/);
    assert.match(postedType, /application\/x-www-form-urlencoded/);
  } finally {
    server.close();
  }
});

test('Legado 适配器：POST 搜索遇到 301 换域时保留请求体重发', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, body });
      if (req.url === '/search') {
        res.writeHead(301, { location: '/new-search' });
        res.end('');
        return;
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<ul><li><a href="/book/1">换域后的书</a></li></ul>');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const raw = {
    bookSourceName: '301 POST 测试',
    bookSourceUrl: `http://127.0.0.1:${port}`,
    bookSourceType: 0,
    searchUrl: `/search,{"method":"POST","body":"s={{key}}"}`,
    ruleSearch: { bookList: 'li', name: 'a@text', bookUrl: 'a@href' },
    ruleBookInfo: {},
    ruleToc: {},
    ruleContent: {}
  };
  const adapter = new LegadoAdapter({ id: 'redirect-test', name: '301 POST 测试', engine: 'legado', mediaType: 'novel', raw });
  try {
    await adapter.init();
    const result = await adapter.search({ keyword: '斗罗', page: 1 });
    assert.equal(result.items.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[1].method, 'POST');
    assert.match(seen[1].body, /s=%E6%96%97%E7%BD%97/);
  } finally {
    server.close();
  }
});
