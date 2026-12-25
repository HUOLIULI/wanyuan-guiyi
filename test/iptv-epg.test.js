import test from 'node:test';
import assert from 'node:assert/strict';
import { EpgManager, parseXmltv, parseXmltvTime, normEpgName } from '../src/iptv/epg.js';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<tv date="20261224080000 +0800">
  <channel id="545932"><display-name>CCTV-1 综合</display-name></channel>
  <channel id="539631"><display-name>浙江公共新闻</display-name></channel>
  <channel id="999"><display-name>停播测试</display-name></channel>
  <programme channel="545932" start="20261224080000 +0800" stop="20261224090000 +0800">
    <title>早间新闻</title><desc>测试节目</desc>
  </programme>
  <programme channel="545932" start="20261224090000 +0800">
    <title>生活提示</title>
  </programme>
  <programme channel="539631" start="20261224083000 +0800" stop="20261224093000 +0800">
    <title>浙江新闻</title>
  </programme>
</tv>`;

const NOW = Date.parse('2026-12-24T08:30:00+08:00');

test('XMLTV 时间：带时区按 UTC 解析，节目 stop 缺失时用下一档补', () => {
  assert.equal(parseXmltvTime('20261224080000 +0800'), Date.parse('2026-12-24T08:00:00+08:00'));
  assert.equal(parseXmltvTime('20261224000000 +0000'), Date.parse('2026-12-24T00:00:00Z'));
  const r = parseXmltv(XML, { now: NOW });
  assert.equal(r.channels.length, 3);
  assert.equal(r.programmes.length, 3);
  const second = r.programmes.find((p) => p.title === '生活提示');
  assert.equal(second.start, Date.parse('2026-12-24T09:00:00+08:00'));
  assert.equal(second.stop, second.start + 3600000);
});

test('EPG 匹配：CCTV1 能吃到 CCTV-1 综合，但 CCTV 裸呼号不能吃 CCTV4K', () => {
  assert.equal(normEpgName('CCTV-1 综合'), 'cctv1综合');
  assert.equal(normEpgName('CCTV1'), 'cctv1');
  const m = new EpgManager({ configDir: '/tmp/wy-epg-unused' });
  m.state.sources = [{ id: 's', name: 's', url: 'https://example.com/epg.xml', enabled: true }];
  m.cache.sources.s = {
    channels: [
      { id: '545932', names: ['CCTV-1 综合'] },
      { id: '539634', names: ['CCTV4K'] }
    ],
    programmes: []
  };
  assert.deepEqual(m.match('CCTV1'), { id: '545932', name: 'CCTV-1 综合' });
  assert.equal(m.match('CCTV-世界地理'), null);
});

test('EPG 现在播/下一档与节目单：停用源不参与，空节目不挂 epg', () => {
  const m = new EpgManager({ configDir: '/tmp/wy-epg-unused' });
  m.state.sources = [{ id: 's', name: 's', url: 'https://example.com/epg.xml', enabled: true }];
  const parsed = parseXmltv(XML, { now: NOW });
  m.cache.sources.s = { ...parsed, updatedAt: NOW };
  const channels = [
    { name: 'CCTV1', epgId: '' },
    { name: '浙江公共新闻', epgId: '' },
    { name: '停播测试', epgId: '' },
    { name: '没有节目', epgId: '' }
  ];
  m.decorate(channels, NOW);
  assert.equal(channels[0].epg.now.title, '早间新闻');
  assert.equal(channels[0].epg.next.title, '生活提示');
  assert.equal(channels[1].epg.now.title, '浙江新闻');
  assert.equal(channels[2].epg, null);
  assert.equal(channels[3].epg, null);

  const guide = m.guide({ name: 'CCTV1', at: NOW });
  assert.equal(guide.channelId, '545932');
  assert.equal(guide.programmes.length, 2);
  assert.equal(guide.now.title, '早间新闻');

  m.state.sources[0].enabled = false;
  m.index = null;
  m.matchCache.clear();
  const off = m.guide({ name: 'CCTV1', at: NOW });
  assert.equal(off.programmes.length, 0);
});
