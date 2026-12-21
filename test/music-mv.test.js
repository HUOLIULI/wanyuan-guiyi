/**
 * MV 聚合层的最小契约：iTunes 元数据要能稳定翻译成前端字段，
 * 并且只接受有播放地址的条目——没有 m4v 的结果不能伪装成可播 MV。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMv } from '../src/server/music-mv.js';

test('MV 归一：保留播放地址、16:9 封面与歌手信息', () => {
  const mv = normalizeMv({
    wrapperType: 'track',
    kind: 'music-video',
    trackId: 123,
    trackName: '还在流浪',
    artistName: '周杰伦',
    collectionName: '最伟大的作品',
    artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/Video126/v4/aa/bb/cc/cover/100x100bb.jpg',
    previewUrl: 'https://video-ssl.itunes.apple.com/itunes-assets/Video126/v4/aa/bb/cc/preview.m4v',
    trackTimeMillis: 215000,
    trackViewUrl: 'https://music.apple.com/cn/music-video/123',
    primaryGenreName: '国语流行'
  });
  assert.equal(mv.id, 'itunes-123');
  assert.equal(mv.title, '还在流浪');
  assert.equal(mv.artist, '周杰伦');
  assert.equal(mv.album, '最伟大的作品');
  assert.equal(mv.duration, 215);
  assert.match(mv.cover, /600x600bb\.jpg$/);
  assert.match(mv.stream, /\.m4v$/);
  assert.equal(mv.kind, 'mv');
  assert.equal(mv.preview, true);
});

test('MV 归一：没有 previewUrl 的条目直接丢弃，不返回假播放地址', () => {
  assert.equal(normalizeMv({ trackId: 1, trackName: 'x' }), null);
  assert.equal(normalizeMv(null), null);
});

test('网易云 MV 归一：完整 MP4 与播放 id 都在', async () => {
  const { normalizeNeteaseMv } = await import('../src/server/music-mv.js');
  const mv = normalizeNeteaseMv({
    id: 10886105,
    name: 'Lover',
    artistName: 'Taylor Swift',
    duration: 238000,
    cover: 'https://p1.music.126.net/cover.jpg'
  });
  assert.equal(mv.id, 'netease-10886105');
  assert.equal(mv.title, 'Lover');
  assert.equal(mv.source, '网易云');
  assert.equal(mv.full, true);
  assert.equal(mv.preview, false);
  assert.equal(mv.mode, 'play');
  assert.equal(mv.playId, '10886105');
  assert.equal(normalizeNeteaseMv({ id: 1, name: '超级面对面', duration: 120000 }), null);
});

test('B站卡片：方括号官方 MV 能拆出歌名与歌手，非 MV 卡片被过滤', async () => {
  const { parseBiliCards } = await import('../src/server/music-mv.js');
  const html = `
    <div class="bili-video-card">
      <a href="//www.bilibili.com/video/BV1PK4y1b7dt/">
        <div class="bili-video-card__info--tit" title="【官方MV】Mojito - 周杰伦"></div>
        <div class="bili-video-card__info--author">大家的音乐机</div>
        <div class="bili-video-card__stats__duration">03:09</div>
        <img src="//i0.hdslb.com/bfs/archive/a.jpg" alt="">
      </a>
    </div>
    <div class="bili-video-card">
      <a href="//www.bilibili.com/video/BV1aaaaaaaaa/">
        <div class="bili-video-card__info--tit" title="周杰伦演唱会现场全程"></div>
        <div class="bili-video-card__info--author">路人</div>
        <div class="bili-video-card__stats__duration">05:09</div>
        <img src="//i0.hdslb.com/bfs/archive/b.jpg" alt="">
      </a>
    </div>`;
  const list = parseBiliCards(html, 10);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'bili-BV1PK4y1b7dt');
  assert.equal(list[0].title, 'Mojito');
  assert.equal(list[0].artist, '周杰伦');
  assert.equal(list[0].full, true);
  assert.match(list[0].pageUrl, /BV1PK4y1b7dt/);
});
