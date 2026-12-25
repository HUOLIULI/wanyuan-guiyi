/**
 * HLS 代理三模式契约 + /tv 响应头透传契约。
 *
 * 语义（定稿，改动即破约）：
 *   direct  —— 全部给上游绝对地址，不占服务带宽，也不做任何改写代理；私网源靠显式 allowPrivate 放行。
 *   rewrite —— 只把「子播放列表」改写成本机代理（多级 m3u8 才能继续改写）；
 *              分片 / KEY / MAP / 字幕等媒体资源给绝对地址，播放器直连。
 *   full    —— 清单里出现的所有 URI 都改写成本机代理（分片、KEY、MAP、字幕），
 *              分片缓存只在 full 模式生效。
 *
 * 另一条契约：`/tv/hls.m3u8` 的 `x-wanyuan-hls-cache` / `x-wanyuan-hls-mode` 必须出现在
 * handleTv 返回的 headers 里，并由 src/server/app.js:536 透传给 HTTP 响应。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { rewriteHlsPlaylist, proxyHlsResource, SegmentCache } from '../src/iptv/hls-proxy.js';
import { handleTv } from '../src/server/iptv.js';
import { IptvManager } from '../src/iptv/store.js';

const UP = 'http://8.8.8.8/live';
const PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
  '#EXT-X-MAP:URI="init.mp4"',
  '#EXTINF:4.0,',
  'seg-1.ts',
  '#EXTINF:4.0,',
  'https://cdn.example.com/seg-2.ts',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000',
  'child/index.m3u8',
  ''
].join('\n');

function lines(out) {
  return out.split('\n').filter(Boolean);
}

/** 取出清单里每一类 URI 的实际落点。 */
function inspect(out) {
  const rows = lines(out);
  const pick = (re) => rows.map((l) => re.exec(l)).filter(Boolean).map((m) => m[1] || m[2]);
  return {
    raw: out,
    key: pick(/URI="([^"]+)"/),
    segmentMedia: rows.filter((l) => !l.startsWith('#')).map((l) => l.trim()),
    childList: rows[rows.findIndex((l) => l.startsWith('#EXT-X-STREAM-INF')) + 1] || ''
  };
}

