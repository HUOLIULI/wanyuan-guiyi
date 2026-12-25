/**
 * 跨配置档共享收藏/历史（V40 #18）：
 * 默认独立、首次开启合并去重幂等、冲突键与时间规则、关闭恢复独立、拆回备份、导出导入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { registerShelf } from '../src/server/routes/shelf.js';
import {
  mergeProfileSnapshots,
  profileShelfFile,
  shelfKeyOf,
  SHARED_SHELF_FILE,
  SHARE_STATE_FILE,
  BACKUP_DIR
} from '../src/core/shelf-share.js';

const IDS = ['pf_a', 'pf_b'];

function makeRouter() {
  const routes = new Map();
  return {
    routes,
    get: (p, h) => routes.set(`GET ${p}`, h),
    post: (p, h) => routes.set(`POST ${p}`, h)
  };
}

function jsonReq(body, headers = {}) {
  return Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
}

function getReq(headers = {}) {
  return { headers, wyAuth: { kind: 'main', token: 'test-token' } };
}

async function tmpCtx() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-shelf-share-'));
  const ctx = {
    configDir: dir,
    profiles: {
      list: () => IDS.map((id) => ({ id, name: id })),
      find: (id) => (IDS.includes(id) ? { id, name: id } : null)
    }
  };
  return { dir, ctx };
}

function url(pathname, query = '') {
  return new URL(`http://127.0.0.1:7788${pathname}${query ? `?${query}` : ''}`);
}

async function call(router, method, pathname, { body, query, pid, headers } = {}) {
  const key = `${method} ${pathname}`;
  const handler = router.routes.get(key);
  if (!handler) throw new Error(`未注册路由：${key}`);
  const h = { ...(headers || {}) };
  if (pid) h['x-wanyuan-profile'] = pid;
  const req = method === 'POST' ? jsonReq(body) : getReq(h);
  if (method === 'POST' && pid) req.headers = h;
  return handler(req, url(pathname, query), {});
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

test('纯函数：同键去重、收藏时间新者胜、历史进度按最近播放与百分比取舍', () => {
  const out = mergeProfileSnapshots([
    {
      profileId: 'pf_a',
      data: {
        items: [
          { source: 's', id: '1', title: '旧标题', at: 100 },
          { source: 's', id: '2', title: '仅A', at: 50 }
        ],
        progress: { 's|1': { pct: 0.2, at: 100 } }
      }
    },
    {
      profileId: 'pf_b',
      data: {
        items: [{ key: 's|1', title: '新标题', at: 200 }],
        progress: { 's|1': { pct: 0.9, at: 200 } }
      }
    }
  ]);

  assert.equal(out.items.length, 2);
  const winner = out.items.find((x) => shelfKeyOf(x) === 's|1');
  assert.equal(winner.title, '新标题');
  assert.equal(winner.at, 200);
  assert.equal(out.progress['s|1'].pct, 0.9);
  assert.equal(out.counts.duplicateKeys, 1);
  assert.equal(out.counts.conflictKeys, 1);
  assert.ok(out.conflicts.some((c) => c.key === 's|1' && c.reasons.includes('time')));
});

test('纯函数：内容完全一致只算重复，不算冲突；时间相同按固定档序保留', () => {
  const out = mergeProfileSnapshots([
    {
      profileId: 'pf_b',
      data: { items: [{ source: 's', id: '1', title: '同名', at: 100 }] }
    },
    {
      profileId: 'pf_a',
      data: { items: [{ source: 's', id: '1', title: '同名', at: 100 }] }
    }
  ]);
  assert.equal(out.items.length, 1);
  assert.equal(out.counts.duplicateKeys, 1);
  assert.equal(out.counts.conflictKeys, 0);
});

test('默认关闭：各配置档书架独立，未知 pid 明确报错', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);

  await call(router, 'POST', '/api/v1/shelf', {
    pid: 'pf_a',
    body: { item: { source: 's', id: 'a1', title: 'A 的剧', at: 100 } }
  });
  await call(router, 'POST', '/api/v1/shelf', {
    pid: 'pf_b',
    body: { item: { source: 's', id: 'b1', title: 'B 的剧', at: 100 } }
  });

  const a = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_a' });
  const b = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_b' });
  const d = await call(router, 'GET', '/api/v1/shelf');

  assert.equal(a.scope, 'profile');
  assert.equal(a.profileId, 'pf_a');
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].title, 'A 的剧');
  assert.equal(b.items[0].title, 'B 的剧');
  assert.equal(d.items.length, 0);
  assert.equal(d.scope, 'profile');
  assert.equal(d.profileId, 'default');

  const share = await call(router, 'GET', '/api/v1/shelf/share');
  assert.equal(share.enabled, false);
  assert.deepEqual(share.profiles.map((p) => p.id), ['default', 'pf_a', 'pf_b']);
  assert.equal(share.profiles.find((p) => p.id === 'pf_a').items, 1);

  await assert.rejects(
    () => call(router, 'GET', '/api/v1/shelf', { pid: 'pf_missing' }),
    (err) => err.status === 400 && /不存在/.test(err.message)
  );

  await fs.rm(dir, { recursive: true, force: true });
});

test('开启共享：合并去重与冲突统计，重复执行幂等且不改各档原文件', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);

  await call(router, 'POST', '/api/v1/shelf', {
    pid: 'pf_a',
    body: {
      item: { source: 's', id: '1', title: '旧标题', at: 100 },
      progress: { 's|1': { pct: 0.2, at: 100 } }
    }
  });
  await call(router, 'POST', '/api/v1/shelf', {
    pid: 'pf_b',
    body: {
      items: [
        { source: 's', id: '1', title: '新标题', at: 200 },
        { source: 's', id: '2', title: 'B 独有', at: 150 }
      ],
      progress: { 's|1': { pct: 0.9, at: 200 } }
    }
  });

  const first = await call(router, 'POST', '/api/v1/shelf/share', { body: { enabled: true } });
  assert.equal(first.enabled, true);
  assert.equal(first.idempotent, false);
  assert.equal(first.data.items.length, 2);
  assert.equal(first.counts.duplicateKeys, 1);
  assert.equal(first.counts.conflictKeys, 1);
  assert.equal(first.data.items.find((x) => x.id === '1').title, '新标题');
  const mergedAt = first.state.mergedAt;
  assert.ok(mergedAt);

  // 共享开启后，任意 pid 的 GET 都是同一份合并视图。
  const viaA = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_a' });
  assert.equal(viaA.scope, 'shared');
  assert.equal(viaA.items.length, 2);

  const second = await call(router, 'POST', '/api/v1/shelf/share', { body: { enabled: true } });
  assert.equal(second.idempotent, true);
  assert.equal(second.state.mergedAt, mergedAt);
  assert.deepEqual(second.data.items.map((x) => x.id), first.data.items.map((x) => x.id));

  // 各档原文件未被开启动作改写：A 仍是旧标题。
  const aFile = await readJson(profileShelfFile(dir, 'pf_a'));
  assert.equal(aFile.items[0].title, '旧标题');

  // 共享写入落到 shelf.shared.json，而不是某个档文件。
  const sharedFile = await readJson(path.join(dir, SHARED_SHELF_FILE));
  assert.equal(sharedFile.items.length, 2);
  const stateFile = await readJson(path.join(dir, SHARE_STATE_FILE));
  assert.equal(stateFile.enabled, true);
  assert.deepEqual(stateFile.mergedFrom, ['default', 'pf_a', 'pf_b']);

  await fs.rm(dir, { recursive: true, force: true });
});

test('关闭共享：默认只翻开关、各档恢复独立且共享数据保留；显式拆回带备份', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);

  await call(router, 'POST', '/api/v1/shelf', {
    pid: 'pf_a',
    body: { item: { source: 's', id: 'a1', title: 'A', at: 100 } }
  });
  await call(router, 'POST', '/api/v1/shelf', {
    pid: 'pf_b',
    body: { item: { source: 's', id: 'b1', title: 'B', at: 100 } }
  });
  await call(router, 'POST', '/api/v1/shelf/share', { body: { enabled: true } });
  await call(router, 'POST', '/api/v1/shelf', {
    body: { item: { source: 's', id: 'c1', title: '共享期新增', at: 300 } }
  });

  // 普通关闭：不拆回，A/B 文件保持开启前内容；共享文件仍在。
  const off = await call(router, 'POST', '/api/v1/shelf/share', { body: { enabled: false } });
  assert.equal(off.enabled, false);
  assert.equal(off.split, false);

  const aAfterOff = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_a' });
  const bAfterOff = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_b' });
  assert.equal(aAfterOff.scope, 'profile');
  assert.equal(aAfterOff.items.length, 1);
  assert.equal(aAfterOff.items[0].id, 'a1');
  assert.equal(bAfterOff.items.length, 1);
  assert.equal(bAfterOff.items[0].id, 'b1');

  // 关闭后导出默认档，不再是共享视图；但共享文件原样保留（可重新开启或显式拆回）。
  const defaultExport = await call(router, 'GET', '/api/v1/shelf/export');
  assert.equal(defaultExport.scope, 'profile');
  const retainedShared = await readJson(path.join(dir, SHARED_SHELF_FILE));
  assert.ok(retainedShared.items.some((x) => x.id === 'c1'));

  // 显式拆回：合并结果写入每个档，原文件进 shelves/_backup。
  const split = await call(router, 'POST', '/api/v1/shelf/share', {
    body: { action: 'split', split: true }
  });
  assert.equal(split.enabled, false);
  assert.equal(split.split, true);
  assert.ok(split.backups.some((b) => b.id === 'pf_a'));

  const aSplit = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_a' });
  const bSplit = await call(router, 'GET', '/api/v1/shelf', { pid: 'pf_b' });
  assert.equal(aSplit.items.length, 3);
  assert.equal(bSplit.items.length, 3);
  assert.ok(aSplit.items.some((x) => x.id === 'c1'));

  const backupFiles = await fs.readdir(path.join(dir, BACKUP_DIR));
  assert.ok(backupFiles.some((n) => n.startsWith('pf_a.') && n.endsWith('.json')));

  await fs.rm(dir, { recursive: true, force: true });
});

test('共享模式导出/导入兼容：导入写共享档，replace 模式生效', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);

  await call(router, 'POST', '/api/v1/shelf/share', { body: { enabled: true } });
  await call(router, 'POST', '/api/v1/shelf', {
    body: { items: [{ source: 's', id: '1', title: '旧', at: 100 }] }
  });

  const exported = await call(router, 'GET', '/api/v1/shelf/export');
  assert.equal(exported.format, 'wanyuan-shelf');
  assert.equal(exported.scope, 'shared');

  const imported = await call(router, 'POST', '/api/v1/shelf/import', {
    body: {
      ...exported,
      mode: 'merge',
      items: [
        ...exported.items,
        { source: 's', id: '2', title: '导入新增', at: 200 }
      ]
    }
  });
  assert.equal(imported.scope, 'shared');
  assert.equal(imported.items.length, 2);
  assert.equal(imported.imported.mode, 'merge');

  const replaced = await call(router, 'POST', '/api/v1/shelf/import', {
    body: {
      format: 'wanyuan-shelf',
      version: 1,
      mode: 'replace',
      items: [{ source: 's', id: '9', title: '替换后', at: 1 }],
      progress: {}
    }
  });
  assert.equal(replaced.items.length, 1);
  assert.equal(replaced.items[0].id, '9');

  // 关闭后导入仍落在指定独立档。
  await call(router, 'POST', '/api/v1/shelf/share', { body: { enabled: false } });
  const impA = await call(router, 'POST', '/api/v1/shelf/import', {
    pid: 'pf_a',
    body: {
      format: 'wanyuan-shelf',
      mode: 'replace',
      items: [{ source: 's', id: 'a9', title: 'A 导入' }],
      progress: {}
    }
  });
  assert.equal(impA.scope, 'profile');
  assert.equal(impA.profileId, 'pf_a');
  assert.equal(impA.items[0].id, 'a9');

  await fs.rm(dir, { recursive: true, force: true });
});

test('路径安全：非法 profile id 被拒，且默认档仍为 shelf.json', async () => {
  const { dir, ctx } = await tmpCtx();
  const router = makeRouter();
  registerShelf(router, ctx);

  await assert.rejects(
    () => call(router, 'GET', '/api/v1/shelf', { pid: '../etc/passwd' }),
    (err) => err.status === 400
  );

  const file = profileShelfFile(dir, 'default');
  assert.ok(file.endsWith(path.sep + 'shelf.json'));

  await fs.rm(dir, { recursive: true, force: true });
});
