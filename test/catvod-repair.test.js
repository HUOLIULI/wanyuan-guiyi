/**
 * V37 猫源宿主级修源测试：
 *  - catvod 进入 AI 修源判定/队列；
 *  - 执行器只能做四类宿主动作，不生成/改写业务代码；
 *  - 网络类不允许假装修好，连续失败走隔离；
 *  - 每次执行留下结构化记录（归因/动作/耗时/结果）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  isCatvodEntry,
  classifyCatvodFailure,
  isolationDecision,
  buildCatvodRun,
  HOST_ACTIONS
} from '../src/ai/catvod-repair.js';
import { isRepairable, isRuleRepairable, repairKindOf, AiService } from '../src/ai/service.js';
import { executeCatvodHostRepair } from '../src/repair/catvod-host.js';
import { RepairQueue } from '../src/ai/queue.js';

function catEntry(over = {}) {
  return {
    id: 'cat1',
    name: '猫源一号',
    engine: 'catvod',
    enabled: true,
    raw: { hostId: 'host-a', key: 'sites' },
    ...over
  };
}

function silentLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

test('猫源进入 AI 修复判定，但通道标记为 host；规则引擎仍为 rule', () => {
  assert.equal(isCatvodEntry(catEntry()), true);
  assert.equal(isRepairable(catEntry()), true);
  assert.equal(repairKindOf(catEntry()), 'host');
  assert.equal(isRuleRepairable(catEntry()), false);

  const legado = { engine: 'legado3' };
  assert.equal(isRepairable(legado), true);
  assert.equal(isRuleRepairable(legado), true);
  assert.equal(repairKindOf(legado), 'rule');
  assert.equal(isRepairable({ engine: 'drpy3' }), false);
});

test('网络类（DNS/超时/502）归因 network，且不允许任何宿主动作', () => {
  for (const error of [
    'getaddrinfo ENOTFOUND api.example.com',
    'ETIMEDOUT: connect timed out',
    '上游返回 502 Bad Gateway'
  ]) {
    const c = classifyCatvodFailure({ entry: catEntry(), error, attempts: 1 });
    assert.equal(c.kind, 'network', error);
    assert.equal(c.network, true);
    assert.deepEqual(c.actions, []);
    assert.match(c.detail, /网络|超时|502|DNS/i);
  }

  const first = isolationDecision({ classification: classifyCatvodFailure({ error: 'ENOTFOUND x' }), attempts: 1 });
  assert.equal(first.isolate, false, '第一次瞬时失败不应立即隔离');

  const second = isolationDecision({ classification: { kind: 'network' }, attempts: 2 });
  assert.equal(second.isolate, true);
  assert.equal(second.reason, 'quarantine');
});

test('摘要不符区分传输损坏与人工信任闸；补丁只能通过重下重放', () => {
  const transport = classifyCatvodFailure({
    entry: catEntry(),
    error: 'CAT_MD5_MISMATCH 下载校验失败',
    code: 'CAT_MD5_MISMATCH'
  });
  assert.equal(transport.kind, 'transport-digest');
  assert.deepEqual(transport.actions, [HOST_ACTIONS.REDOWNLOAD]);

  const trust = classifyCatvodFailure({
    entry: catEntry(),
    error: '执行摘要与首次信任不一致',
    code: 'CAT_TRUST_MISMATCH',
    extra: { rawChanged: false },
    host: { patch: [{ find: 'a', replace: 'b' }] }
  });
  assert.equal(trust.kind, 'trust-digest');
  assert.deepEqual(trust.actions, [HOST_ACTIONS.REAPPLY_PATCHES]);
  assert.match(trust.detail, /补丁|放行/);
});

test('宿主启动失败只规划重启；站点为空先刷表，仍空才重下重启', () => {
  const start = classifyCatvodFailure({
    entry: catEntry(),
    error: '猫源启动失败：进程退出（code=1），启动超时'
  });
  assert.equal(start.kind, 'host-start-failed');
  assert.deepEqual(start.actions, [HOST_ACTIONS.RESTART]);

  const empty = classifyCatvodFailure({
    entry: catEntry(),
    probe: { status: 'dead', error: '站点表为空', sites: 0 }
  });
  assert.equal(empty.kind, 'empty-sites');
  assert.ok(empty.actions.includes(HOST_ACTIONS.REFRESH_SITES));
  assert.ok(empty.actions.includes(HOST_ACTIONS.REDOWNLOAD));
  assert.ok(empty.actions.includes(HOST_ACTIONS.RESTART));
});

test('执行器只调用白名单动作；网络故障零变更，信任错误不被吞成成功', async () => {
  const calls = [];
  const host = {
    host: { id: 'host-a', enabled: true, patch: [{ find: 'x', replace: 'y' }] },
    stop: async () => { calls.push('stop'); },
    status: () => ({ running: true, sites: 2, port: 9999, lastError: '' })
  };
  const catvod = {
    host: () => host,
    ensure: async (id) => { calls.push('ensure:' + id); },
    sites: async (id, opt) => { calls.push('sites:' + JSON.stringify(opt)); return [{}, {}, {}]; },
    store: {
      ensureBundle: async (h, opt) => {
        calls.push('download:' + JSON.stringify(opt));
        return { size: 123, md5: 'abc', patched: true, approved: true };
      }
    }
  };

  const network = await executeCatvodHostRepair({
    entry: catEntry(),
    classification: classifyCatvodFailure({ error: 'ENOTFOUND x' }),
    catvod,
    logger: silentLogger()
  });
  assert.equal(network.result, 'network');
  assert.deepEqual(network.actions, []);
  assert.deepEqual(calls, [], '网络故障不得触发下载/重启/刷表');

  calls.length = 0;
  const empty = await executeCatvodHostRepair({
    entry: catEntry(),
    classification: classifyCatvodFailure({ probe: { error: '站点表为空', sites: 0 } }),
    catvod,
    logger: silentLogger()
  });
  assert.equal(empty.result, 'actions-completed');
  assert.deepEqual(empty.actions.map((a) => a.name), [HOST_ACTIONS.REFRESH_SITES]);
  assert.equal(empty.actions[0].ok, true);
  assert.equal(empty.after.sites, 3);

  calls.length = 0;
  const trustErr = new Error('执行摘要与首次信任不一致');
  trustErr.code = 'CAT_TRUST_MISMATCH';
  catvod.store.ensureBundle = async () => { throw trustErr; };
  const blocked = await executeCatvodHostRepair({
    entry: catEntry(),
    classification: classifyCatvodFailure({
      error: trustErr.message, code: 'CAT_TRUST_MISMATCH', host: host.host
    }),
    catvod,
    logger: silentLogger()
  });
  assert.equal(blocked.result, 'approval');
  assert.equal(blocked.actions[0].ok, false);
  assert.equal(blocked.actions[0].errorCode, 'CAT_TRUST_MISMATCH');
  assert.match(blocked.error, /摘要|放行|信任/);
  assert.ok(!blocked.actions.some((a) => !Object.values(HOST_ACTIONS).includes(a.name)), '动作必须在白名单内');
});

test('结构化 run 包含归因、动作、耗时、前后状态和可行动错误', () => {
  const run = buildCatvodRun({
    entry: catEntry(),
    classification: {
      kind: 'empty-sites', cause: 'source', title: '站点表为空', detail: '请刷新',
      evidence: ['stage: sites']
    },
    actions: [{ name: HOST_ACTIONS.REFRESH_SITES, ms: 42, ok: true, detail: '{"sites":0}' }],
    startedAt: Date.now() - 80,
    before: { status: 'dead', error: 'empty', sites: 0 },
    after: { status: 'alive', sites: 3 },
    result: 'repaired'
  });
  for (const key of ['at', 'durationMs', 'cause', 'kind', 'title', 'detail', 'evidence', 'actions', 'before', 'after', 'result', 'sourceId', 'engine', 'hostId']) {
    assert.ok(key in run, '缺少字段 ' + key);
  }
  assert.equal(run.durationMs >= 70, true);
  assert.equal(run.actions[0].name, HOST_ACTIONS.REFRESH_SITES);
  assert.equal(run.before.sites, 0);
  assert.equal(run.after.sites, 3);
});

test('猫源体检失败进入持久队列，repairKind=host，网络首次不隔离、连续第二次隔离', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-catvod-'));
  try {
    const now = Date.now();
    const entries = new Map([
      ['cat1', catEntry()],
      ['leg1', { id: 'leg1', name: '规则源', engine: 'legado3', enabled: true }]
    ]);
    const registry = {
      get: (id) => entries.get(id) || null,
      getRaw: (id) => entries.get(id) || null,
      list: () => [...entries.values()],
      setEnabled: async (id, enabled, meta) => {
        const e = entries.get(id);
        e.enabled = enabled;
        e.reason = meta?.reason || '';
        e.by = meta?.by || '';
        e.at = new Date(now).toISOString();
      },
      patch: (id, patch) => Object.assign(entries.get(id), patch),
      save: async () => {}
    };
    const ai = new AiService({
      configDir: dir, registry, config: {}, logger: silentLogger(),
      hostRepair: async () => { throw new Error('网络类不应调用宿主动作执行器'); }
    });
    await ai.load?.();

    const planned = await ai.queueFromHealth({
      rows: {
        cat1: { ok: false, status: 'dead', error: 'ENOTFOUND host.example', fail: ['network'] },
        leg1: { ok: false, fail: ['toc'], chapters: 0 }
      }
    });
    assert.equal(planned.candidates, 2);
    const queued = ai.queue.state.items.cat1;
    assert.equal(queued.repairKind, 'host');
    assert.match(queued.cause || queued.evidence, /network|网络|ENOTFOUND/);

    // 第一次：退避复测，不隔离、不假装修好。
    const first = await ai.repairCatvodOne({
      id: 'cat1', attempts: 1,
      initialProbe: { status: 'dead', error: 'ENOTFOUND host.example', stage: 'init' }
    });
    assert.equal(first.result, 'network-retry');
    assert.equal(first.isolated, false);
    assert.equal(entries.get('cat1').enabled, true);
    const firstRun = ai.queue.state.items.cat1.runs.at(-1);
    assert.equal(firstRun.result, 'network-retry');
    assert.equal(firstRun.actions.length, 0);

    // 第二次：连续网络失败，写 quarantine 证据并停用。
    const second = await ai.repairCatvodOne({
      id: 'cat1', attempts: 2,
      initialProbe: { status: 'dead', error: 'ETIMEDOUT', stage: 'init' }
    });
    assert.equal(second.result, 'isolated-network');
    assert.equal(second.isolated, true);
    assert.equal(entries.get('cat1').enabled, false);
    assert.equal(entries.get('cat1').reason, 'quarantine');
    assert.ok(entries.get('cat1').quarantined?.reason);
    const secondRun = ai.queue.state.items.cat1.runs.at(-1);
    assert.equal(secondRun.result, 'isolated-network');
    assert.equal(secondRun.after.enabled, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('队列 recordRun 只追加且保留最近执行明细', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-catvod-runs-'));
  try {
    const q = new RepairQueue({ file: path.join(dir, 'ai-queue.json') });
    await q.load?.();
    await q.add([{ id: 'x', name: 'X', engine: 'catvod' }], { reason: 'test' });
    await q.recordRun('x', { at: '2026-01-01T00:00:00.000Z', result: 'failed', durationMs: 10 }, { status: 'failed' });
    await q.recordRun('x', { at: '2026-01-01T00:01:00.000Z', result: 'verified', durationMs: 20 }, { status: 'verified' });
    const item = q.state.items.x;
    assert.equal(item.runs.length, 2);
    assert.equal(item.runs[1].result, 'verified');
    assert.equal(item.status, 'verified');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('修源历史里的 after.enabled 是「源」状态，不是猫源宿主进程开关', async () => {
  // 1) 执行器只上报宿主进程开关，键名必须是 hostEnabled，不能占用 enabled。
  const host = {
    host: { id: 'host-a', enabled: true, patch: [] },
    stop: async () => {},
    status: () => ({ running: true, sites: 2, port: 9999, lastError: '' })
  };
  const catvod = {
    host: () => host,
    ensure: async () => {},
    sites: async () => [{}, {}, {}],
    store: { ensureBundle: async () => ({ size: 1, md5: 'm', patched: true, approved: true }) }
  };
  const exec = await executeCatvodHostRepair({
    entry: catEntry(),
    classification: classifyCatvodFailure({ probe: { error: '站点表为空', sites: 0 } }),
    catvod,
    logger: silentLogger()
  });
  assert.equal(exec.after.hostEnabled, true);
  assert.equal('enabled' in exec.after, false, '执行器不得用自己的宿主开关覆盖 after.enabled');

  // 2) 源本身已停用、宿主仍启用：历史记录必须保留 enabled=false。
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-catvod-enabled-'));
  try {
    const entry = catEntry({ enabled: false, reason: 'quarantine', by: 'test' });
    const registry = {
      get: () => entry,
      getRaw: () => entry,
      list: () => [entry],
      setEnabled: async () => {},
      patch: () => {},
      save: async () => {}
    };
    const ai = new AiService({
      configDir: dir,
      registry,
      config: {},
      logger: silentLogger(),
      hostRepair: async () => ({
        ok: true,
        result: 'actions-completed',
        actions: [],
        after: { running: true, sites: 2, port: 9999, hostEnabled: true }
      })
    });
    await ai.load?.();
    await ai.queue.add([entry], { reason: 'test' });
    const out = await ai.repairCatvodOne({
      id: entry.id,
      attempts: 1,
      initialProbe: { status: 'dead', error: '站点表为空', sites: 0, stage: 'sites' }
    });
    assert.ok(out);
    const run = ai.queue.state.items[entry.id].runs.at(-1);
    assert.equal(run.after.enabled, false, '源仍停用时历史不能显示启用');
    assert.equal(run.after.hostEnabled, true, '宿主开关单独可见');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