test('契约 direct：全部给绝对地址，一条代理都不生成', () => {
  const out = rewriteHlsPlaylist(PLAYLIST, `${UP}/index.m3u8`, { mode: 'direct' });
  assert.equal(out.includes('/tv/hls.m3u8'), false, out);
  const info = inspect(out);
  // KEY 与 MAP 都落在 URI="..." 上，一起检查
  assert.deepEqual(info.key, [`${UP}/key.bin`, `${UP}/init.mp4`]);
  assert.ok(info.segmentMedia.every((u) => /^https?:\/\//.test(u)), info.segmentMedia.join(','));
  assert.equal(info.childList, `${UP}/child/index.m3u8`);
});

test('契约 rewrite：只代理子播放列表，分片/KEY/MAP 给绝对地址', () => {
  const out = rewriteHlsPlaylist(PLAYLIST, `${UP}/index.m3u8`, { mode: 'rewrite', endpoint: '/tv/hls.m3u8' });
  const info = inspect(out);
  // 子播放列表：走代理且带 m=rewrite，多级清单才能继续改写
  assert.match(info.childList, /\/tv\/hls\.m3u8\?/);
  const child = new URL(info.childList, 'http://p');
  assert.equal(child.searchParams.get('m'), 'rewrite');
  assert.equal(child.searchParams.get('u'), `${UP}/child/index.m3u8`);
  // KEY / MAP / 分片：直连，不套代理
  assert.deepEqual(info.key, [`${UP}/key.bin`, `${UP}/init.mp4`]);
  // segmentMedia 含子播放列表（也是非 # 行），只要求「分片」不套代理
  const segments = info.segmentMedia.filter((u) => u.includes('seg-'));
  assert.equal(segments.length, 2, info.segmentMedia.join(','));
  assert.ok(segments.every((u) => !u.includes('/tv/hls.m3u8')), segments.join(','));
  // 恰好只有一条代理地址（子列表）
  assert.equal(out.split('/tv/hls.m3u8').length - 1, 1, out);
});

test('契约 full：清单里所有 URI 都走代理，且模式透传为 m=full', () => {
  const out = rewriteHlsPlaylist(PLAYLIST, `${UP}/index.m3u8`, {
    mode: 'full', endpoint: '/tv/hls.m3u8', secret: 'k', signTtlMs: 60_000, cacheEnabled: true
  });
  const modes = [...out.matchAll(/[?&]m=([a-z]+)/g)].map((m) => m[1]);
  assert.ok(modes.length >= 4, `应改写 ≥4 条 URI，实际 ${modes.length}`);
  assert.ok(modes.every((m) => m === 'full'), modes.join(','));
  // 不允许出现「裸」上游地址：媒体行必须整体被 u= 包住（编码后原文仍会出现在 query 里）
  const mediaLines = out.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.ok(mediaLines.every((l) => l.includes('/tv/hls.m3u8?u=')), mediaLines.join(' | '));
  assert.equal(/^https?:\/\//m.test(out.replace(/^#.*$/gm, '')), false, out);
  // 签名与 cache 传播：子资源必须能带 cache=1，否则第一层之后缓存就失效
  assert.ok([...out.matchAll(/[?&]cache=1/g)].length >= 4);
  assert.ok([...out.matchAll(/[?&]s=/g)].length >= 4);
  for (const m of out.matchAll(/u=([^&"]+)/g)) {
    assert.match(decodeURIComponent(m[1]), /^https?:\/\//);
  }
});

test('契约：分片缓存只在 full 生效（rewrite 传 cacheEnabled 也不缓存）', async () => {
  let hits = 0;
  const fetchImpl = async () => {
    hits += 1;
    const buf = Buffer.from('SEGMENT');
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'video/mp2t', 'content-length': String(buf.length) }),
      body: {
        getReader() {
          let done = false;
          return {
            read: async () => (done ? { done: true } : ((done = true), { done: false, value: new Uint8Array(buf) })),
            cancel: async () => {}
          };
        }
      }
    };
  };
  const cache = new SegmentCache({ ttlMs: 60_000, maxBytes: 1 << 20, maxEntries: 8 });
  const target = 'http://8.8.8.8/live/seg-1.ts';
  const first = await proxyHlsResource(target, {
    mode: 'rewrite', cacheEnabled: true, cache, allowPrivate: false, fetchImpl
  });
  const second = await proxyHlsResource(target, {
    mode: 'rewrite', cacheEnabled: true, cache, allowPrivate: false, fetchImpl
  });
  assert.equal(hits, 2, 'rewrite 模式不应命中分片缓存');
  assert.equal(first.fromCache, false);
  assert.equal(second.fromCache, false);

  const f1 = await proxyHlsResource(target, { mode: 'full', cacheEnabled: true, cache, allowPrivate: false, fetchImpl });
  const f2 = await proxyHlsResource(target, { mode: 'full', cacheEnabled: true, cache, allowPrivate: false, fetchImpl });
  assert.equal(hits, 3, 'full 模式第二次应命中缓存，不再回源');
  assert.equal(f1.fromCache, false);
  assert.equal(f2.fromCache, true);
});

test('契约 handleTv：HLS 响应头含 x-wanyuan-hls-cache 与 x-wanyuan-hls-mode', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-hls-contract-'));
  try {
    const m = new IptvManager({ configDir: dir });
    m.state = {
      version: 2,
      sources: [{ id: 'a', name: 'a', enabled: true, items: [] }],
      probes: {},
      overrides: {},
      proxy: { mode: 'full', segmentCache: true },
      proxySecret: 'unit-secret'
    };
    const ctx = {
      iptv: m,
      config: { allowPrivate: true },
      logger: { warn() {}, info() {}, debug() {} }
    };
    const playlist = '#EXTM3U\n#EXTINF:4.0,\nseg-1.ts\n';
    // 上游就是本机测试服务器：证明「真取真改」而不是拼接字符串
    const http = await import('node:http');
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      res.end(playlist);
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const port = upstream.address().port;
    try {
      const u = encodeURIComponent(`http://127.0.0.1:${port}/live/index.m3u8`);
      const out = await handleTv(ctx, 'hls', 'm3u8', new URL(`http://x/tv/hls.m3u8?u=${u}&m=full`), 'http://x');
      assert.equal(out.status, 200);
      assert.ok(out.headers, 'handleTv 必须回 headers，否则 app.js 无从透传');
      assert.match(String(out.headers['x-wanyuan-hls-cache'] || ''), /^(HIT|MISS)$/);
      assert.equal(out.headers['x-wanyuan-hls-mode'], 'full');
      assert.match(String(out.body), /m=full/);
    } finally {
      await new Promise((r) => upstream.close(r));
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('契约 handleTv 真实分片：full 第二次 HIT，rewrite 即使 cache=1 也不缓存', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-hls-hit-'));
  let upstreamHits = 0;
  const segment = Buffer.from('HLS-SEGMENT-CACHE-HIT');
  const http = await import('node:http');
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    res.writeHead(200, {
      'content-type': 'video/mp2t',
      'content-length': String(segment.length),
      'cache-control': 'no-cache'
    });
    res.end(segment);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = upstream.address().port;

  try {
    const manager = new IptvManager({ configDir: dir });
    manager.state = {
      version: 2,
      sources: [{ id: 'hls-hit', name: 'HLS HIT', enabled: true, items: [] }],
      probes: {},
      overrides: {},
      proxy: {
        mode: 'full',
        segmentCache: true,
        cacheTtlMs: 60_000,
        cacheMaxBytes: 1024 * 1024,
        cacheMaxEntries: 16
      },
      proxySecret: 'unit-secret'
    };
    const ctx = {
      iptv: manager,
      config: { allowPrivate: true },
      logger: { warn() {}, info() {}, debug() {} }
    };
    const requestSegment = (mode) => {
      const target = encodeURIComponent(`http://127.0.0.1:${port}/seg.ts`);
      const url = new URL(`http://127.0.0.1:7886/tv/hls.m3u8?u=${target}&m=${mode}&cache=1`);
      return handleTv(ctx, 'hls', 'm3u8', url, 'http://127.0.0.1:7886');
    };

    const rewrite1 = await requestSegment('rewrite');
    const rewrite2 = await requestSegment('rewrite');
    assert.equal(rewrite1.headers['x-wanyuan-hls-mode'], 'rewrite');
    assert.equal(rewrite2.headers['x-wanyuan-hls-mode'], 'rewrite');
    assert.equal(rewrite1.headers['x-wanyuan-hls-cache'], 'MISS');
    assert.equal(rewrite2.headers['x-wanyuan-hls-cache'], 'MISS');
    assert.equal(upstreamHits, 2, 'rewrite 分片不应写缓存，两次都应回源');
    assert.deepEqual(rewrite1.body, segment);
    assert.deepEqual(rewrite2.body, segment);

    const full1 = await requestSegment('full');
    const full2 = await requestSegment('full');
    assert.equal(full1.headers['x-wanyuan-hls-mode'], 'full');
    assert.equal(full2.headers['x-wanyuan-hls-mode'], 'full');
    assert.equal(full1.headers['x-wanyuan-hls-cache'], 'MISS');
    assert.equal(full2.headers['x-wanyuan-hls-cache'], 'HIT');
    assert.equal(upstreamHits, 3, 'full 同一分片第二次应命中缓存，上游只回源一次');
    assert.deepEqual(full1.body, segment);
    assert.deepEqual(full2.body, segment);
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
