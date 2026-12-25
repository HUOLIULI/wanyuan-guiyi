import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Automation } from '../src/automation/scheduler.js';
import { looksDead, runReclassify } from '../src/automation/jobs.js';
import { registerAutomation } from '../src/server/automation.js';
import { Router } from '../src/server/http.js';

/** 内存注册表：自动化只用到 list / patch / save。 */
function fakeRegistry(entries = []) {
  return {
    persist: false,
    list: () => entries,
    get: (id) => entries.find((x) => x.id === id) || null,
    patch: (id, fields) => {
      const e = entries.find((x) => x.id === id);
      if (e) Object.assign(e, fields);
      return e || null;
    },
    setEnabled: (id, enabled, meta = {}) => {
      const e = entries.find((x) => x.id === id);
      if (!e) return null;
      e.enabled = !!enabled;
      if (enabled && meta.clearQuarantine) delete e.quarantined;
      return e;
    },
    save: async () => {}
  };
}

async function makeAuto({ now }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-auto-'));
  const auto = new Automation({ ctx: { registry: fakeRegistry() }, configDir: dir, now });
  await auto.load();
  return { auto, dir };
}

test('死源判定：只有「搜索 0 且正文 0」才算，WebView 源和站点抽风不算', () => {
  assert.equal(looksDead({ ok: false, search: 0, body: 0 }), true);
  assert.equal(looksDead({ ok: false, search: 3, body: 0 }), false);
  assert.equal(looksDead({ ok: false, search: 0, body: 120 }), false);
  assert.equal(looksDead({ ok: true, search: 0, body: 0 }), false);
  assert.equal(looksDead({ ok: false, search: 0, body: 0, needsWebview: true }), false);
});

test('间隔校验：0 或负数、超过 720 小时都拒绝', async () => {
  const { auto } = await makeAuto({ now: () => 1_000_000 });
  await assert.rejects(() => auto.updateJob('backup', { everyHours: 0 }), /间隔/);
  await assert.rejects(() => auto.updateJob('backup', { everyHours: 721 }), /间隔/);
  const job = await auto.updateJob('backup', { everyHours: 12 });
  assert.equal(job.everyHours, 12);
});

test('调度：同一时刻只跑一次，过了一个间隔才再次到期', async () => {
  let now = 100 * 3600_000; // 远在「上次运行 0」之后：首次 tick 就该到期
  const { auto } = await makeAuto({ now: () => now });
  // 只留一个作业在跑，其余关掉，避免备份真的碰磁盘
  for (const id of ['backup', 'quarantine', 'sync', 'epgrefresh', 'iptvrefresh']) await auto.updateJob(id, { enabled: false });
  await auto.updateJob('reclassify', { enabled: true, everyHours: 24 });

  const first = await auto.tick();
  assert.deepEqual(first, ['reclassify']);
  assert.deepEqual(await auto.tick(), [], '同一时刻不该重复跑');

  now += 24 * 3600_000 + 1;
  assert.deepEqual(await auto.tick(), ['reclassify']);
});

test('总开关关掉后，到期也不跑', async () => {
  const now = 5_000_000;
  const { auto } = await makeAuto({ now: () => now });
  await auto.setEnabled(false);
  assert.deepEqual(await auto.tick(), []);
});

test('分类归位作业：字典外分组退回 userGroup 并计数', async () => {
  const entries = [
    { id: 'a', group: '玄幻', mediaType: 'novel' },
    { id: 'b', group: 'comic', mediaType: 'novel' }
  ];
  const r = await runReclassify({ registry: fakeRegistry(entries) });
  assert.equal(r.changed, 1);
  assert.equal(entries[0].group, 'book');
  assert.equal(entries[0].userGroup, '玄幻');
  assert.equal(entries[1].group, 'comic');
});


test('一键恢复：源被放回，连续失败计数同时清零（否则下一轮又被停）', async () => {
  const dead = { id: 'src-a', name: 'A', enabled: false, quarantined: { at: Date.now(), auto: true } };
  const alive = { id: 'src-b', name: 'B', enabled: true };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-restore-'));
  const auto = new Automation({ ctx: { registry: fakeRegistry([dead, alive]) }, configDir: dir });
  await auto.load();
  auto.state.quarantineFails = { 'src-a': 3, 'src-b': 1 };

  const result = await auto.restoreQuarantined();

  assert.equal(result.restored, 1);
  assert.equal(dead.enabled, true);
  assert.equal(dead.quarantined, undefined, '恢复后不该留着停用标记');
  assert.deepEqual(auto.state.quarantineFails, { 'src-b': 1 }, '只清被恢复的那条');
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'automation.json'), 'utf8'));
  assert.deepEqual(saved.quarantineFails, { 'src-b': 1 }, '计数要落盘，重启后不复活');
});

test('自动化接口：隔离清单带名称/原因/时间，恢复不是盲盒', async () => {
  const rows = [
    { id: 'dead-1', name: '死源一', enabled: false, quarantined: { at: 1700000000000, reason: '连续 2 次体检搜索与正文均为空' } },
    { id: 'live-1', name: '活源', enabled: true },
    { id: 'stale', name: '手动启用但标记残留', enabled: true, quarantined: { at: 1700000001000, reason: '旧标记' } }
  ];
  const router = new Router();
  registerAutomation(router, {
    automation: { summary: () => ({ enabled: true }), list: () => [], restoreQuarantined: async () => ({ restored: 0 }) },
    registry: { list: () => rows }
  });
  const matched = router.match('GET', '/api/v1/automation');
  assert.ok(matched);
  const out = await matched.route.handler({ headers: {} }, new URL('http://127.0.0.1/api/v1/automation'), matched.params);
  assert.equal(out.quarantined.length, 2, '带标记的都要列出，包含已手动启用的残留标记');
  assert.deepEqual(out.quarantined.map((x) => x.id), ['dead-1', 'stale']);
  assert.equal(out.quarantined[0].name, '死源一');
  assert.match(out.quarantined[0].reason, /搜索与正文/);
  assert.equal(out.quarantined[0].enabled, false);
});

test('自动化隔离清单 UI：有展示位、renderAuto 真调用、恢复按钮不再盲盒', async () => {
  const root = path.resolve(new URL('..', import.meta.url).pathname);
  const page = await fs.readFile(path.join(root, 'src/server/admin/page.html'), 'utf8');
  const src = await fs.readFile(path.join(root, 'src/server/admin/app/96-auto.js'), 'utf8');
  assert.match(page, /id="autoQuarantine"/);
  assert.match(src, /renderQuarantine\(data\)/);
  assert.match(src, /重新启用被自动停用的源（' \+ list\.length/);
  assert.match(src, /quarantineRows\(modState\.auto/);
});
