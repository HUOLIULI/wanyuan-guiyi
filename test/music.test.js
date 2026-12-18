import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSongCards } from '../src/server/music.js';

test('musicbox 搜索页：解析 song-card 的 data-* 与 HTML 实体', () => {
  const html = `<ul>
    <li class="song-card" data-id="228908" data-source="kuwo" data-name="晴天 &amp; 雨" data-artist="周杰伦" data-album="叶惠美" data-duration="269" data-cover="https://img.example/a.jpg" data-extra="{&quot;rid&quot;:&quot;228908&quot;}"></li>
  </ul>`;
  const songs = parseSongCards(html);
  assert.equal(songs.length, 1);
  assert.deepEqual(songs[0], {
    id: '228908',
    source: 'kuwo',
    sourceName: '酷我',
    title: '晴天 & 雨',
    artist: '周杰伦',
    album: '叶惠美',
    duration: 269,
    cover: 'https://img.example/a.jpg',
    extra: { rid: '228908' }
  });
});

test('musicbox 搜索页：缺 source/id/name 的卡片跳过，坏 extra 不拖垮整页', () => {
  const html = `<li class="song-card" data-id="1" data-source="qq" data-name="A" data-extra="not-json"></li>
    <li class="song-card" data-id="2" data-name="缺 source"></li>
    <li class="song-card" data-id="3" data-source="migu" data-name="B"></li>`;
  const songs = parseSongCards(html);
  assert.deepEqual(songs.map((x) => x.id), ['1', '3']);
  assert.deepEqual(songs[0].extra, {});
});
