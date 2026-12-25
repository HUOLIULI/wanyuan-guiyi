/**
 * V0.5：T4 健康排序必须是 additive 的——条数、字段、默认顺序都不变，
 * 只有显式 ?order=health 才按既有体检快照重排；出口路径不得触发实时探活。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildT4ForRequest, exportOptions } from '../src/server/export.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'src/server/admin/app');

function loadShared() {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(fsSync.readFileSync(path.join(APP, '00-shared.js'), 'utf8'), sandbox);
  return sandbox;
}

// 注册顺序故意把 degraded 放最前：默认顺序必须原样保留，健康排序才改变它。
const entries = [
  { id: 'd-degraded', name: '降级但分高', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
  { id: 'a-good-fast', name: '好源快', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
  { id: 'b-good-slow', name: '好源慢', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
  { id: 'c-searchable', name: '仅检索', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
  { id: 'e-failed', name: '失败源', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
  { id: 'f-untested', name: '未测源', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} }
];

const healthRows = {
  'd-degraded': { ok: true, degraded: true, body: 1, search: 3, chapters: 1, ms: 10 },
  'a-good-fast': { ok: true, body: 1, search: 3, chapters: 1, ms: 500 },
  'b-good-slow': { ok: true, body: 1, search: 3, chapters: 1, ms: 1500 },
  'c-searchable': { ok: true, items: 1, search: 2, ms: 100 },
  'e-failed': { ok: false, ms: 999 }
};

async function makeCtx() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-t4-health-order-'));
  await fs.writeFile(path.join(dir, 'health.json'), JSON.stringify({ at: Date.now(), sources: healthRows }));
  return {
    dir,
    ctx: {
      config: { token: 'tok', quality: { requirePlayForVideo: false, allowNeedsParse: true } },
      configDir: dir,
      gateway: {},
      jx: null,
      registry: {
        list(opts = {}) {
          return entries.filter((e) => {
            if (opts.enabled !== undefined && (e.enabled !== false) !== opts.enabled) return false;
            if (opts.channel && opts.channel !== 'all' && e.channel !== opts.channel) return false;
            if (opts.group && e.group !== opts.group) return false;
            return true;
          });
        }
      }
    }
  };
}

test('默认顺序与 order=registry 完全一致，order=health 只改顺序不改条数/字段', async () => {
  const { ctx, dir } = await makeCtx();
  const base = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted') });
  const registry = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted&order=registry') });
  const health = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted&order=health') });

  assert.equal(base.count, 4);
  assert.equal(health.count, base.count);
  assert.deepEqual(base.data.sites.map((s) => s.wanyuanId), ['d-degraded', 'a-good-fast', 'b-good-slow', 'c-searchable']);
  assert.deepEqual(registry.data.sites.map((s) => s.wanyuanId), base.data.sites.map((s) => s.wanyuanId));
  // 同层按 healthScore 降序、同分按最近延迟升序；degraded 一律置后。
  assert.deepEqual(health.data.sites.map((s) => s.wanyuanId), ['a-good-fast', 'b-good-slow', 'c-searchable', 'd-degraded']);
  // 只增不改：同一源对象除顺序外完全一致（key/api/字段都不变）。
  const byId = (sites) => Object.fromEntries(sites.map((s) => [s.wanyuanId, s]));
  assert.deepEqual(byId(health.data.sites), byId(base.data.sites));
  await fs.rm(dir, { recursive: true, force: true });
});

test('全量默认输出每条都能通过共享 testVerdict，且不因排序多出 failed/untested', async () => {
  const { ctx, dir } = await makeCtx();
  const out = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted&order=health') });
  const { __wyTestVerdict: verdict } = loadShared();
  for (const site of out.data.sites) {
    const row = healthRows[site.wanyuanId];
    assert.ok(row, `${site.wanyuanId} 没有体检行`);
    assert.equal(verdict({ health: row }).ok, true, `${site.wanyuanId} 不该出现在默认出口`);
  }
  assert.ok(!out.data.sites.some((s) => s.wanyuanId === 'e-failed'));
  assert.ok(!out.data.sites.some((s) => s.wanyuanId === 'f-untested'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('未知 order 直接 400，不做静默降级', async () => {
  const { ctx, dir } = await makeCtx();
  await assert.rejects(
    () => exportOptions(ctx, new URLSearchParams('order=bogus'), {}),
    (err) => err?.status === 400 && /未知排序口径/.test(err.message)
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test('T4 构建失败时返回同作用域的 last-good，并标记 stale', async () => {
  const { ctx, dir } = await makeCtx();
  const first = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted') });
  assert.equal(first.cacheHit, false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  // 换 revision 让完整缓存键失效，同时让源池读取直接失败。
  ctx.registry.revision = 99;
  ctx.registry.list = () => {
    throw new Error('runtime registry unavailable');
  };
  const stale = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=trusted') });
  assert.equal(stale.stale, true);
  assert.equal(stale.cacheHit, false);
  assert.equal(stale.count, first.count);
  assert.deepEqual(stale.data.sites.map((s) => s.wanyuanId), first.data.sites.map((s) => s.wanyuanId));
  const raw = await fs.readFile(path.join(dir, 't4-last-good.json'), 'utf8');
  assert.ok(raw.includes('entries'));
  assert.equal(raw.includes('runtime registry unavailable'), false);
  await fs.rm(dir, { recursive: true, force: true });
});
