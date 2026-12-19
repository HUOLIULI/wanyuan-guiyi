import test from 'node:test';
import assert from 'node:assert/strict';
import { playbackTrusted } from '../src/core/quality.js';

test('播放闸门：影视源需要 playOk；needs-parse 可按配置放行', () => {
  const video = { mediaType: 'video' };
  assert.equal(playbackTrusted(video, { ok: true, play: 1, playOk: 1 }), true);
  assert.equal(playbackTrusted(video, { ok: true, playStatus: 'needs-parse' }), true);
  assert.equal(playbackTrusted(video, { ok: true, playStatus: 'needs-parse' }, { allowParse: false }), false);
  assert.equal(playbackTrusted(video, { ok: true, play: 0, playOk: 0, playStatus: 'error' }), false);
  assert.equal(playbackTrusted(video, null), false);
  // 非影音源不受影响
  assert.equal(playbackTrusted({ mediaType: 'novel' }, null), true);
});
