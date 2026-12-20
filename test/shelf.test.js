import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { registerShelf } from '../src/server/routes/shelf.js';

function makeRouter() {
  const routes = new Map();
  return {
    routes,
    get: (p, h) => routes.set(`GET ${p}`, h),
    post: (p, h) => routes.set(`POST ${p}`, h)
  };
}

function req(body) {
  return Readable.from([Buffer.from(JSON.stringify(body))]);
}

async function tmpCtx() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-shelf-'));
  return { dir, ctx: { configDir: dir } };
}

test('书架：写入、统计、导出与合并恢复', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);
  const post = router.routes.get('POST /api/v1/shelf');
  const get = router.routes.get('GET /api/v1/shelf');
  const exp = router.routes.get('GET /api/v1/shelf/export');
  const imp = router.routes.get('POST /api/v1/shelf/import');

  const oldAt = Date.now() - 10_000;
  await post(req({ item: { source: 's1', id: 'b1', title: '旧书', at: oldAt }, progress: { 's1|b1': { pct: 0.2, at: oldAt } } }));
  const first = await get();
  assert.equal(first.items.length, 1);
  assert.equal(first.stats.books, 1);
  assert.equal(first.stats.reading, 1);
  assert.ok(first.items[0].key);

  const backup = await exp();
  assert.equal(backup.format, 'wanyuan-shelf');
  assert.equal(backup.items.length, 1);

  // 导入一份更旧的备份：合并模式不能覆盖本机更新的进度。
  const newer = Date.now();
  await post(req({ item: { source: 's1', id: 'b1', title: '新书', at: newer }, progress: { 's1|b1': { pct: 0.9, at: newer } } }));
  const imported = await imp(req({ ...backup, mode: 'merge' }));
  assert.equal(imported.items[0].title, '新书');
  assert.equal(imported.progress['s1|b1'].pct, 0.9);
  assert.equal(imported.imported.mode, 'merge');

  await fs.rm(dir, { recursive: true, force: true });
});

test('书架：替换恢复与坏格式拒绝', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);
  const post = router.routes.get('POST /api/v1/shelf');
  const imp = router.routes.get('POST /api/v1/shelf/import');
  await post(req({ items: [{ source: 's1', id: 'b1', title: 'A', at: Date.now() }], progress: { 's1|b1': { pct: 0.1 } } }));

  const replaced = await imp(req({
    format: 'wanyuan-shelf',
    mode: 'replace',
    items: [{ source: 's2', id: 'b2', title: 'B', at: Date.now() }],
    progress: { 's2|b2': { pct: 0.4, at: Date.now() } }
  }));
  assert.deepEqual(replaced.items.map((x) => x.title), ['B']);
  assert.equal(replaced.progress['s2|b2'].pct, 0.4);
  assert.equal(replaced.progress['s1|b1'], undefined);

  await assert.rejects(() => imp(req({ format: 'other', items: [] })), /不是万源书架备份/);
  await assert.rejects(() => imp(req({ format: 'wanyuan-shelf', version: 99, items: [] })), /版本 99 太新/);
  await fs.rm(dir, { recursive: true, force: true });
});
