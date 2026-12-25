import test from 'node:test';
import assert from 'node:assert/strict';
import { parseM3u } from '../src/iptv/parse.js';
import { buildCatchupUrl, canBuildCatchup } from '../src/iptv/catchup.js';
import { IptvManager } from '../src/iptv/store.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const NOW = 1798113600000; // 固定时间，避免测试跨秒抖动

function manager(items, overrides = {}) {
  const m = new IptvManager({ configDir: '/tmp/wy-iptv-catchup-unused' });
  m.state = {
    version: 2,
    sources: [{
      id: 'a',
      name: 'a',
      url: 'https://example.com/a.m3u',
      enabled: true,
      items
    }],
    probes: {},
    overrides
  };
  return m;
}

test('M3U 回看：头部默认值继承，单条可覆盖类型/天数/模板', () => {
  const text = [
    '#EXTM3U catchup="append" catchup-days="3" catchup-source="&utc={utc}&utcend={utcend}"',
    '#EXTINF:-1 tvg-id="545932" group-title="央视",CCTV-1 综合',
    'https://e/live1.m3u8',
    '#EXTINF:-1 catchup="default" catchup-days="7" catchup-source="https://e/arch2.m3u8?utc={utc}",乙台',
    'https://e/live2.m3u8'
  ].join('\n');
  const items = parseM3u(text);
  assert.equal(items.length, 2);
  assert.equal(items[0].tvgId, '545932');
  assert.equal(items[0].catchup.type, 'append');
  assert.equal(items[0].catchup.days, 3);
  assert.equal(items[0].catchup.source, '&utc={utc}&utcend={utcend}');
  assert.equal(items[1].catchup.type, 'default');
  assert.equal(items[1].catchup.days, 7);
  assert.equal(items[1].catchup.source, 'https://e/arch2.m3u8?utc={utc}');
});

test('M3U 回看：单引号属性与 catchup-back 小时也能读', () => {
  const items = parseM3u([
    "#EXTM3U catchup='shift' catchup-back='36' catchup-source='https://e/a.m3u8?utc={utc}'",
    "#EXTINF:-1 tvg-id='x' group-title='G',甲台",
    'https://e/live.m3u8'
  ].join('\n'));
  assert.equal(items[0].tvgId, 'x');
  assert.equal(items[0].catchup.type, 'shift');
  assert.equal(items[0].catchup.back, 36);
  assert.equal(items[0].catchup.days, 2); // 36 小时向上取整成 2 天，只用于展示
});

test('回看地址：完整模板替换 {utc}/{utcend}，追加模板拼在直播地址后', () => {
  const start = NOW - 2 * HOUR;
  const full = buildCatchupUrl(
    { type: 'default', source: 'https://cdn/arch/ch1.m3u8?utc={utc}&utcend={utcend}', days: 3 },
    { liveUrl: 'https://cdn/live/ch1.m3u8', start, end: start + HOUR, now: NOW }
  );
  assert.equal(
    full,
    `https://cdn/arch/ch1.m3u8?utc=${Math.floor(start / 1000)}&utcend=${Math.floor((start + HOUR) / 1000)}`
  );

  const appended = buildCatchupUrl(
    { type: 'append', source: '&utc={utc}', days: 3 },
    { liveUrl: 'https://cdn/live/ch1.m3u8?token=x', start, end: start + HOUR, now: NOW }
  );
  assert.equal(appended, `https://cdn/live/ch1.m3u8?token=x&utc=${Math.floor(start / 1000)}`);
});

test('回看地址：不认识的 ${offset} 与超出天数一律不构造', () => {
  const meta = { type: 'append', source: '&offset=-${offset}&utcstart=${timestamp}', days: 3 };
  assert.equal(canBuildCatchup(meta, 'https://e/live.m3u8'), false);
  assert.equal(buildCatchupUrl(meta, { liveUrl: 'https://e/live.m3u8', start: NOW - HOUR, now: NOW }), '');

  const ok = { type: 'default', source: 'https://e/a.m3u8?utc={utc}', days: 3 };
  assert.equal(buildCatchupUrl(ok, { start: NOW - 4 * DAY, now: NOW }), '');

  const unknown = { type: 'default', source: 'https://e/a.m3u8?utc={utc}&x={foo}', days: 3 };
  assert.equal(canBuildCatchup(unknown), false);
});

test('回看透传：频道带 tvgId/catchup，导出 M3U 保留属性并可被重新解析', () => {
  const cap = { type: 'default', source: 'https://e/arch.m3u8?utc={utc}&utcend={utcend}', days: 7, back: 0, timeshift: 0 };
  const m = manager([{ group: '央视', name: 'CCTV-1 综合', url: 'https://e/live.m3u8', tvgId: '545932', catchup: cap }]);
  const ch = m.channels()[0];
  assert.equal(ch.tvgId, '545932');
  assert.equal(ch.catchup.days, 7);
  assert.equal(ch.catchup.playable, true);

  const m3u = m.buildM3u();
  assert.match(m3u, /tvg-id="545932"/);
  assert.match(m3u, /catchup="default"/);
  assert.match(m3u, /catchup-days="7"/);
  assert.match(m3u, /catchup-source="https:\/\/e\/arch\.m3u8\?utc=\{utc\}&utcend=\{utcend\}"/);

  const back = parseM3u(m3u)[0];
  assert.equal(back.tvgId, '545932');
  assert.equal(back.catchup.type, 'default');
  assert.equal(back.catchup.days, 7);
  assert.equal(back.catchup.source, cap.source);
});

test('回看方法：窗口内返回地址，超窗口/无声明/模板不支持都明确报错', () => {
  const cap = { type: 'default', source: 'https://e/arch.m3u8?utc={utc}', days: 3, back: 0, timeshift: 0 };
  const m = manager([{ group: 'G', name: '甲台', url: 'https://e/live.m3u8', tvgId: 'a', catchup: cap }]);
  const key = m.channels()[0].key;
  const got = m.catchupUrl({ key, start: NOW - HOUR, end: NOW, now: NOW });
  assert.equal(got.url, `https://e/arch.m3u8?utc=${Math.floor((NOW - HOUR) / 1000)}`);
  assert.throws(() => m.catchupUrl({ key, start: NOW - 4 * DAY, end: NOW, now: NOW }), /超出.*回看/);

  const plain = manager([{ group: 'G', name: '乙台', url: 'https://e/live2.m3u8' }]);
  assert.throws(() => plain.catchupUrl({ key: plain.channels()[0].key, start: NOW - HOUR, now: NOW }), /没有声明回看/);

  const odd = manager([{
    group: 'G',
    name: '丙台',
    url: 'https://e/live3.m3u8',
    catchup: { type: 'append', source: '&offset=-${offset}&utcstart=${timestamp}', days: 3, back: 0, timeshift: 0 }
  }]);
  assert.equal(odd.channels()[0].catchup.playable, false);
  assert.throws(
    () => odd.catchupUrl({ key: odd.channels()[0].key, start: NOW - HOUR, now: NOW }),
    /不支持的变量/
  );
});
