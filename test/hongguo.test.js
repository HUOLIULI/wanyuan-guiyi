import test from 'node:test';
import assert from 'node:assert/strict';
import { hgMedia } from '../src/server/routes/hongguo.js';

test('短剧网关媒体地址只套一层模块前缀', () => {
  const base = 'http://192.168.1.8:7788';
  assert.equal(hgMedia('/api/v1/image?x=1', base), `${base}/m/hongguo/api/v1/image?x=1`);
  assert.equal(hgMedia(`${base}/m/hongguo/api/v1/image?x=1`, base), `${base}/m/hongguo/api/v1/image?x=1`);
  assert.equal(hgMedia('http://127.0.0.1:43541/v1/media/a/stream.mp4', base), `${base}/m/hongguo/v1/media/a/stream.mp4`);
  assert.equal(hgMedia('https://cdn.example.com/a.jpg', base), 'https://cdn.example.com/a.jpg');
  assert.equal(hgMedia('', base), '');
});
