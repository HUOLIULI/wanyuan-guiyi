/**
 * V37 修复历史与停用解释测试：
 *  - 历史按时间倒序、按源/结果筛选、分页、回滚标记；
 *  - why 字段完整、证据/时间线/建议可用；
 *  - 七种停用 reason 都有人话解释和差异化建议；
 *  - 未知源走 HTTP 路由返回 404。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  buildRepairHistory,
  buildSourceWhy,
  STOP_REASONS
} from '../src/server/repair-history.js';
import { registerRepairRoutes } from '../src/server/routes/repair.js';

const T0 = '2026-01-02T09:00:00.000Z';
const T01 = '2026-01-02T09:00:01.000Z';
const T1 = '2026-01-02T10:00:00.000Z';

function fakeRegistry(entries = []) {
  const map = new Map(entries.map((e) => [e.id, e]));
  return {
    map,
    list: () => [...map.values()].filter((e) => !e.aliasOf),
    getRaw: (id) => map.get(id) || null,
    get(id) {
      let e = map.get(id);
      let depth = 0;
      while (e?.aliasOf && depth++ < 8) e = map.get(e.aliasOf);
      return e || null;
    }
  };
}

function fakeQueue(items) {
  return {
    state: { items },
    list: () => ({ rows: Object.values(items) })
  };
}

async function makeConfigDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-repair-hist-'));
  await fs.mkdir(path.join(dir, 'repairs'), { recursive: true });
  return dir;
}

test('修复历史倒序、筛选、分页，并合并快照/写回/队列明细', async () => {
  const dir = await makeConfigDir();
  try {
    await fs.writeFile(path.join(dir, 'repairs', 's1.json'), JSON.stringify({
      id: 's1',
      at: T0,
      raw: { name: '旧规则' }
    }));

    const registry = fakeRegistry([
      {
        id: 's1', name: '源一', engine: 'legado3', enabled: false, reason: 'patrol', at: T01,
        repaired: {
          at: T01, by: 'toc', fields: { tocUrl: 'x' }, backup: { name: '旧规则' },
          snapshot: 'repairs/s1.json'
        }
      },
      {
        id: 's2', name: '猫源二号', engine: 'catvod', enabled: true, at: T1,
        repaired: null
      }
    ]);
    const queue = fakeQueue({
      s2: {
        id: 's2', name: '猫源二号', engine: 'catvod', repairKind: 'host',
        updatedAt: T1, status: 'verified', attempts: 2,
        runs: [{
          at: T1, durationMs: 1320, result: 'verified', repairKind: 'host',
          title: '刷新站点表成功',
          actions: [{ name: 'refresh-sites', label: '强制刷新站点表', ms: 1300, ok: true }],
          before: { status: 'dead', sites: 0 },
          after: { status: 'alive', sites: 42 }
        }]
      }
    });

    const all = await buildRepairHistory({ registry, queue, configDir: dir });
    assert.equal(all.total, 2);
    assert.deepEqual(all.items.map((x) => x.sourceId), ['s2', 's1'], '时间倒序');

    const cat = all.items[0];
    for (const key of ['sourceName', 'engine', 'beforeStatus', 'afterStatus', 'actionLabel', 'durationMs', 'result', 'actions', 'rollbackable']) {
      assert.ok(key in cat, '缺少字段 ' + key);
    }
    assert.equal(cat.durationMs, 1320);
    assert.equal(cat.beforeStatus, 'dead');
    assert.equal(cat.afterStatus, 'alive');
    assert.equal(cat.beforeState, 'dead');
    assert.equal(cat.afterState, 'alive');
    assert.ok(cat.actions.some((a) => a.name === 'refresh-sites'));
    assert.equal(cat.rollbackable, false, '猫源宿主执行不改规则，且无规则快照时不应给回滚');

    const rule = all.items[1];
    assert.equal(rule.result, 'applied');
    assert.equal(rule.rollbackable, true);
    assert.equal(rule.rollbackPath, '/api/v1/sources/s1/rollback');
    assert.equal(rule.snapshotFile, 's1.json');
    assert.deepEqual(rule.fields, { tocUrl: 'x' });

    const bySource = await buildRepairHistory({ registry, queue, configDir: dir, q: '源一' });
    assert.equal(bySource.total, 1);
    assert.equal(bySource.items[0].sourceId, 's1');

    const success = await buildRepairHistory({ registry, queue, configDir: dir, result: 'success' });
    assert.equal(success.total, 2, 'verified 与 applied 都属于成功分组');

    const failed = await buildRepairHistory({ registry, queue, configDir: dir, result: 'failed' });
    assert.equal(failed.total, 0);

    const page = await buildRepairHistory({ registry, queue, configDir: dir, limit: 1, offset: 0 });
    assert.equal(page.items.length, 1);
    assert.equal(page.total, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('why 聚合状态、证据、时间线、建议与深链；隔离计数和合并关系可用', () => {
  const at = Date.parse('2026-01-02T11:00:00.000Z');
  const atIso = new Date(at).toISOString();
  const entry = {
    id: 'q1', name: '隔离源', engine: 'catvod', enabled: false,
    reason: 'quarantine', by: 'automation', at,
    quarantined: { at: atIso, auto: true, source: 'health', reason: '连续两次搜索/正文为空' }
  };
  const registry = fakeRegistry([entry]);
  const why = buildSourceWhy({
    entry,
    registry,
    healthRow: { at, status: 'dead', ok: false, error: 'ECONNREFUSED', fail: ['network'] },
    quarantineFails: { q1: 2 },
    queueItem: { status: 'failed', attempts: 2, cause: 'network', note: '网络不可达', lastError: 'ECONNREFUSED', updatedAt: at },
    auditRows: [{ at, action: 'source.disable', actor: 'automation', detail: 'x' }]
  });

  assert.equal(why.enabled, false);
  assert.equal(why.reason, 'quarantine');
  assert.equal(why.reasonLabel, STOP_REASONS.quarantine.label);
  assert.ok(why.reasonDesc.length > 10);
  assert.equal(why.byLabel, '自动巡检/隔离');
  assert.equal(why.evidence.failCount, 2);
  assert.equal(why.evidence.quarantine.reason, '连续两次搜索/正文为空');
  assert.match(why.evidence.lastError, /ECONNREFUSED/);
  assert.equal(why.evidence.queue.attempts, 2);
  assert.ok(why.timeline.some((e) => e.type === 'quarantine'));
  assert.ok(why.timeline.some((e) => e.type === 'disable'));
  assert.ok(why.suggestions.some((s) => s.key === 'enable'));
  assert.ok(why.suggestions.some((s) => s.key === 'retest'));
  assert.match(why.deepLink, /^#sources\/why\/q1$/);
  assert.ok(why.limitations.length >= 1);
});

test('七种 reason 都有人话解释、时间线和差异化下一步建议', () => {
  const cases = [
    { reason: 'manual', expect: ['enable', 'retest'] },
    { reason: 'patrol', expect: ['retest', 'enable'] },
    { reason: 'quarantine', expect: ['retest', 'enable'] },
    { reason: 'probe', expect: ['retest', 'enable'] },
    { reason: 'prune', expect: ['retest', 'enable'] },
    { reason: 'merged', expect: ['view-target', 'unmerge'] },
    { reason: 'legacy', expect: ['retest', 'enable'] }
  ];

  for (const c of cases) {
    const target = { id: 'keep', name: '主源', engine: 'legado3', enabled: true, at: Date.parse('2026-01-02T08:00:00.000Z') };
    const old = {
      id: 'old-' + c.reason, name: '旧源-' + c.reason, engine: 'legado3',
      enabled: false, reason: c.reason, by: 'patrol', at: Date.parse('2026-01-02T09:00:00.000Z'),
      aliasOf: c.reason === 'merged' ? 'keep' : undefined,
      aliasWasEnabled: c.reason === 'merged' ? true : undefined
    };
    const registry = fakeRegistry([old, target]);
    const why = buildSourceWhy({ entry: old, registry });

    assert.equal(why.reason, c.reason);
    assert.ok(why.reasonLabel && why.reasonDesc, c.reason + ' 缺少解释');
    assert.ok(why.timeline.length >= 1, c.reason + ' 缺少时间线');
    const keys = why.suggestions.map((s) => s.key);
    for (const expected of c.expect) assert.ok(keys.includes(expected), `${c.reason} 缺少建议 ${expected}，实际 ${keys.join(',')}`);
    for (const s of why.suggestions) {
      assert.ok(s.label && s.desc && s.method && s.path, c.reason + ' 建议字段不完整');
      assert.ok(s.body && typeof s.body === 'object', c.reason + ' 建议缺少 body');
    }

    if (c.reason === 'merged') {
      assert.equal(why.evidence.merge.targetId, 'keep');
      assert.equal(why.evidence.merge.targetName, '主源');
      assert.ok(!keys.includes('enable'), '合并别名不应直接给启用建议，避免再次产生重复');
    }
    if (c.reason === 'quarantine') {
      assert.ok(why.evidence.quarantine === null || why.evidence.quarantine.reason);
    }
  }
});

test('启用中的源给恢复/复测/修复建议，猫源只给宿主修复', () => {
  const registry = fakeRegistry([{
    id: 'on', name: '启用猫源', engine: 'catvod', enabled: true, at: Date.parse('2026-01-02T10:00:00.000Z')
  }]);
  const why = buildSourceWhy({ entry: registry.getRaw('on'), registry });
  assert.equal(why.reason, '');
  assert.equal(why.reasonLabel, '启用中');
  const keys = why.suggestions.map((s) => s.key);
  assert.ok(keys.includes('retest'));
  assert.ok(keys.includes('catvod-repair'));
  assert.ok(!keys.includes('ai-fix'), '猫源不允许走规则重建建议');
});

test('未知源 GET why 返回 404；GET repairs 路由可正常聚合', async () => {
  const dir = await makeConfigDir();
  try {
    const registry = fakeRegistry([]);
    const handlers = {};
    const router = {
      get: (p, h) => { handlers[p] = h; },
      post: (p, h) => { handlers[p] = h; }
    };
    registerRepairRoutes(router, { registry, configDir: dir, ai: { queue: null } });

    await assert.rejects(
      () => handlers['/api/v1/sources/:id/why'](
        { url: new URL('http://x/api/v1/sources/missing/why') }, {}, { id: 'missing' }
      ),
      (err) => (err.statusCode || err.status) === 404 && /不存在/.test(err.message)
    );

    const data = await handlers['/api/v1/repairs'](
      { url: new URL('http://x/api/v1/repairs?limit=10') }, {}
    );
    assert.equal(data.total, 0);
    assert.ok(Array.isArray(data.items));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
