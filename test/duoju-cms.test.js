import test from 'node:test';
import assert from 'node:assert/strict';
import { handleDuojuCms } from '../src/server/routes/duoju.js';
import { normalizeManifest } from '../src/kernel/manifest.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function ctx() {
  return {
    config: { token: 'tok' },
    modules: { get: (id) => (id === 'duoju' ? { statusInfo: () => ({ service: { port: 12600 } }) } : null) },
    logger: { warn() {} },
  };
}

function req() {
  return { headers: { host: '127.0.0.1:7788' }, socket: {} };
}

test('duoju CMS：列表使用上游 total/pagecount，不把当前页条数当总数', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/cinema/list') {
      return new Response(JSON.stringify({
        ok: true,
        items: [{ id: '1', title: '测试影片', cover: 'https://img.example/a.jpg' }],
        total: 76,
        pagecount: 4,
        limit: 20,
      }), { status: 200 });
    }
    if (u.pathname === '/api/cinema/home') {
      return new Response(JSON.stringify({ ok: true, categories: [{ id: 'CHANNEL_USK', name: '欧美' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, error: 'unexpected' }), { status: 404 });
  };
  try {
    const data = await handleDuojuCms(ctx(), new URL('http://x/duoju/cms/cinema?ac=list&t=cinema:CHANNEL_USK&pg=1'), req(), 'cinema');
    assert.equal(data.total, 76);
    assert.equal(data.pagecount, 4);
    assert.equal(data.list[0].vod_id, 'cinema:1');
    assert.match(data.list[0].vod_pic, /^https:\/\/img\.example\/a\.jpg$/);
  } finally {
    globalThis.fetch = original;
  }
});

test('duoju CMS：详情没有分集时不伪造可播「正片」', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/cinema/detail') {
      return new Response(JSON.stringify({ ok: true, title: '无分集影片', desc: 'x', playUrl: 'javascript:alert(1)' }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, error: 'unexpected' }), { status: 404 });
  };
  try {
    const data = await handleDuojuCms(ctx(), new URL('http://x/duoju/cms/cinema?ac=detail&ids=cinema:9'), req(), 'cinema');
    assert.equal(data.list[0].vod_play_url, '');
  } finally {
    globalThis.fetch = original;
  }
});

test('duoju 前端：rule.js 浏览器分支也拼模块前缀，不裸 fetch(path)', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vendor/projects/duoju/webassets/apps');
  for (const app of ['drama', 'read', 'music']) {
    const src = fs.readFileSync(path.join(root, app, 'rule.js'), 'utf8');
    assert.doesNotMatch(src, /fetch\(path, \{ headers: \{ Accept: "application\/json" \} \}\)/);
    assert.match(src, /fetch\(BACKEND \+ path, \{ headers: \{ Accept: "application\/json" \} \}\)/);
    assert.match(src, /location\.pathname\.indexOf\("\/m\/"\) !== 0/);
  }
});

test('manifest 归一化保留 sources.searchable=false', () => {
  const m = normalizeManifest({
    id: 'demo',
    name: 'Demo',
    kind: 'service',
    service: { entry: 'server.js', sources: [{ name: 'S', api: 'http://127.0.0.1:1/', searchable: false }] },
  }, { dir: '/tmp/demo' });
  assert.equal(m.service.sources[0].searchable, false);
  const m2 = normalizeManifest({
    id: 'demo2',
    name: 'Demo2',
    kind: 'service',
    service: { entry: 'server.js', sources: [{ name: 'S', api: 'http://127.0.0.1:1/' }] },
  }, { dir: '/tmp/demo2' });
  assert.equal(m2.service.sources[0].searchable, true);
});
