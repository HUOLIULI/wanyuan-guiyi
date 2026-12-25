import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runBackup } from '../src/automation/jobs.js';
import { listBackups, restoreBackup } from '../src/server/backup.js';

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-restore-'));
  const configDir = path.join(root, 'config');
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, 'sources.runtime.json'), JSON.stringify({ version: 1, sources: [{ id: 'a', name: 'A' }] }));
  await fs.writeFile(path.join(configDir, 'modules.json'), JSON.stringify({ modules: [] }));
  const ctx = {
    configDir,
    registry: { list: () => [], reload: async () => { ctx.reloaded = true; } },
    gateway: { invalidate: () => {} },
    audit: { record: async () => {} },
    reloaded: false
  };
  return { root, configDir, ctx };
}

test('配置快照可列出、恢复前自动再备份、恢复后源表重载', async () => {
  const { root, configDir, ctx } = await setup();
  try {
    const made = await runBackup(ctx, { keep: 7 });
    assert.equal(made.files, 2);
    const listed = await listBackups(configDir);
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].files.length, 2);
    const stamp = listed.items[0].stamp;

    // 模拟改坏配置后恢复
    await fs.writeFile(path.join(configDir, 'sources.runtime.json'), JSON.stringify({ version: 1, sources: [] }));
    await fs.writeFile(path.join(configDir, 'modules.json'), JSON.stringify({ modules: [{ id: 'broken' }] }));
    const out = await restoreBackup(ctx, stamp);
    assert.equal(out.ok, true);
    assert.equal(out.reloaded, true);
    assert.equal(ctx.reloaded, true);
    assert.equal(out.restartRequired, true, '模块表恢复必须提示重启');
    const sources = JSON.parse(await fs.readFile(path.join(configDir, 'sources.runtime.json'), 'utf8'));
    assert.equal(sources.sources[0].id, 'a');
    const safetyDir = path.join(configDir, out.safety.path);
    assert.ok((await fs.stat(safetyDir)).isDirectory(), '恢复前必须留安全快照');
    assert.notEqual(out.safety.path, `backups/${stamp}`, '同一秒的安全快照不能覆盖待恢复快照');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('恢复接口拒绝路径穿越与不存在的快照', async () => {
  const { root, configDir, ctx } = await setup();
  try {
    await assert.rejects(() => restoreBackup(ctx, '../config'), /不合法|越界/);
    await assert.rejects(() => restoreBackup(ctx, '2026-01-01T00-00-00'), /不存在/);
    assert.equal((await listBackups(configDir)).total, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('dryRun 只校验不写盘', async () => {
  const { root, configDir, ctx } = await setup();
  try {
    await runBackup(ctx, { keep: 7 });
    const stamp = (await listBackups(configDir)).items[0].stamp;
    await fs.writeFile(path.join(configDir, 'sources.runtime.json'), JSON.stringify({ version: 1, sources: [] }));
    const out = await restoreBackup(ctx, stamp, { dryRun: true });
    assert.equal(out.dryRun, true);
    const still = JSON.parse(await fs.readFile(path.join(configDir, 'sources.runtime.json'), 'utf8'));
    assert.deepEqual(still.sources, []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('快照覆盖 health/repo/iptv/subscriptions/profiles/automation，并热重载可热加载的管理器', async () => {
  const { root, configDir, ctx } = await setup();
  try {
    const extras = {
      'health.json': { version: 1, sources: { a: { ok: true, ms: 12 } } },
      'repo.json': { version: 1, items: [{ id: 'r1' }] },
      'iptv.json': { version: 1, sources: [{ id: 'i1' }] },
      'subscriptions.json': { version: 1, items: [{ id: 's1' }] },
      'profiles.json': { version: 1, profiles: [{ id: 'p1' }] },
      'automation.json': { version: 1, enabled: true }
    };
    for (const [name, body] of Object.entries(extras)) {
      await fs.writeFile(path.join(configDir, name), JSON.stringify(body));
    }
    ctx.repo = { load: async () => { ctx.repoLoaded = true; } };
    ctx.iptv = { load: async () => { ctx.iptvLoaded = true; } };
    ctx.subs = { load: async () => { ctx.subsLoaded = true; } };
    ctx.profiles = { load: async () => { ctx.profilesLoaded = true; } };

    const made = await runBackup(ctx, { keep: 7 });
    assert.ok(made.files >= 8);
    const stamp = (await listBackups(configDir)).items[0].stamp;
    for (const name of Object.keys(extras)) {
      await fs.writeFile(path.join(configDir, name), JSON.stringify({ broken: true }));
    }
    const out = await restoreBackup(ctx, stamp);
    assert.equal(out.ok, true);
    assert.equal(out.reloaded, true);
    assert.equal(out.restartRequired, true, 'automation.json 恢复必须提示重启');
    assert.deepEqual(out.hotReloaded.sort(), ['health', 'iptv', 'profiles', 'repo', 'subscriptions']);
    assert.equal(ctx.repoLoaded, true);
    assert.equal(ctx.iptvLoaded, true);
    assert.equal(ctx.subsLoaded, true);
    assert.equal(ctx.profilesLoaded, true);
    const restored = JSON.parse(await fs.readFile(path.join(configDir, 'profiles.json'), 'utf8'));
    assert.equal(restored.profiles[0].id, 'p1');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
