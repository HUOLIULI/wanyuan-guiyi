import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IptvManager } from '../src/iptv/store.js';

function line(name, url, group = '测试') {
  return { group, name, url };
}
function sample() {
  const m = new IptvManager({ configDir: '/tmp/wy-iptv-override-unused' });
  m.state = {
    version: 2,
    sources: [{
      id: 'a',
      name: 'a',
      url: 'https://example.com/a.m3u',
      enabled: true,
      items: [
        line('央视一台', 'http://a/1', '央视频道'),
        line('卫视二台', 'http://a/2', '卫视频道')
      ]
    }],
    probes: {
      'http://a/1': { ok: true, ts: Date.now(), kbps: 3000, ttfb: 50 },
      'http://a/2': { ok: true, ts: Date.now(), kbps: 1200, ttfb: 90 }
    },
    overrides: {}
  };
  return m;
}
const keyOf = (m, name) => m.channels({ includeHidden: true }).find((c) => c.name === name)?.key;

function sample4() {
  const m = new IptvManager({ configDir: '/tmp/wy-iptv-override-unused' });
  m.state = {
    version: 2,
    sources: [{
      id: 'a',
      name: 'a',
      url: 'https://example.com/a.m3u',
      enabled: true,
      items: [
        line('甲台', 'http://a/1', '测试'),
        line('乙台', 'http://a/2', '测试'),
        line('丙台', 'http://a/3', '测试'),
        line('丁台', 'http://a/4', '测试')
      ]
    }],
    probes: {
      'http://a/1': { ok: true, ts: Date.now(), kbps: 4000, ttfb: 40 },
      'http://a/2': { ok: true, ts: Date.now(), kbps: 3000, ttfb: 50 },
      'http://a/3': { ok: true, ts: Date.now(), kbps: 2000, ttfb: 60 },
      'http://a/4': { ok: true, ts: Date.now(), kbps: 1000, ttfb: 70 }
    },
    overrides: {}
  };
  return m;
}

test('频道编排：改名/改分组进入 txt 与 m3u，原台名不再输出', async () => {
  const m = sample();
  const key = keyOf(m, '央视一台');
  await m.overrideChannel(key, { name: '中央一台', group: '精选' });
  const ch = m.channels().find((c) => c.key === key);
  assert.equal(ch.name, '中央一台');
  assert.equal(ch.group, '精选');
  assert.equal(ch.custom, true);

  const txt = m.buildTxt();
  assert.match(txt, /精选,#genre#/);
  assert.match(txt, /中央一台,http:\/\/a\/1/);
  assert.doesNotMatch(txt, /央视一台/);

  const m3u = m.buildM3u();
  assert.match(m3u, /group-title="精选"/);
  assert.match(m3u, /tvg-name="中央一台"/);
});

test('频道编排：隐藏后从频道表与出口消失，includeHidden 仍可管理', async () => {
  const m = sample();
  const key = keyOf(m, '卫视二台');
  await m.overrideChannel(key, { hidden: true });

  assert.equal(m.channels().some((c) => c.key === key), false);
  assert.equal(m.channels({ includeHidden: true }).find((c) => c.key === key).hidden, true);
  assert.doesNotMatch(m.buildTxt(), /卫视二台/);
  assert.doesNotMatch(m.buildM3u(), /卫视二台/);
  assert.equal(m.stats().hiddenChannels, 1);
  assert.equal(m.groups().some((g) => g.name === '卫视频道'), false);
});

test('频道编排：置顶优先于测速，取消后回到速度排序', async () => {
  const m = sample();
  const key = keyOf(m, '卫视二台');
  await m.overrideChannel(key, { order: 1 });
  assert.equal(m.channels()[0].key, key);
  assert.equal(m.ordered({ order: 'name' })[0].key, key);
  await m.overrideChannel(key, { order: 0 });
  assert.equal(m.channels()[0].name, '央视一台');
});

test('频道编排：恢复默认清掉覆盖，重名与非法台标被拒绝', async () => {
  const m = sample();
  const key = keyOf(m, '央视一台');
  await m.overrideChannel(key, { name: '中央一台', group: '精选' });
  await assert.rejects(() => m.overrideChannel(key, { name: '卫视二台' }), /同名频道/);
  await assert.rejects(() => m.overrideChannel(key, { logo: 'javascript:alert(1)' }), /http\(s\)/);
  await m.clearOverride(key);
  const ch = m.channels().find((c) => c.key === key);
  assert.equal(ch.name, '央视一台');
  assert.equal(ch.group, '央视频道');
  assert.equal(ch.custom, false);
});

test('频道编排：落盘后重新 load 仍然生效', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-iptv-override-'));
  const m = sample();
  m.configDir = dir;
  m.file = path.join(dir, 'iptv.json');
  const key = keyOf(m, '央视一台');
  await m.overrideChannel(key, { name: '中央一台', hidden: true });
  const again = new IptvManager({ configDir: dir });
  await again.load();
  const ch = again.channels({ includeHidden: true }).find((c) => c.key === key);
  assert.equal(ch.name, '中央一台');
  assert.equal(ch.hidden, true);
  await fs.rm(dir, { recursive: true, force: true });
});

