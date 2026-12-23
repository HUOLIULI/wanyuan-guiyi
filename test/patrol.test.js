import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Patrol } from '../src/patrol/index.js';
import { registerPatrol } from '../src/server/patrol.js';
import { Router } from '../src/server/http.js';

function tempPatrol(ids = ['a', 'b']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wy-patrol-'));
  const map = new Map(ids.map((id) => [id, { id, name: `源 ${id}`, engine: 'legado', enabled: false, disabledBy: 'patrol' }]));
  const registry = {
    get: (id) => map.get(id) || null,
    list: () => [...map.values()],
    setEnabled: (id, enabled) => {
      const e = map.get(id);
      if (!e) return null;
      e.enabled = enabled;
      return e;
    },
    save: async () => {}
  };
  const patrol = new Patrol({
    configDir: path.join(root, 'config'),
    rootCtx: { registry, gateway: { invalidate: () => {} } }
  });
  patrol.writeDisabledByPatrol(ids);
  patrol.state.streak = { a: 3, b: 2 };
  return { patrol, registry, root, map };
}

test('巡检名单只有 Patrol 一个写入方：mark/clear 去重并同步 streak', async () => {
  const { patrol } = tempPatrol();
  patrol.markDisabledByPatrol('a');
  patrol.markDisabledByPatrol('a');
  assert.deepEqual(patrol.listDisabledByPatrol(), ['a', 'b']);

  await patrol.clearDisabledByPatrol('a');
  assert.deepEqual(patrol.listDisabledByPatrol(), ['b']);
  assert.equal(patrol.state.streak.a, undefined);
  assert.equal(patrol.state.streak.b, 2);
});

test('revive 后巡检名单立即下降，不存在“开了源但还挂已停用”', async () => {
  const { patrol, registry } = tempPatrol();
  const out = await patrol.revive('a');
  assert.equal(out.id, 'a');
  assert.equal(registry.get('a').enabled, true);
  assert.deepEqual(patrol.listDisabledByPatrol(), ['b']);

  await patrol.reviveAll();
  assert.equal(registry.get('b').enabled, true);
  assert.deepEqual(patrol.listDisabledByPatrol(), []);
});

test('按体检恢复路由恢复成功后清巡检名单，而不是只 setEnabled', () => {
  const src = fs.readFileSync(path.join(path.resolve(new URL('..', import.meta.url).pathname), 'src/server/revive.js'), 'utf8');
  assert.match(src, /clearDisabledByPatrolMany\?\.\(revived\.map/);
  // 池子手动启用、单源 PATCH、删除、清理、体检删源也要走同一个清除入口
  const pool = fs.readFileSync(path.join(path.resolve(new URL('..', import.meta.url).pathname), 'src/server/pool.js'), 'utf8');
  assert.match(pool, /clearDisabledByPatrolMany/);
  const sources = fs.readFileSync(path.join(path.resolve(new URL('..', import.meta.url).pathname), 'src/server/routes/sources.js'), 'utf8');
  assert.match(sources, /clearDisabledByPatrol\?\./);
});

test('试跑巡检：dryRun 只跑不改源，结束后恢复自动停用/删除配置', async () => {
  const seen = [];
  const p = {
    state: { running: false },
    conf: { autoDisable: true, autoRemove: true },
    status: () => ({ running: false }),
    logger: { warn: () => {} },
    runOnce: async () => {
      seen.push({ autoDisable: p.conf.autoDisable, autoRemove: p.conf.autoRemove });
      return { total: 1, ok: 1, dead: 0 };
    }
  };
  const router = new Router();
  registerPatrol(router, { patrol: p });
  const matched = router.match('POST', '/api/v1/patrol/once');
  assert.ok(matched);
  const body = {
    headers: {},
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ dryRun: true })); }
  };
  const out = await matched.route.handler(body, new URL('http://127.0.0.1/api/v1/patrol/once'), matched.params);
  assert.equal(out.total, 1);
  assert.deepEqual(seen, [{ autoDisable: false, autoRemove: false }], '跑的时候两个自动动作都必须关掉');
  assert.deepEqual(p.conf, { autoDisable: true, autoRemove: true }, '跑完要恢复用户配置');

  const src = fs.readFileSync(path.join(path.resolve(new URL('..', import.meta.url).pathname), 'src/server/admin/app/45-patrol.js'), 'utf8');
  assert.match(src, /试跑巡检（不改源）/);
  assert.match(src, /dryRun: true/);
});
