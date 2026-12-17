/**
 * T4 播放契约（DSPlayer 只认这一套）。
 *
 * DSPlayer 拿到 `ac=play` 的返回后：parse=0 就直接播 url，parse=1 才去找解析器/嗅探播放页。
 * 自家桥接源（聚多多）给的是 `/jdd/play` 302 端点，标成 parse=1 就是让壳子去嗅探一个
 * 跳转响应——表现就是黑屏。所以这里钉住两条：
 *   1. 桥接端点必须被识别成「直链」
 *   2. 详情里的回环地址必须按请求方地址改写（局域网/电视盒子才连得上）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { isSelfBridgePlay, retargetSelfLinks } from '../src/server/t4.js';

test('自家桥接播放端点判定为直链', () => {
  assert.equal(isSelfBridgePlay('http://127.0.0.1:7788/jdd/play?u=weiguan%3A%2F%2F1'), true);
  assert.equal(isSelfBridgePlay('http://192.168.1.9:7788/jdd/play?u=x'), true);
  assert.equal(isSelfBridgePlay('http://192.168.1.9:7788/m/jdd/media?url=x'), true);
  assert.equal(isSelfBridgePlay('https://cdn.example.com/a/index.m3u8'), false);
  assert.equal(isSelfBridgePlay('https://cdn.example.com/a/jdd/play'), false);
  assert.equal(isSelfBridgePlay('http://127.0.0.1:7788/jdd/player'), false);
  assert.equal(isSelfBridgePlay(''), false);
});

test('详情多集地址里的回环 host 全部改写', () => {
  const raw = {
    list: [
      {
        vod_play_from: 'jdd',
        vod_play_url:
          '第1集$http://127.0.0.1:7788/jdd/play?u=a#第2集$http://localhost:7788/jdd/play?u=b'
      }
    ]
  };
  const out = retargetSelfLinks(raw, 'http://192.168.1.9:7788');
  const url = out.list[0].vod_play_url;
  assert.ok(!url.includes('127.0.0.1'), url);
  assert.ok(!url.includes('localhost'), url);
  assert.equal((url.match(/192\.168\.1\.9:7788/g) || []).length, 2, url);
});

test('上游自己的地址与普通外链不动', () => {
  const raw = {
    vod_pic: 'https://pic.example.com/a.jpg',
    play: 'http://10.0.0.2:8080/other/play?u=1',
    text: '第1集$https://cdn.example.com/a.m3u8'
  };
  assert.deepEqual(retargetSelfLinks(raw, 'http://192.168.1.9:7788'), raw);
});
