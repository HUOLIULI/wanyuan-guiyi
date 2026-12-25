/**
 * 出口每类 Top-N：?top=N 只截每类前 N 条，默认不截断。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildOutletForRequest, buildT4ForRequest } from '../src/server/export.js';

const filmA = { id: 'film-a', name: '影视 A', engine: 'catvod', mediaType: 'video', board: 'tvbox', group: 'film', channel: 'pure', enabled: true, raw: {} };
const filmB = { id: 'film-b', name: '影视 B', engine: 'catvod', mediaType: 'video', board: 'tvbox', group: 'film', channel: 'pure', enabled: true, raw: {} };
const bookA = { id: 'book-a', name: '小说 A', engine: 'legado', mediaType: 'novel', board: 'legado', group: 'book', channel: 'pure', enabled: true, raw: { bookSourceName: '小说 A', bookSourceUrl: 'https://example.com/a' } };
const bookB = { id: 'book-b', name: '小说 B', engine: 'legado', mediaType: 'novel', board: 'legado', group: 'book', channel: 'pure', enabled: true, raw: { bookSourceName: '小说 B', bookSourceUrl: 'https://example.com/b' } };

async function makeCtx(entries) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-top-'));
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

test('top=N 按 mediaType 各取前 N 条，T4/TVBox/Legado 一致', async () => {
  const { dir, ctx } = await makeCtx([filmA, filmB, bookA, bookB]);
  const query = new URLSearchParams('quality=all&play=0&top=1');
  const t4 = await buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query });
  assert.equal(t4.data.sites.length, 2);
  assert.deepEqual(t4.data.sites.map((s) => s.mediaType).sort(), ['novel', 'video']);

  const tv = await buildOutletForRequest(ctx, 'tvbox', { baseUrl: 'http://127.0.0.1:7788', query });
  assert.equal(tv.data.sites.length, 2);
  assert.deepEqual(tv.data.sites.map((s) => s.wanyuanId).sort(), ['book-a', 'film-a']);

  const legado = await buildOutletForRequest(ctx, 'legado', { baseUrl: 'http://127.0.0.1:7788', query });
  assert.equal(legado.data.length, 1);
  assert.equal(legado.data[0].bookSourceName, '小说 A');
  await fs.rm(dir, { recursive: true, force: true });
});

test('top 非法值返回 400，不静默截断', async () => {
  const { dir, ctx } = await makeCtx([filmA]);
  await assert.rejects(
    () => buildT4ForRequest(ctx, { baseUrl: 'http://127.0.0.1:7788', query: new URLSearchParams('top=501') }),
    (err) => err?.status === 400 && /top/.test(err.message)
  );
  await fs.rm(dir, { recursive: true, force: true });
});
