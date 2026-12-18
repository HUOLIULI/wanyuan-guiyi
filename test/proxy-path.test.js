/**
 * 代理路径 token：HLS 分片丢 query 时仍能带着鉴权回到 /proxy。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { rewritePlaylist } from '../src/core/hls.js';
import { proxyPathPrefix, proxyTailOf, proxyTokenOf } from '../src/core/proxy-path.js';

const playlist = [
  '#EXTM3U',
  '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
  '#EXT-X-MAP:URI="init.mp4"',
  'seg-1.ts',
  'https://cdn.example.com/abs.ts'
].join('\n');

test('HLS 相对地址改写成 /proxy/<token>/ 路径形态', () => {
  const out = rewritePlaylist(playlist, 'https://cdn.example.com/vod/list.m3u8?sig=1', '/proxy', {
    token: 't0k'
  });
  assert.match(out, /URI="\/proxy\/t0k\/https%3A%2F%2Fcdn\.example\.com%2Fvod%2Fkey\.bin%3Fsig%3D1"/);
  assert.match(out, /URI="\/proxy\/t0k\/https%3A%2F%2Fcdn\.example\.com%2Fvod%2Finit\.mp4%3Fsig%3D1"/);
  assert.match(out, /^\/proxy\/t0k\/https%3A%2F%2Fcdn\.example\.com%2Fvod%2Fseg-1\.ts%3Fsig%3D1$/m);
  // 绝对地址默认不多绕一跳
  assert.match(out, /^https:\/\/cdn\.example\.com\/abs\.ts$/m);
  assert.doesNotMatch(out, /\/proxy\/t0k\/vod\/list\.m3u8/);
});

test('没有 token 时也走自包含路径', () => {
  const out = rewritePlaylist(playlist, 'https://cdn.example.com/vod/list.m3u8', '/proxy');
  assert.match(out, /^\/proxy\/https%3A%2F%2Fcdn\.example\.com%2Fvod%2Fseg-1\.ts$/m);
  assert.match(out, /URI="\/proxy\/https%3A%2F%2Fcdn\.example\.com%2Fvod%2Fkey\.bin"/);
});

test('多级代理前缀仍带 token', () => {
  const out = rewritePlaylist('seg.ts', 'https://cdn.example.com/a/list.m3u8', '/unified-proxy/proxy', {
    token: 'abc'
  });
  assert.equal(out, '/unified-proxy/proxy/abc/https%3A%2F%2Fcdn.example.com%2Fa%2Fseg.ts');
});

test('路径 token 解析与尾巴剥离', () => {
  assert.equal(proxyTokenOf('/proxy/t0k/vod/x.ts'), 't0k');
  assert.equal(proxyTokenOf('/proxy/vod/x.ts'), 'vod');
  assert.equal(proxyTokenOf('/proxy'), '');
  assert.equal(proxyTailOf('/proxy/t0k/vod/x.ts', 't0k'), 'vod/x.ts');
  assert.equal(proxyTailOf('/proxy/t0k', 't0k'), '');
  assert.equal(proxyTailOf('/proxy/vod/x.ts', 't0k'), 'vod/x.ts');
  assert.equal(proxyPathPrefix('/proxy/', 't0k'), '/proxy/t0k');
  assert.equal(proxyPathPrefix('/proxy', ''), '/proxy');
});
