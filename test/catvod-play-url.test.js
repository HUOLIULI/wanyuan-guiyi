import test from 'node:test';
import assert from 'node:assert/strict';
import { pickCatPlayUrl } from '../src/adapters/catvod/index.js';

test('猫源画质列表只取第一条真实播放地址', () => {
  assert.equal(
    pickCatPlayUrl('1080P,http://a.example/v.mp4,720P,http://b.example/v.mp4'),
    'http://a.example/v.mp4'
  );
  assert.equal(pickCatPlayUrl('700P,https://a.example/x.m3u8'), 'https://a.example/x.m3u8');
});

test('猫源纯直链保留 query 里的逗号', () => {
  assert.equal(pickCatPlayUrl('https://a.example/v.mp4?x=1,2'), 'https://a.example/v.mp4?x=1,2');
  assert.equal(pickCatPlayUrl(''), '');
});


test('猫源画质列表中的磁力地址也能提取', () => {
  assert.equal(
    pickCatPlayUrl('1080P,magnet:?xt=urn:btih:abc,720P,http://b.example/v.mp4'),
    'magnet:?xt=urn:btih:abc'
  );
});
