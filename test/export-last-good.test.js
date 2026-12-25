/**
 * TVBox / Legado 出口的 last-good：构建失败不能把壳子从有配置打成 502。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildOutletForRequest, buildT4ForRequest } from '../src/server/export.js';

const film = { id: 'film', name: '电影源', engine: 'catvod', mediaType: 'video', board: 'tvbox', group: 'film', channel: 'pure', enabled: true, raw: {} };
const book = { id: 'book', name: '小说源', engine: 'legado', mediaType: 'novel', board: 'legado', group: 'book', channel: 'pure', enabled: true, raw: { bookSourceName: '小说源', bookSourceUrl: 'https://example.com' } };

async function makeCtx(entries) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-outlet-'));
  return {
    dir,
    ctx: {
      configDir: dir,
      config: {},
      registry: { revision: 1, list: () => entries },
      channels: { isOpen: () => false },
      modules: null,
      jx: { t4Parses: () => [] },
      gateway: { health: () => ({ sources: [] }) }
    }
  };
}

test('TVBox 出口失败时回退持久 last-good', async () => {
  const { dir, ctx } = await makeCtx([film]);
  const first = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(first.cacheHit, false);
  assert.equal(first.data.sites.length, 1);
  ctx.registry.revision = 2;
  ctx.registry.list = () => { throw new Error('registry unavailable'); };
  const stale = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(stale.stale, true);
  assert.equal(stale.cacheHit, false);
  assert.deepEqual(stale.data.sites.map((x) => x.wanyuanId), ['film']);
  const raw = await fs.readFile(path.join(dir, 'export-last-good.json'), 'utf8');
  assert.ok(raw.includes('entries'));
  assert.equal(raw.includes('registry unavailable'), false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('Legado 出口失败时同样回退 last-good', async () => {
  const { dir, ctx } = await makeCtx([book]);
  const first = await buildOutletForRequest(ctx, 'legado', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(first.data.length, 1);
  ctx.registry.revision = 2;
  ctx.registry.list = () => { throw new Error('registry unavailable'); };
  const stale = await buildOutletForRequest(ctx, 'legado', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(stale.stale, true);
  assert.equal(stale.data[0].bookSourceName, '小说源');
  await fs.rm(dir, { recursive: true, force: true });
});

test('不支持未知出口格式', async () => {
  const { dir, ctx } = await makeCtx([film]);
  await assert.rejects(
    () => buildOutletForRequest(ctx, 'm3u', {}),
    (err) => err?.status === 400 && /未知出口格式/.test(err.message)
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test('配置档出口不把含令牌的快照写进 config', async () => {
  const { dir, ctx } = await makeCtx([film]);
  const profile = { id: 'pf_x', scope: { sources: ['film'], live: false } };
  const opts = {
    baseUrl: 'http://127.0.0.1:7788',
    query: new URLSearchParams('quality=all&play=0'),
    token: 'wy_pf_secret_value',
    profile
  };
  const tv = await buildOutletForRequest(ctx, 'tvbox', opts);
  assert.equal(tv.data.sites.length, 1);
  await assert.rejects(fs.readFile(path.join(dir, 'export-last-good.json'), 'utf8'), /ENOENT/);
  const t4 = await buildT4ForRequest(ctx, opts);
  assert.equal(t4.data.sites.length, 1);
  await assert.rejects(fs.readFile(path.join(dir, 't4-last-good.json'), 'utf8'), /ENOENT/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('构建成功但 0 条不覆盖非空 last-good，真失败仍回退旧配置', async () => {
  const { dir, ctx } = await makeCtx([film]);
  const first = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(first.data.sites.length, 1);
  const before = JSON.parse(await fs.readFile(path.join(dir, 'export-last-good.json'), 'utf8'));
  const scopeKey = Object.keys(before.entries)[0];
  // 源池瞬时读空（不抛错）：count=0，但这不是一份可用配置
  ctx.registry.revision = 2;
  ctx.registry.list = () => [];
  const empty = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(empty.data.sites.length, 0);
  const after = JSON.parse(await fs.readFile(path.join(dir, 'export-last-good.json'), 'utf8'));
  // 落盘结构是 {at, data: <出口产物>}，count/sites 在产物层
  assert.equal(after.entries[scopeKey].data.count, before.entries[scopeKey].data.count);
  assert.equal(after.entries[scopeKey].data.count, 1);
  assert.deepEqual(after.entries[scopeKey].data.data.sites.map((x) => x.wanyuanId), ['film']);
  // 真失败时回退拿到的仍是非空配置
  ctx.registry.revision = 3;
  ctx.registry.list = () => { throw new Error('registry unavailable'); };
  const stale = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.data.sites.map((x) => x.wanyuanId), ['film']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('快照本来就是空时接受 0 条写入（用户清空源池不会被旧快照绑住）', async () => {
  const { dir, ctx } = await makeCtx([]);
  const first = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('quality=all&play=0') });
  assert.equal(first.data.sites.length, 0);
  const raw = JSON.parse(await fs.readFile(path.join(dir, 'export-last-good.json'), 'utf8'));
  assert.equal(Object.keys(raw.entries).length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
