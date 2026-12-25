/**
 * T4 site 的健康 sidecar：有体检行才写 score/ms，没有就保持原字段。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildT4Config } from '../src/server/t4.js';
import { buildDsConfig } from '../src/server/site-api.js';

const film = { id: 'film', name: '电影源', engine: 'catvod', mediaType: 'video', board: 'tvbox', group: 'film', channel: 'pure', enabled: true, raw: {} };
const registry = { list: () => [film] };

test('T4 site 带 score/ms sidecar，字段是数字', () => {
  const cfg = buildT4Config({
    registry,
    baseUrl: 'http://127.0.0.1:7788',
    healthRows: { film: { ok: true, available: true, ms: 123, playable: true } }
  });
  const site = cfg.sites[0];
  assert.equal(site.wanyuanId, 'film');
  assert.equal(site.ms, 123);
  assert.equal(typeof site.score, 'number');
  assert.ok(site.score >= 0 && site.score <= 100);
});

test('没有体检行时不写 sidecar，保持旧契约', () => {
  const cfg = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788' });
  const site = cfg.sites[0];
  assert.equal('score' in site, false);
  assert.equal('ms' in site, false);
});

test('TVBox / 单源配置沿用同一份 sidecar，api 仍是 /api 路径', () => {
  const cfg = buildDsConfig({
    registry,
    baseUrl: 'http://127.0.0.1:7788',
    token: 'tok',
    healthRows: { film: { ok: true, ms: 88, playable: true } }
  });
  const site = cfg.sites[0];
  assert.equal(site.ms, 88);
  assert.equal(typeof site.score, 'number');
  assert.match(site.api, /\/api\/tok\//);
});
