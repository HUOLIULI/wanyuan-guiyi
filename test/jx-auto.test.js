import test from 'node:test';
import assert from 'node:assert/strict';
import { pickMediaUrl, pickIframe, isMediaUrl } from '../src/jx/auto.js';

test('自动嗅探：直接 media、JSON 字段与 url 参数都能取出', () => {
  assert.equal(pickMediaUrl('x https://cdn.example/a.m3u8?x=1 y'), 'https://cdn.example/a.m3u8?x=1');
  assert.equal(pickMediaUrl('player_aaaa={"url":"https:\\/\\/cdn.example\\/b.mp4"}'), 'https://cdn.example/b.mp4');
  assert.equal(pickMediaUrl('https://p.example/?url=https%3A%2F%2Fcdn.example%2Fc.m3u8'), 'https://cdn.example/c.m3u8');
  assert.equal(pickMediaUrl('nothing here'), '');
});

test('自动嗅探：相对 media 与 iframe 会按页面地址补全', () => {
  assert.equal(pickMediaUrl('<source src="/video/d.mp4">', 'https://site.example/play/1'), 'https://site.example/video/d.mp4');
  assert.equal(pickIframe('<iframe src="/player/2"></iframe>', 'https://site.example/play/1'), 'https://site.example/player/2');
  assert.equal(isMediaUrl('https://cdn.example/e.flv'), true);
  assert.equal(isMediaUrl('https://cdn.example/e.html'), false);
});
