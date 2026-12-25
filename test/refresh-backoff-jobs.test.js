import test from 'node:test';
import assert from 'node:assert/strict';
import { runEpgRefresh, runIptvRefresh } from '../src/automation/jobs.js';

test('直播重拉：退避中的源不试，其余照常，摘要能报退避数', async () => {
  const now = Date.now();
  const calls = [];
  const sources = [
    { id: 'bad', name: '坏上游', enabled: true, checkedAt: now - 7 * 3600_000, backoff: true, nextRetryAt: now + 3600_000, error: '超时' },
    { id: 'ok', name: '正常上游', enabled: true, checkedAt: now - 7 * 3600_000, backoff: false, error: '' }
  ];
  const iptv = {
    listSources: () => sources,
    refresh: async (id) => {
      calls.push(id);
      return { id, name: '正常上游', channels: 10, notModified: true };
    }
  };
  const r = await runIptvRefresh({ iptv });
  assert.deepEqual(calls, ['ok']);
  assert.equal(r.backoff, 1);
  assert.equal(r.attempted, 1);
  assert.equal(r.unchanged, 1);
});

test('节目单刷新：退避中的源不试，其余照常', async () => {
  const now = Date.now();
  const calls = [];
  const sources = [
    { id: 'bad', name: '坏 EPG', enabled: true, checkedAt: now - 7 * 3600_000, backoff: true, nextRetryAt: now + 3600_000, error: 'HTTP 500' },
    { id: 'ok', name: '正常 EPG', enabled: true, checkedAt: now - 7 * 3600_000, backoff: false, error: '' }
  ];
  const epg = {
    listSources: () => sources,
    refresh: async (id) => {
      calls.push(id);
      return { id, name: '正常 EPG', channels: 2, programmes: 20, notModified: false };
    }
  };
  const r = await runEpgRefresh({ iptv: { epg } });
  assert.deepEqual(calls, ['ok']);
  assert.equal(r.backoff, 1);
  assert.equal(r.attempted, 1);
  assert.equal(r.refreshed.length, 1);
});
