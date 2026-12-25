/**
 * V35 双阶段测速：适配器接口失败后，用同一安全出站出口做 HTTP 复核。
 *
 * 覆盖：
 *   1. 接口 5xx + 主页 200 -> api-degraded（站点可达、接口失败），不判 dead；
 *   2. 主页 404 且没有可达媒体 -> dead（与旧硬失败口径一致）；
 *   3. 接口正常 -> alive，不触发第二阶段；
 *   4. 第二阶段超时，但适配器阶段有明确 5xx 证据 -> api-degraded，不判死；
 *   5. 附加：主页 404 但媒体/封面地址可达 -> api-degraded（媒体地址也是存活证据）。
 *
 * 本地 127.0.0.1 显式 allowPrivate:true（生产默认仍走 SSRF 拦截）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { probeEntry } from '../src/repo/probe.js';

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function endJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(body);
}

function makeAdapter(overrides = {}) {
  return {
    capabilities: () => ({ search: true, home: true, detail: false, toc: false }),
    init: async () => {},
    // 搜索直接抛 HTTP 500，模拟「站点活着但搜索/接口坏了」。
    search: async () => {
      throw Object.assign(new Error('搜索接口 HTTP 500'), { status: 500 });
    },
    home: async () => ({ items: [], classes: [] }),
    dispose: async () => {},
    ...overrides
  };
}

function probe(base, adapter, extra = {}) {
  return probeEntry(
    { id: 'local-src', name: '本地假站', engine: 'legado', url: base },
    {
      adapter,
      config: {},
      timeout: 5000,
      fallbackTimeout: 800,
      totalTimeout: 10_000,
      allowPrivate: true,
      ...extra
    }
  );
}

test('接口 5xx 但主页 200：api-degraded，保留 HTTP 证据且不判 dead', async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/') {
      endJson(res, 200, '<!doctype html><html><head><title>假站首页</title></head><body>内容</body></html>');
      return;
    }
    endJson(res, 404, '<html>not found</html>');
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const report = await probe(base, makeAdapter());
    assert.equal(report.status, 'api-degraded');
    assert.equal(report.degraded, true);
    assert.match(report.degradedReason, /接口失败/);
    assert.equal(report.http.home.status, 200);
    assert.ok(report.http.home.bytes > 0);
    assert.ok(report.http.home.ms >= 0);
    assert.equal(report.adapterHttpStatus, 500);
    assert.equal(report.fallback.attempted, true);
    // 向后兼容字段仍然存在。
    assert.equal(report.count, 0);
    assert.ok(report.searchError.includes('500'));
    assert.ok(report.timings.search >= 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('主页 404 且无媒体可达：判 dead，HTTP 证据为 404', async () => {
  const server = await startServer((req, res) => {
    endJson(res, 404, '<html><body>404 Not Found</body></html>');
  });
  const base = `http://127.0.0.1:${server.address().port}/missing`;
  try {
    const report = await probe(base, makeAdapter());
    assert.equal(report.status, 'dead');
    assert.equal(report.degraded, false);
    assert.equal(report.http.home.status, 404);
    assert.equal(report.fallback.verdict, 'not-found');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('接口正常：alive，不执行第二阶段 HTTP 复核', async () => {
  const server = await startServer((req, res) => endJson(res, 200, '<html><title>首页</title></html>'));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adapter = makeAdapter({
    search: async () => ({ items: [{ id: 'b1', title: '测试书名' }] })
  });
  try {
    const report = await probe(base, adapter);
    assert.equal(report.status, 'alive');
    assert.equal(report.http, null);
    assert.equal(report.fallback, null);
    assert.equal(report.searchCount, 1);
    assert.ok(report.timings.search >= 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('HTTP 复核超时但适配器有 5xx 证据：降级 api-degraded 而不是 dead', async () => {
  const server = await startServer((req, res) => {
    // 超过复核超时（下限 800ms），让客户端先中止。
    setTimeout(() => endJson(res, 200, '<html>late</html>'), 3000);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const started = Date.now();
  try {
    const report = await probe(base, makeAdapter());
    const elapsed = Date.now() - started;
    assert.equal(report.status, 'api-degraded');
    assert.notEqual(report.status, 'dead');
    assert.ok(elapsed < 3000, `复核不应拖到 3s 以上，实际 ${elapsed}ms`);
    assert.equal(report.http.home.ok, false);
    assert.equal(report.http.home.outcome, 'timeout');
    assert.equal(report.adapterHttpStatus, 500);
    assert.equal(report.fallback.verdict, 'adapter-server-error');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('主页 404 但媒体封面可达：按媒体证据判 api-degraded', async () => {
  const server = await startServer((req, res) => {
    if (req.url === '/cover.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': 8 });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return;
    }
    endJson(res, 404, '<html>not found</html>');
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const entry = {
    id: 'local-src-media',
    name: '媒体可达假站',
    engine: 'legado',
    url: `${base}/missing`,
    mediaUrl: `${base}/cover.png`
  };
  try {
    const report = await probeEntry(entry, {
      adapter: makeAdapter(),
      config: {},
      timeout: 5000,
      fallbackTimeout: 800,
      allowPrivate: true
    });
    assert.equal(report.status, 'api-degraded');
    assert.equal(report.http.home.status, 404);
    assert.equal(report.http.media.status, 200);
    assert.equal(report.http.media.contentType, 'image/png');
    assert.equal(report.fallback.verdict, 'media-reachable');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
