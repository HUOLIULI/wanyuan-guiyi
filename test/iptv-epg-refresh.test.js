import test from 'node:test';
import assert from 'node:assert/strict';
import { EpgManager } from '../src/iptv/epg.js';
import { runEpgRefresh } from '../src/automation/jobs.js';

test('EPG 过期：超过 48 小时或上次刷新失败标 stale，停用源不催刷新', () => {
  const now = Date.now();
  const hour = 3600_000;
  const m = new EpgManager({ configDir: '/tmp/wy-epg-unused' });
  m.state.sources = [
    { id: 'fresh', name: '正常', url: 'https://e/1.xml', enabled: true },
    { id: 'old', name: '过期', url: 'https://e/2.xml', enabled: true },
    { id: 'error', name: '异常', url: 'https://e/3.xml', enabled: true, error: '401' },
    { id: 'off', name: '停用', url: 'https://e/4.xml', enabled: false }
  ];
  m.cache.sources = {
    fresh: { channels: [], programmes: [], updatedAt: now - hour },
    old: { channels: [], programmes: [], updatedAt: now - 49 * hour },
    error: { channels: [], programmes: [], updatedAt: now - hour },
    off: { channels: [], programmes: [], updatedAt: now - 100 * hour }
  };
  const list = m.listSources(now);
  assert.equal(list[0].stale, false);
  assert.equal(list[1].stale, true);
  assert.equal(list[1].ageHours, 49);
  assert.equal(list[2].stale, true);
  assert.equal(list[3].stale, false);
  const st = m.stats(now);
  assert.equal(st.enabled, 3);
  assert.equal(st.stale, 2);
});

test('节目单自动刷新：按最久未更新排序，单个失败不拖垮整批', async () => {
  const calls = [];
  const list = [
    { id: 'b', name: 'B', enabled: true, updatedAt: 200 },
    { id: 'a', name: 'A', enabled: true, updatedAt: 100 },
    { id: 'off', name: '停用', enabled: false, updatedAt: 0 },
    { id: 'c', name: 'C', enabled: true, updatedAt: 300 }
  ];
  const ctx = {
    iptv: {
      epg: {
        listSources: () => list,
        refresh: async (id) => {
          calls.push(id);
          if (id === 'a') throw new Error('源站 401，保留旧缓存');
          return { id, name: id.toUpperCase(), channels: 2, programmes: 3 };
        }
      }
    }
  };
  const r = await runEpgRefresh(ctx, { limit: 2 });
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(r.total, 3);
  assert.equal(r.attempted, 2);
  assert.equal(r.refreshed.length, 1);
  assert.equal(r.refreshed[0].id, 'b');
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].id, 'a');
  assert.match(r.failed[0].error, /401/);
});

test('IPTV 未启用：节目单与直播源作业按跳过处理，不记成失败', async () => {
  const epg = await runEpgRefresh({ iptv: null });
  assert.equal(epg.skippedReason, 'IPTV 未启用');
  assert.equal(epg.attempted, 0);
  const { runIptvRefresh } = await import('../src/automation/jobs.js');
  const iptv = await runIptvRefresh({ iptv: null });
  assert.equal(iptv.skippedReason, 'IPTV 未启用');
  assert.equal(iptv.attempted, 0);
});
