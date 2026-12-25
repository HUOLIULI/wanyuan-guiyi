import test from 'node:test';
import assert from 'node:assert/strict';
import { IptvManager } from '../src/iptv/store.js';

function src(id, items, extra = {}) {
  return { id, name: id, url: `https://example.com/${id}.m3u`, enabled: true, items, lastSync: '2026-12-24T00:00:00Z', ...extra };
}
function line(name, url) {
  return { group: '测试', name, url };
}
function probe(ok, ts = Date.now()) {
  return { ok, ts, kbps: ok ? 1200 : null, ttfb: ok ? 80 : null };
}

function manager() {
  const m = new IptvManager({ configDir: '/tmp/wy-iptv-health-unused' });
  const p = {
    'http://a/1': probe(true), 'http://a/2': probe(true), 'http://a/3': probe(true), 'http://a/4': probe(false),
    'http://b/1': probe(false), 'http://b/2': probe(false),
    'http://d/1': probe(true), 'http://d/2': probe(true), 'http://d/3': probe(false), 'http://d/4': probe(false),
    'http://e/1': probe(true),
    'http://f/1': probe(true),
    'http://i/1': probe(false)
  };
  m.state = {
    version: 1,
    sources: [
      src('a', [line('A1', 'http://a/1'), line('A2', 'http://a/2'), line('A3', 'http://a/3'), line('A4', 'http://a/4')]),
      src('b', [line('B1', 'http://b/1'), line('B2', 'http://b/2')]),
      src('c', [line('C1', 'http://c/1'), line('C2', 'http://c/2')]),
      src('d', [line('D', 'http://d/1'), line('D', 'http://d/2'), line('D', 'http://d/3'), line('D', 'http://d/4')]),
      src('e', [line('E1', 'http://e/1')], { enabled: false }),
      src('f', [line('F1', 'http://f/1')], { error: 'HTTP 500', errorAt: Date.now() }),
      src('g', [line('G1', 'rtmp://live.example.com/g')]),
      src('h', []),
      src('i', [line('I', 'http://i/1'), line('I', 'http://i/2'), line('I', 'http://i/3'), line('I', 'http://i/4')])
    ],
    probes: p
  };
  return m;
}

test('订阅健康：健康 / 全失效 / 冷启动 / 部分可用 / 停用 / 拉取失败 / 不可测 / 无频道', () => {
  const list = manager().listSources();
  const by = Object.fromEntries(list.map((s) => [s.id, s.health]));
  assert.equal(by.a.state, 'healthy');
  assert.equal(by.a.reason, 'mostly_available');
  assert.equal(by.a.ratio, 75);
  assert.equal(by.b.state, 'dead');
  assert.equal(by.b.reason, 'all_lines_failed');
  assert.equal(by.c.state, 'unknown');
  assert.equal(by.c.reason, 'cold');
  assert.equal(by.d.state, 'degraded');
  assert.equal(by.d.reason, 'partial_availability');
  assert.equal(by.d.ratio, 50);
  assert.equal(by.e.state, 'disabled');
  assert.equal(by.e.reason, 'manual_disabled');
  assert.equal(by.f.state, 'degraded');
  assert.equal(by.f.reason, 'refresh_failed');
  assert.ok(by.f.at > 0);
  assert.equal(by.g.state, 'unknown');
  assert.equal(by.g.reason, 'unprobeable');
  assert.equal(by.h.state, 'unknown');
  assert.equal(by.h.reason, 'no_lines');
  assert.equal(by.i.state, 'unknown');
  assert.equal(by.i.reason, 'insufficient_samples');
});

test('订阅健康计数：停用与异常分开算，不改变 enabled', () => {
  const m = manager();
  const st = m.stats();
  assert.deepEqual(st.sourceHealth, { healthy: 1, degraded: 2, dead: 1, unknown: 4, disabled: 1 });
  assert.equal(m.find('b').enabled, true);
  assert.equal(m.find('e').enabled, false);
});

test('频道健康：按线路聚合，停用源不进频道表', () => {
  const m = manager();
  const chans = Object.fromEntries(m.channels().map((c) => [c.name, c.health]));
  assert.equal(chans.A1.state, 'healthy');
  assert.equal(chans.B1.state, 'dead');
  assert.equal(chans.C1.state, 'unknown');
  assert.equal(chans.D.state, 'degraded');
  assert.equal(chans.F1.state, 'healthy');
  assert.equal(chans.G1.state, 'unknown');
  assert.equal(chans.I.state, 'unknown');
  assert.equal(chans.I.reason, 'insufficient_samples');
  assert.equal(chans.E1, undefined);
});
