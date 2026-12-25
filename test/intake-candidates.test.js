/**
 * 制源预览候选落库：
 *   预览计划持久化 → 候选表去重/累加/晋级 → 批量入库回写 → watching 双来源计数。
 *
 * 路由级用例直接挂真实 Router + 真实 SourceRegistry/RepoManager，
 * 走 HTTP 编解码和 /api/v1/sources/preview|batch 两条路由，不 mock 指纹逻辑。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PreviewPlanStore } from '../src/core/intake/plan-store.js';
import { RepoManager } from '../src/repo/manager.js';
import { SourceRegistry } from '../src/core/registry.js';
import { identityOf } from '../src/repo/identity.js';
import { prepareEntry } from '../src/repo/probe.js';
import { Router } from '../src/server/http.js';
import { registerSourceRoutes } from '../src/server/routes/sources.js';
import { registerRepo } from '../src/server/repo.js';

const NOW = '2026-12-24T10:00:00.000Z';

function legadoEntry(overrides = {}) {
  return {
    id: 'legado-test-site',
    name: '制源测试站',
    engine: 'legado',
    mediaType: 'novel',
    group: '小说',
    raw: {
      bookSourceName: '制源测试站',
      bookSourceUrl: 'https://intake.example.com',
      bookSourceType: 0
    },
    ...overrides
  };
}

function fpOf(entry) {
  return identityOf(prepareEntry(entry)).fp;
}

async function tempDir(prefix = 'wy-intake-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeJson(file, data) {
  await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf8');
}

function makeManager(dir, { promoteAfter = 3, registry = { list: () => [] } } = {}) {
  return new RepoManager({
    configDir: dir,
    registry,
    config: { repo: { promoteAfter } },
    logger: { warn() {}, info() {} }
  });
}

// ---------------- 预览计划持久化 ----------------

test('预览计划：落盘后用新 store 重启仍可取回同一份 items', async () => {
  const dir = await tempDir('wy-plan-persist-');
  const file = path.join(dir, 'intake-plans.json');
  try {
    const first = new PreviewPlanStore({ file, ttlMs: 60_000 });
    const saved = first.put({ items: [{ id: 'a', entry: { name: 'A' } }], summary: { total: 1 } });
    await first.flush();

    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(raw.version, 1);
    assert.equal(raw.plans.length, 1);
    assert.equal(raw.plans[0].id, saved.id);

    const second = new PreviewPlanStore({ file, ttlMs: 60_000 });
    await second.ready;
    const got = second.get(saved.id);
    assert.ok(got, '重启后应能按 planId 取回');
    assert.equal(got.items[0].id, 'a');
    assert.deepEqual(got.items[0].entry, { name: 'A' });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('预览计划：加载时按 expiresAt 清理过期项，未过期的保留', async () => {
  const dir = await tempDir('wy-plan-expire-');
  const file = path.join(dir, 'intake-plans.json');
  const expiredId = 'expired-plan';
  const liveId = 'live-plan';
  await writeJson(file, {
    version: 1,
    plans: [
      { id: expiredId, items: [], createdAt: 1, expiresAt: 1000 },
      { id: liveId, items: [{ id: 'x' }], createdAt: 2, expiresAt: 9999999999999 }
    ]
  });
  try {
    let now = 5000;
    const store = new PreviewPlanStore({ file, now: () => now });
    await store.ready;
    assert.equal(store.get(expiredId), null);
    assert.ok(store.get(liveId));
    assert.equal(store.size, 1);

    // 注入时钟继续走，运行期过期同样取不到（既有 TTL 语义）。
    now = 10_000_000_000_000;
    assert.equal(store.get(liveId), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('预览计划：不传 file 时仍是纯内存，put 同步返回值语义不变', () => {
  const store = new PreviewPlanStore();
  const saved = store.put({ items: [] });
  assert.equal(typeof saved.id, 'string');
  assert.equal(typeof saved.expiresAt, 'number');
  assert.equal(store.size, 1);
});

// ---------------- 制源候选落库 ----------------

test('制源候选：首次落库含 origin/planId/firstSeenAt/streak/promotion，重复预览累加不新增行', async () => {
  const dir = await tempDir('wy-intake-cand-');
  const manager = makeManager(dir);
  await manager.load();
  const entry = legadoEntry();
  const fp = fpOf(entry);
  try {
    const r1 = await manager.recordIntakePreview({
      planId: 'plan-1', items: [{ entry }], at: NOW
    });
    assert.equal(r1.added, 1);
    assert.equal(r1.updated, 0);
    assert.equal(Object.keys(manager.state.candidates).length, 1);

    const rec1 = manager.state.candidates[fp];
    assert.equal(rec1.origin, 'intake');
    assert.deepEqual(rec1.origins, ['intake']);
    assert.equal(rec1.planId, 'plan-1');
    assert.deepEqual(rec1.intakePlanIds, ['plan-1']);
    assert.equal(rec1.fp, fp);
    assert.equal(rec1.name, '制源测试站');
    assert.equal(rec1.engine, 'legado');
    assert.equal(rec1.status, 'pending');
    assert.equal(rec1.firstSeenAt, NOW);
    assert.equal(rec1.firstSeen, NOW);
    assert.equal(rec1.streak, 1);
    assert.equal(rec1.promotion, 'watching');
    assert.equal(rec1.imported, false);
    assert.equal(rec1.sourceId, '');

    // 同一指纹、新 planId 再预览：累加 streak、仍只有一行，计划历史追加。
    const r2 = await manager.recordIntakePreview({
      planId: 'plan-2', items: [{ entry }], at: '2026-12-24T10:05:00.000Z'
    });
    assert.equal(r2.added, 0);
    assert.equal(r2.updated, 1);
    assert.equal(Object.keys(manager.state.candidates).length, 1);
    const rec2 = manager.state.candidates[fp];
    assert.equal(rec2.streak, 2);
    assert.equal(rec2.promotion, 'watching');
    assert.equal(rec2.planId, 'plan-2');
    assert.deepEqual(rec2.intakePlanIds, ['plan-1', 'plan-2']);
    assert.equal(rec2.firstSeenAt, NOW);
    assert.equal(rec2.lastSeen, '2026-12-24T10:05:00.000Z');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('制源候选：达到 promoteAfter 后晋级 promoted（阈值复用配置）', async () => {
  const dir = await tempDir('wy-intake-threshold-');
  const manager = makeManager(dir, { promoteAfter: 2 });
  await manager.load();
  try {
    const entry = legadoEntry();
    await manager.recordIntakePreview({ planId: 'p1', items: [{ entry }] });
    assert.equal(manager.state.candidates[fpOf(entry)].promotion, 'watching');
    await manager.recordIntakePreview({ planId: 'p2', items: [{ entry }] });
    const rec = manager.state.candidates[fpOf(entry)];
    assert.equal(rec.streak, 2);
    assert.equal(rec.promotion, 'promoted');
    // 晋级但尚未人工入库：imported 仍为 false（与上游暂存模式一致，入库走 batch 回写）。
    assert.equal(rec.imported, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('制源候选撞上游记录：来源/探活/原始规则/firstSeen 不被覆盖，观察中 streak 仍累加', async () => {
  const dir = await tempDir('wy-intake-merge-');
  // 上游同步与制源预览对同一站算出的指纹一致：名称/接入点/引擎都取自同一份规则。
  const baseEntry = legadoEntry();
  const fp = fpOf(baseEntry);
  const firstSeen = '2026-11-01T00:00:00.000Z';
  const upstream = {
    fp,
    endpointFp: 'ep-up',
    endpoint: 'https://intake.example.com',
    origin: 'repo',
    origins: ['repo'],
    upstreamId: 'u1',
    upstreamName: '测试上游',
    name: baseEntry.name,
    engine: 'legado',
    mediaType: 'novel',
    group: '仓库',
    status: 'alive',
    probe: { status: 'alive', ms: 42, count: 3 },
    streak: 1,
    promotion: 'watching',
    imported: false,
    sourceId: '',
    firstSeen,
    firstSeenAt: firstSeen,
    entry: { name: baseEntry.name, engine: 'legado', raw: { ...baseEntry.raw } }
  };
  await writeJson(path.join(dir, 'repo.json'), { version: 1, upstreams: [], candidates: { [fp]: upstream } });
  const manager = makeManager(dir, { promoteAfter: 3 });
  await manager.load();
  try {
    const r = await manager.recordIntakePreview({
      planId: 'plan-x',
      items: [{ entry: legadoEntry() }],
      at: NOW
    });
    assert.equal(r.added, 0);
    assert.equal(r.updated, 1);
    const rec = manager.state.candidates[fp];

    // 上游归属与探活证据原样保留。
    assert.equal(rec.upstreamId, 'u1');
    assert.equal(rec.upstreamName, '测试上游');
    assert.equal(rec.status, 'alive');
    assert.deepEqual(rec.probe, { status: 'alive', ms: 42, count: 3 });
    assert.equal(rec.firstSeen, firstSeen);
    assert.equal(rec.firstSeenAt, firstSeen);
    assert.deepEqual(rec.entry.raw, baseEntry.raw);
    assert.equal(rec.name, baseEntry.name);

    // 计数器/计划关联按合并规则演进，两路来源都留痕。
    assert.equal(rec.streak, 2);
    assert.equal(rec.promotion, 'watching');
    assert.equal(rec.intakeStreak, 1);
    assert.equal(rec.planId, 'plan-x');
    assert.deepEqual(rec.intakePlanIds, ['plan-x']);
    assert.deepEqual(rec.origins, ['repo', 'intake']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('制源候选撞硬失败上游：不把一次预览当成探活翻案，保留 rejected/dead 结论', async () => {
  const dir = await tempDir('wy-intake-dead-');
  const fp = fpOf(legadoEntry());
  const deadProbe = { status: 'dead', error: '连接超时' };
  await writeJson(path.join(dir, 'repo.json'), {
    version: 1,
    upstreams: [],
    candidates: {
      [fp]: {
        fp, endpointFp: 'ep', endpoint: 'https://intake.example.com',
        origin: 'repo', upstreamId: 'u1', upstreamName: '测试上游',
        name: '死站', engine: 'legado', status: 'dead', probe: deadProbe,
        streak: 0, promotion: 'rejected', imported: false, sourceId: '',
        firstSeen: NOW, entry: { raw: { bookSourceUrl: 'https://intake.example.com' } }
      }
    }
  });
  const manager = makeManager(dir);
  await manager.load();
  try {
    await manager.recordIntakePreview({ planId: 'p', items: [{ entry: legadoEntry() }] });
    const rec = manager.state.candidates[fp];
    assert.equal(rec.status, 'dead');
    assert.deepEqual(rec.probe, deadProbe);
    assert.equal(rec.promotion, 'rejected');
    assert.equal(rec.streak, 0);
    assert.equal(rec.intakeStreak, 1);
    assert.equal(rec.planId, 'p');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------- 入库回写 ----------------

test('入库回写：按指纹标记 imported/sourceId/promoted；重复回写幂等', async () => {
  const dir = await tempDir('wy-intake-import-');
  const manager = makeManager(dir, { promoteAfter: 2 });
  await manager.load();
  const fp = fpOf(legadoEntry());
  await manager.recordIntakePreview({ planId: 'plan-imp', items: [{ entry: legadoEntry() }] });
  try {
    const before = manager.state.candidates[fp];
    assert.equal(before.imported, false);

    const r = await manager.markIntakeImported('plan-imp', [{ fp, sourceId: 'src-final-1' }]);
    assert.equal(r.updated, 1);
    const after = manager.state.candidates[fp];
    assert.equal(after.imported, true);
    assert.equal(after.sourceId, 'src-final-1');
    assert.equal(after.promotion, 'promoted');
    assert.equal(after.streak, 2);
    assert.equal(after.importedPlanId, 'plan-imp');
    assert.ok(after.importedAt);

    // 已带 sourceId 的行不被第二次（可能是错误来源）覆盖。
    const r2 = await manager.markIntakeImported('plan-imp', [{ fp, sourceId: 'src-other' }]);
    assert.equal(r2.updated, 0);
    assert.equal(manager.state.candidates[fp].sourceId, 'src-final-1');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('入库回写：指纹缺失时可用卡片 id 兜底匹配（entry.id）', async () => {
  const dir = await tempDir('wy-intake-cardid-');
  const manager = makeManager(dir);
  await manager.load();
  try {
    manager.state.candidates['fp-card'] = {
      fp: 'fp-card',
      origin: 'intake',
      planId: 'p',
      imported: false,
      sourceId: '',
      promotion: 'watching',
      streak: 1,
      entry: { id: 'card-id-9' }
    };
    const r = await manager.markIntakeImported('p', [{ sourceId: 'src-x', cardId: 'card-id-9' }]);
    assert.equal(r.updated, 1);
    assert.equal(manager.state.candidates['fp-card'].sourceId, 'src-x');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------- watching 双来源 ----------------

test('watching 统计与同步报告同时覆盖制源和上游两路', async () => {
  const dir = await tempDir('wy-intake-watch-');
  const registry = { list: () => [] };
  const manager = makeManager(dir, { promoteAfter: 5, registry });
  await manager.load();
  try {
    await manager.recordIntakePreview({
      planId: 'p-intake', items: [{ entry: legadoEntry() }]
    });
    const upstreamFp = 'fp-upstream-watch';
    manager.state.candidates[upstreamFp] = {
      fp: upstreamFp,
      origin: 'repo',
      upstreamId: 'u1',
      name: '上游观察中',
      status: 'alive',
      streak: 1,
      promotion: 'watching',
      imported: false,
      sourceId: ''
    };

    const stats = manager.stats();
    assert.equal(stats.watching, 2);
    assert.deepEqual(stats.watchingByOrigin, { total: 2, intake: 1, repo: 1 });

    // 同步报告保留本轮新增口径，并额外给出当前全量的双来源拆分。
    const report = await manager.sync({ dryRun: true });
    assert.equal(report.watchingTotal, 2);
    assert.deepEqual(report.watchingByOrigin, { total: 2, intake: 1, repo: 1 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------- 路由级贯通：preview → batch ----------------

test('HTTP 贯通：预览落候选，按 planId 批量入库后回写 sourceId，并删除计划', async () => {
  const dir = await tempDir('wy-intake-http-');
  const registry = new SourceRegistry({ configDir: dir, persist: false });
  await registry.load();
  const repo = makeManager(dir, { promoteAfter: 2, registry });
  await repo.load();
  const gateway = { invalidate() {}, drop() {} };
  const ctx = {
    configDir: dir,
    config: { repo: { promoteAfter: 2 } },
    registry,
    gateway,
    repo,
    logger: { warn() {}, info() {} }
  };

  const router = new Router();
  registerSourceRoutes(router, ctx);
  registerRepo(router, ctx);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const matched = router.match(req.method, url.pathname);
    if (!matched) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    try {
      const data = await matched.route.handler(req, url, matched.params);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(err.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const post = async (pathname, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    if (!res.ok) throw new Error(`POST ${pathname} -> ${res.status}: ${JSON.stringify(json)}`);
    return json;
  };

  try {
    const payload = [{
      bookSourceName: '路由贯通站',
      bookSourceUrl: 'https://route.example.com',
      bookSourceType: 0
    }];
    const preview = await post('/api/v1/sources/preview', { payload });
    assert.ok(preview.planId);
    assert.equal(preview.items.length, 1);
    assert.equal(preview.candidates.added, 1);

    const fp = fpOf(legadoEntry({
      name: '路由贯通站',
      raw: { bookSourceName: '路由贯通站', bookSourceUrl: 'https://route.example.com' }
    }));
    const candidate = repo.state.candidates[fp];
    assert.ok(candidate, '预览后候选表应出现该指纹');
    assert.equal(candidate.origin, 'intake');
    assert.equal(candidate.planId, preview.planId);
    assert.equal(candidate.imported, false);

    const batch = await post('/api/v1/sources/batch', {
      planId: preview.planId,
      selectedIds: [preview.items[0].id]
    });
    assert.equal(batch.count, 1);
    const sourceId = batch.sources[0].id;
    assert.ok(sourceId);

    const after = repo.state.candidates[fp];
    assert.equal(after.imported, true);
    assert.equal(after.sourceId, sourceId);
    assert.equal(after.promotion, 'promoted');

    // 入库成功后计划被删除并落盘：重启也不应再能取回。
    const planFile = path.join(dir, 'intake-plans.json');
    const persisted = JSON.parse(await fs.readFile(planFile, 'utf8'));
    assert.equal(persisted.plans.length, 0);
    const restarted = new PreviewPlanStore({ file: planFile });
    await restarted.ready;
    assert.equal(restarted.get(preview.planId), null);

    // 管理台候选接口能读到制源来源字段（徽标/来源列依赖）。
    const list = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/api/v1/repo/candidates?limit=50`, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve(JSON.parse(text)));
      });
      req.on('error', reject);
    });
    const row = list.find((c) => c.fp === fp);
    assert.ok(row);
    assert.equal(row.origin, 'intake');
    assert.equal(row.planId, preview.planId);
    assert.equal(row.sourceId, sourceId);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
