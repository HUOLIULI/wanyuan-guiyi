/**
 * 电台存储与解析测试：
 *   m3u/txt 解析、跨源去重、原子落盘与重载、启停状态（含连续失败自动停用）、
 *   源删除的线路回收、搜索/分组/分页。
 * 不发起真实网络：探测通过注入的 probeStream 模拟。
 * 每个用例使用独立临时目录，避免 radio.json 跨用例累积。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RadioManager, MANUAL_SOURCE_ID, RADIO_FILE } from '../src/radio/store.js';
import { parsePlaylist, parseM3u, parseTxt, channelIdOf, normName } from '../src/radio/parse.js';

let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-radio-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function manager(probeStream) {
  return new RadioManager({
    configDir: dir,
    logger: { info() {}, warn() {}, error() {} },
    probeStream: probeStream || (async () => ({ ok: true, ttfb: 10, kind: 'media', protocol: 'http' }))
  });
}

const M3U = `#EXTM3U
#EXTINF:-1 group-title="新闻" tvg-logo="https://img.example/a.png",中央台 A
https://stream.example/a.m3u8
#EXTINF:-1 group-title="新闻" tvg-logo="https://img.example/a.png",中央台 A
https://stream.example/a.m3u8
#EXTINF:-1 group-title="音乐",电台 B
https://stream.example/b.mp3
#EXTINF:-1,电台 C
#EXTGRP:财经
https://stream.example/c`;

const TXT = `音乐,#genre#
深夜电台,https://txt.example/deep.mp3
坏行没有逗号和地址
新闻,#genre#
财经台,https://txt.example/finance.m3u8`;

test('m3u 解析保留分组、台标、EXTGRP 与 HLS 地址', () => {
  const parsed = parseM3u(M3U);
  assert.equal(parsed.items.length, 4);
  assert.equal(parsed.items[0].name, '中央台 A');
  assert.equal(parsed.items[0].group, '新闻');
  assert.equal(parsed.items[0].logo, 'https://img.example/a.png');
  assert.equal(parsed.items[0].url, 'https://stream.example/a.m3u8');
  assert.equal(parsed.items[3].name, '电台 C');
  assert.equal(parsed.items[3].group, '财经');
  assert.equal(parsed.errors.length, 0);
});

test('m3u 重复 URL 只入库一次；同名不同 URL 合并为多线路', async () => {
  const m = await manager().load();
  const first = await m.addSource({ text: M3U, name: 'm3u源' });
  assert.equal(first.channelsAdded, 3, 'A/B/C 三个频道');
  assert.equal(first.streamsAdded, 3, 'A 的重复行不计为新线路');
  assert.equal(first.duplicated, 1);

  // 同名新线路合并到同一频道。
  const second = await m.importEntries([
    { name: '中央台 A', group: '新闻', url: 'https://stream.example/a2.m3u8' }
  ], { sourceId: 'src-extra' });
  assert.equal(second.channelsAdded, 0);
  assert.equal(second.streamsAdded, 1);
  const a = m.queryChannels({ q: '中央台', pageSize: 50 }).items[0];
  assert.equal(a.streamCount, 2);
  assert.deepEqual(a.streams.map((s) => s.protocol), ['hls', 'hls']);
  assert.ok(a.sourceIds.some((id) => id.startsWith('rdo-src-text-')));
  assert.ok(a.sourceIds.includes('src-extra'));

  // 同一文本源再次导入：URL 全部命中全局去重，不产生新频道/线路。
  const again = await m.addSource({ text: M3U, name: 'm3u源' });
  assert.equal(again.channelsAdded, 0);
  assert.equal(again.streamsAdded, 0);
  assert.equal(again.duplicated, 4);
});

test('txt 解析支持 #genre# 分组，并收集失败行原因', async () => {
  const parsed = parsePlaylist(TXT);
  assert.equal(parsed.kind, 'txt');
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].group, '音乐');
  assert.equal(parsed.items[0].name, '深夜电台');
  assert.equal(parsed.items[1].group, '新闻');
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0].reason, /格式/);

  const m = await manager().load();
  const r = await m.addSource({ text: TXT, name: 'txt源' });
  assert.equal(r.channelsAdded, 2);
  assert.equal(r.streamsAdded, 2);
  assert.equal(r.failed, 1);
  assert.equal(r.errors[0].line, 3);
});

test('手动单条添加写入内置 manual 源；非法地址返回可行动错误', async () => {
  const m = await manager().load();
  const ch = await m.addChannel({
    name: '手动电台',
    url: 'https://manual.example/live',
    group: '自定义'
  });
  assert.equal(ch.name, '手动电台');
  assert.equal(ch.group, '自定义');
  assert.equal(ch.streams[0].sourceId, MANUAL_SOURCE_ID);
  assert.equal(ch.streams[0].protocol, 'https');

  await assert.rejects(
    m.addChannel({ name: '坏电台', url: 'not-a-url' }),
    /地址/
  );
});

test('落盘为 config/radio.json，新实例重载后频道、线路、分组与启停状态一致', async () => {
  const file = path.join(dir, RADIO_FILE);
  const m = await manager().load();
  await m.importEntries([
    { name: '新闻一台', group: '新闻', url: 'https://a.example/1.m3u8' },
    { name: '音乐台', group: '音乐', url: 'https://b.example/2.mp3' }
  ], { sourceId: 'src-x' });
  const manual = await m.addChannel({ name: '手动电台', url: 'https://c.example/live' });
  await m.setEnabled(manual.id, false, { by: 'admin' });

  const stat = await fs.stat(file);
  assert.ok(stat.size > 0);
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(raw.version, 1);
  assert.ok(Array.isArray(raw.channels));
  assert.ok(raw.sources.some((s) => s.id === MANUAL_SOURCE_ID));

  const m2 = await manager().load();
  const list = m2.queryChannels({ pageSize: 500 });
  assert.equal(list.total, 3);
  const reloaded = m2.findChannel(manual.id);
  assert.ok(reloaded);
  assert.equal(reloaded.enabled, false);
  assert.equal(reloaded.reason, 'manual');
  assert.equal(reloaded.by, 'admin');
  assert.ok(reloaded.at > 0);
  assert.equal(m2.findChannel(channelIdOf('新闻一台')).group, '新闻');
});

test('连续探测失败达到阈值自动停用（reason=patrol），手动启用清零；失败不删除频道', async () => {
  const m = await manager(async () => ({
    ok: false,
    error: 'HTTP 502',
    kind: 'unknown',
    ttfb: 0,
    ts: Date.now()
  })).load();
  const ch = await m.addChannel({ name: '会挂的电台', url: 'https://dead.example/x.mp3' });
  const id = ch.id;

  const first = await m.probe({ force: true, concurrency: 2, timeout: 1000, autoDisableAfter: 2 });
  assert.equal(first.failed, 1);
  let cur = m.findChannel(id);
  assert.equal(cur.enabled, true);
  assert.equal(cur.failStreak, 1);

  const second = await m.probe({ force: true, concurrency: 2, timeout: 1000, autoDisableAfter: 2 });
  assert.equal(second.disabled, 1);
  cur = m.findChannel(id);
  assert.equal(cur.enabled, false);
  assert.equal(cur.reason, 'patrol');
  assert.equal(cur.by, 'radio-probe');
  assert.equal(cur.failStreak, 2);
  assert.ok(m.findChannel(id), '自动停用不能删除电台');

  const enabled = await m.setEnabled(id, true);
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.reason, '');
  assert.equal(enabled.failStreak, 0);
});

test('不可探测协议（rtmp）不计失败、不触发自动停用', async () => {
  const m = await manager(async () => ({
    ok: null,
    skipped: true,
    kind: 'ffmpeg',
    note: 'ffmpeg 协议'
  })).load();
  const ch = await m.addChannel({ name: 'RTMP 电台', url: 'rtmp://live.example/app/stream' });
  await m.probe({ force: true, autoDisableAfter: 1 });
  const cur = m.findChannel(ch.id);
  assert.equal(cur.enabled, true);
  assert.equal(cur.failStreak, 0);
  assert.equal(m.channelStatus(cur), 'unknown');
});

test('删除导入源回收其线路与空频道，保留其它源的同名线路', async () => {
  const m = await manager().load();
  await m.importEntries([
    { name: '共有电台', group: 'G', url: 'https://a.example/1.mp3' }
  ], { sourceId: 'src-del' });
  await m.importEntries([
    { name: '共有电台', group: 'G', url: 'https://b.example/2.mp3' }
  ], { sourceId: 'src-keep' });
  m.state.sources.push(
    { id: 'src-del', name: '待删', kind: 'txt', addedAt: Date.now() },
    { id: 'src-keep', name: '保留', kind: 'txt', addedAt: Date.now() }
  );

  const before = m.findChannel(channelIdOf('共有电台'));
  assert.equal(before.streams.length, 2);

  const r = await m.removeSource('src-del');
  assert.equal(r.streamsRemoved, 1);
  const after = m.findChannel(before.id);
  assert.ok(after);
  assert.equal(after.streams.length, 1);
  assert.equal(after.streams[0].sourceId, 'src-keep');

  await m.removeSource('src-keep');
  assert.equal(m.findChannel(before.id), null);
});

test('搜索、分组筛选与分页', async () => {
  const m = await manager().load();
  await m.importEntries([
    { name: '新闻一台', group: '新闻', url: 'https://p.example/1' },
    { name: '新闻二台', group: '新闻', url: 'https://p.example/2' },
    { name: '音乐台', group: '音乐', url: 'https://p.example/3' }
  ], { sourceId: 'src-page' });

  const all = m.queryChannels({ pageSize: 2 });
  assert.equal(all.total, 3);
  assert.equal(all.pages, 2);
  assert.equal(all.items.length, 2);

  const news = m.queryChannels({ group: '新闻', pageSize: 50 });
  assert.equal(news.total, 2);
  assert.ok(news.groups.some((g) => g.name === '音乐' && g.count === 1));

  const hit = m.queryChannels({ q: '音乐', pageSize: 50 });
  assert.equal(hit.total, 1);
  assert.equal(hit.items[0].name, '音乐台');

  const byUrl = m.queryChannels({ q: 'p.example/2' });
  assert.equal(byUrl.total, 1);
});

test('名称归一与稳定 id：括号备注/空白不影响合并', () => {
  assert.equal(normName('中央 电台（高清）'), normName('中央电台'));
  assert.equal(channelIdOf('中央 电台（高清）'), channelIdOf('中央电台'));
  assert.match(channelIdOf('x'), /^rdo-[0-9a-f]{12}$/);
});

test('空文本与无法识别的内容：解析层给明确错误，导入不抛裸异常', async () => {
  const empty = parsePlaylist('');
  assert.equal(empty.kind, 'empty');
  assert.equal(empty.errors.length, 1);

  const m = await manager().load();
  const r = await m.addSource({ text: '@@@\n没有逗号的一行\n' });
  assert.equal(r.streamsAdded, 0);
  assert.ok(r.failed >= 1);
  assert.equal(r.channelsAdded, 0);
});
