/**
 * 订阅/导入的私网放行必须能透传：自建配置常挂在局域网或本机 127.0.0.1:port，
 * 而 SSRF 闸门默认拦截私网。默认仍拦截不变，只在配置显式 allowPrivate 时可拉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { importFromUrl } from '../src/core/importer.js';

const TVBOX = JSON.stringify({
  sites: [{ key: 'demo', name: '本机源', type: 1, api: 'https://example.com/api.php/provide/vod/' }]
});

async function serve(payload) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(payload);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}/tvbox.json`, close: () => new Promise((r) => server.close(r)) };
}

function fakeRegistry() {
  const added = [];
  return {
    added,
    list: () => added,
    // importer 只通过 importPayload 落库（见 src/core/importer.js:61），这里直接记一笔。
    importPayload: async (payload) => {
      const sites = Array.isArray(payload?.sites) ? payload.sites : [];
      for (const site of sites) added.push({ id: site.key, name: site.name });
      return added;
    }
  };
}

test('allowPrivate=true 时可导入本机配置', async () => {
  const srv = await serve(TVBOX);
  try {
    const registry = fakeRegistry();
    const r = await importFromUrl({ registry, url: srv.url, allowPrivate: true });
    assert.equal(r.kind, 'json');
    assert.ok(r.count >= 1, `应导入至少 1 个源，实际 ${r.count}`);
  } finally {
    await srv.close();
  }
});

test('不传 allowPrivate 时仍拦截私网（默认安全语义不变）', async () => {
  const srv = await serve(TVBOX);
  try {
    const registry = fakeRegistry();
    await assert.rejects(
      () => importFromUrl({ registry, url: srv.url }),
      (err) => Number(err?.status) === 403 || /内网/.test(String(err?.message || ''))
    );
    assert.equal(registry.added.length, 0);
  } finally {
    await srv.close();
  }
});
