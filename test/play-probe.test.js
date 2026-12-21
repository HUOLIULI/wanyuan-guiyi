import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHlsPlaylist, probePlayback } from '../src/core/play-probe.js';
import { sanitizeHeaders } from '../src/core/safe-fetch.js';

test('m3u8：master 提取 variant，media 提取 segment', () => {
  const master = parseHlsPlaylist(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=400000
480p/index.m3u8`, 'https://cdn.example.com/a/master.m3u8');
  assert.equal(master.kind, 'master');
  assert.deepEqual(master.variants, ['https://cdn.example.com/a/720p/index.m3u8', 'https://cdn.example.com/a/480p/index.m3u8']);

  const media = parseHlsPlaylist(`#EXTM3U
#EXTINF:6,
seg-1.ts
#EXTINF:6,
seg-2.ts`, 'https://cdn.example.com/a/720p/index.m3u8');
  assert.equal(media.kind, 'media');
  assert.deepEqual(media.segments, ['https://cdn.example.com/a/720p/seg-1.ts', 'https://cdn.example.com/a/720p/seg-2.ts']);
  assert.equal(parseHlsPlaylist('<html>no</html>'), null);
});

test('播放探活：mp4 直链按前缀字节判可用', async () => {
  const calls = [];
  const fake = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    return { status: 206, bytes: 4096, text: '', contentType: 'video/mp4', url };
  };
  const r = await probePlayback({ type: 'video', url: 'https://cdn.example.com/a.mp4' }, { fetch: fake });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'playable');
  assert.equal(r.kind, 'video');
  assert.equal(calls[0].headers.Range, 'bytes=0-16383');
});

test('播放探活：m3u8 取清单再取第一段，才算通过', async () => {
  const calls = [];
  const fake = async (url) => {
    calls.push(url);
    if (url.endsWith('.m3u8')) {
      return { status: 200, bytes: 80, text: '#EXTM3U\n#EXTINF:6,\nseg-1.ts\n', contentType: 'application/vnd.apple.mpegurl', url };
    }
    return { status: 206, bytes: 2048, text: '', contentType: 'video/mp2t', url };
  };
  const r = await probePlayback({ type: 'video', url: 'https://cdn.example.com/a/index.m3u8' }, { fetch: fake });
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'hls');
  assert.deepEqual(calls, ['https://cdn.example.com/a/index.m3u8', 'https://cdn.example.com/a/seg-1.ts']);
});

test('播放探活：HTML 播放页不算播放成功', async () => {
  const fake = async (url) => ({ status: 200, bytes: 200, text: '<html></html>', contentType: 'text/html', url });
  const r = await probePlayback({ type: 'video', url: 'https://example.com/play/1' }, { fetch: fake });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'needs-parse');
});

test('播放探活：DASH 清单归到需要壳子解析，不冒充坏源', async () => {
  const fake = async (url) => ({ status: 200, bytes: 500, text: '<MPD></MPD>', contentType: 'application/dash+xml; charset=utf-8', url });
  const r = await probePlayback({ type: 'video', url: 'https://cdn.example.com/a/manifest.mpd' }, { fetch: fake });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'needs-parse');
  assert.match(r.error, /DASH/);
});

test('播放探活：磁力链接归到需客户端，不发 HTTP 探测', async () => {
  let called = false;
  const fake = async () => { called = true; throw new Error('不应该请求磁力链接'); };
  const r = await probePlayback({ type: 'video', url: 'magnet:?xt=urn:btih:abc&dn=test' }, { fetch: fake });
  assert.equal(called, false);
  assert.equal(r.ok, false);
  assert.equal(r.status, 'needs-client');
  assert.equal(r.kind, 'magnet');
  assert.match(r.error, /BT/);
});

test('播放探活：m3u8 没有片段不冒充可用', async () => {
  const fake = async (url) => ({ status: 200, bytes: 12, text: '#EXTM3U\n', contentType: 'application/vnd.apple.mpegurl', url });
  const r = await probePlayback({ type: 'video', url: 'https://cdn.example.com/a/index.m3u8' }, { fetch: fake });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'empty-playlist');
});

test('请求头：中文 Referer 会转成 ByteString 安全形式，非法头名丢弃', () => {
  const h = sanitizeHeaders({
    Referer: 'https://example.com/搜索?q=中文',
    'X-Test': 'ok',
    'bad name': 'x',
    'X-Empty': ''
  });
  assert.equal(h.Referer, 'https://example.com/%E6%90%9C%E7%B4%A2?q=%E4%B8%AD%E6%96%87');
  assert.equal(h['X-Test'], 'ok');
  assert.equal(h['bad name'], undefined);
  assert.equal(h['X-Empty'], undefined);
});