test('批量编排：一次改分组并隐藏，txt/m3u 同时生效', async () => {
  const m = sample();
  const a = keyOf(m, '央视一台');
  const b = keyOf(m, '卫视二台');
  const r = await m.overrideChannels([a, b], { group: '批量组', hidden: true });
  assert.equal(r.updated, 2);
  assert.equal(r.keys.length, 2);
  assert.equal(m.stats().hiddenChannels, 2);
  const all = m.channels({ includeHidden: true });
  assert.equal(all.find((c) => c.key === a).group, '批量组');
  assert.equal(all.find((c) => c.key === b).hidden, true);
  assert.doesNotMatch(m.buildTxt(), /央视一台|卫视二台/);
  assert.equal(m.groups().length, 0);
});

test('批量编排：置顶按当前顺序编号，取消置顶回到测速排序', async () => {
  const m = sample();
  const a = keyOf(m, '央视一台');
  const b = keyOf(m, '卫视二台');
  await m.overrideChannel(b, { order: 1 });
  const top = await m.overrideChannels([a, b], { action: 'top' });
  assert.equal(top.updated, 2);
  const all = m.channels();
  assert.equal(all[0].key, b);
  assert.equal(all[1].key, a);
  assert.equal(all[0].order, 1);
  assert.equal(all[1].order, 2);
  await m.overrideChannels([a, b], { action: 'untop' });
  assert.equal(m.channels()[0].key, a);
  assert.equal(m.channels().every((c) => !c.order), true);
});

test('批量编排：置顶子集时未选中的旧置顶顺延，不撞号', async () => {
  const m = sample();
  const a = keyOf(m, '央视一台');
  const b = keyOf(m, '卫视二台');
  await m.overrideChannel(b, { order: 1 });
  const top = await m.overrideChannels([a], { action: 'top' });
  assert.equal(top.updated, 1);
  assert.equal(top.reordered, 1);
  const all = m.channels();
  assert.equal(all[0].key, a);
  assert.equal(all[0].order, 1);
  assert.equal(all.find((c) => c.key === b).order, 2);
});

test('批量编排：恢复默认清掉改名、分组、置顶与隐藏', async () => {
  const m = sample();
  const a = keyOf(m, '央视一台');
  const b = keyOf(m, '卫视二台');
  await m.overrideChannel(a, { name: '中央一台', group: '精选', order: 1, hidden: true });
  await m.overrideChannel(b, { group: '精选' });
  const r = await m.overrideChannels([a, b], { action: 'reset' });
  assert.equal(r.cleared, 2);
  const all = m.channels({ includeHidden: true });
  assert.equal(all.find((c) => c.key === a).name, '央视一台');
  assert.equal(all.find((c) => c.key === a).group, '央视频道');
  assert.equal(all.find((c) => c.key === a).hidden, false);
  assert.equal(all.find((c) => c.key === b).group, '卫视频道');
});

test('批量编排：缺 key / 批量改名 / 批量排序都在写入前拒绝', async () => {
  const m = sample();
  const a = keyOf(m, '央视一台');
  await assert.rejects(() => m.overrideChannels([a, 'nope'], { hidden: true }), /频道不存在/);
  assert.equal(m.state.overrides[a], undefined);
  await assert.rejects(() => m.overrideChannels([a], { name: '批量名' }), /不支持改名/);
  await assert.rejects(() => m.overrideChannels([a], { order: 1 }), /只支持置顶/);
  await assert.rejects(() => m.overrideChannels([a], { action: 'wat' }), /未知批量动作/);
  assert.equal(m.state.overrides[a], undefined);
});

test('批量编排：缺 key / 批量改名 / 批量排序都在写入前拒绝', async () => {
  const m = sample();
  const a = keyOf(m, '央视一台');
  await assert.rejects(() => m.overrideChannels([a, 'nope'], { hidden: true }), /频道不存在/);
  assert.equal(m.state.overrides[a], undefined);
  await assert.rejects(() => m.overrideChannels([a], { name: '批量名' }), /不支持改名/);
  await assert.rejects(() => m.overrideChannels([a], { order: 1 }), /只支持置顶/);
  await assert.rejects(() => m.overrideChannels([a], { action: 'wat' }), /未知批量动作/);
  assert.equal(m.state.overrides[a], undefined);
});

test('拖拽排序：按 beforeKey 插入，非置顶频道固化为 manual 序', async () => {
  const m = sample4();
  const [a, b, c, d] = ['甲台', '乙台', '丙台', '丁台'].map((n) => keyOf(m, n));
  assert.deepEqual(m.channels().map((x) => x.name), ['甲台', '乙台', '丙台', '丁台']);

  const r = await m.moveChannel(c, a);
  assert.equal(r.moved, true);
  assert.deepEqual(m.channels().map((x) => x.name), ['丙台', '甲台', '乙台', '丁台']);
  assert.deepEqual(m.channels().map((x) => x.manual), [true, true, true, true]);
  assert.deepEqual(m.channels().map((x) => x.order), [1, 2, 3, 4]);

  // 已经贴在目标前面：不重复写盘
  const same = await m.moveChannel(a, b);
  assert.equal(same.moved, false);

  // 放到末尾
  await m.moveChannel(d, '');
  assert.deepEqual(m.channels().map((x) => x.name), ['丙台', '甲台', '乙台', '丁台']);
  await m.moveChannel(d, a);
  assert.deepEqual(m.channels().map((x) => x.name), ['丙台', '丁台', '甲台', '乙台']);
});

test('拖拽排序：置顶频道固定在最前，不能被拖或拖到它前面', async () => {
  const m = sample4();
  const [a, b, d] = ['甲台', '乙台', '丁台'].map((n) => keyOf(m, n));
  await m.overrideChannel(b, { order: 1 });
  assert.equal(m.channels()[0].name, '乙台');

  await m.moveChannel(d, a);
  assert.deepEqual(m.channels().map((x) => x.name), ['乙台', '丁台', '甲台', '丙台']);
  assert.equal(m.channels()[0].manual, false);
  assert.equal(m.channels()[0].order, 1);
  assert.equal(m.channels()[1].order, 2);
  assert.equal(m.channels()[1].manual, true);

  await assert.rejects(() => m.moveChannel(b, a), /置顶频道不参与拖拽/);
  await assert.rejects(() => m.moveChannel(a, b), /不能拖到置顶频道前面/);
});

test('拖拽排序：恢复自动排序只清 manual，保留改名与置顶', async () => {
  const m = sample4();
  const [a, b, c] = ['甲台', '乙台', '丙台'].map((n) => keyOf(m, n));
  await m.overrideChannel(b, { order: 1 });
  await m.overrideChannel(a, { name: '甲一' });
  await m.moveChannel(c, a);
  assert.equal(m.channels().some((x) => x.manual), true);

  const r = await m.resetManualOrder();
  assert.equal(r.cleared, 3);
  assert.equal(m.channels().every((x) => !x.manual), true);
  assert.equal(m.channels().find((x) => x.key === b).order, 1);
  assert.equal(m.channels().find((x) => x.key === a).name, '甲一');
});


test('频道编排：epgId 可手工绑定、清空后回到自动匹配，且计入已编排', async () => {
  const m = sample();
  const key = keyOf(m, '央视一台');
  await m.overrideChannel(key, { epgId: '545932' });
  let ch = m.channels().find((c) => c.key === key);
  assert.equal(ch.epgId, '545932');
  assert.equal(ch.custom, true);
  await m.overrideChannel(key, { epgId: '' });
  ch = m.channels().find((c) => c.key === key);
  assert.equal(ch.epgId, '');
  assert.equal(ch.custom, false);
  await assert.rejects(() => m.overrideChannel(key, { epgId: 'x'.repeat(201) }), /最长 200/);
});
