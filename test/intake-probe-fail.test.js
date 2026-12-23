/**
 * V2 首改：确认入库后的 AI 生成源，如果探活是 dead，必须自动停用并记录原因。
 *
 * 只停用不删除：保留源记录、来源和原因，用户能在源池里看到并手动恢复。
 * 非生成源保持原行为，避免把普通导入的临时故障直接关掉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commit } from '../src/core/intake/commit.js';
import { SourceRegistry } from '../src/core/registry.js';

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-probe-fail-'));
  await fs.writeFile(path.join(dir, 'sources.runtime.json'), JSON.stringify({ sources: [] }, null, 2));
  const registry = new SourceRegistry({ configDir: dir, persist: true });
  await registry.load();
  return { dir, registry, file: path.join(dir, 'sources.runtime.json') };
}

const card = (id, generated) => ({
  id,
  generated,
  entry: {
    id,
    name: id,
    engine: 'legado',
    raw: { bookSourceUrl: '' },
    url: '',
    ...(generated ? { by: 'ai', fromUrl: 'https://example.com/api', generatedAt: '2026-12-23T00:00:00.000Z' } : {})
  }
});

test('生成源探活 dead：自动停用，写 by=ai / reason=probe / at，并落盘', async () => {
  const { dir, registry, file } = await setup();
  const gateway = {
    home: async () => { throw new Error('upstream down'); },
    search: async () => ({ items: [] }),
    drop: async () => {}
  };

  const result = await commit([card('gen-dead', true)], { registry, gateway, probe: true });
  assert.equal(result.count, 1);
  assert.equal(result.probe.dead, 1);
  assert.equal(result.probe.disabled, 1);
  assert.equal(result.probe.dropped, 0);
  assert.equal(result.sources[0].disabled.reason, 'probe');
  assert.equal(result.sources[0].disabled.by, 'ai');
  assert.ok(result.sources[0].disabled.at > 0);

  const state = registry.enabledState('gen-dead');
  assert.deepEqual(
    { enabled: state.enabled, reason: state.reason, by: state.by },
    { enabled: false, reason: 'probe', by: 'ai' }
  );

  await registry.save();
  const saved = JSON.parse(await fs.readFile(file, 'utf8')).sources.find((x) => x.id === 'gen-dead');
  assert.equal(saved.enabled, false);
  assert.equal(saved.reason, 'probe');
  assert.equal(saved.by, 'ai');
  assert.ok(saved.at > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('非生成源探活 dead：不自动停用，保持原有导入行为', async () => {
  const { dir, registry } = await setup();
  const gateway = {
    home: async () => { throw new Error('upstream down'); },
    search: async () => ({ items: [] }),
    drop: async () => {}
  };

  const result = await commit([card('plain-dead', false)], { registry, gateway, probe: true });
  assert.equal(result.probe.dead, 1);
  assert.equal(result.probe.disabled, 0);
  assert.equal(result.sources[0].disabled, undefined);
  assert.equal(registry.get('plain-dead').enabled, true);
  assert.equal(registry.enabledState('plain-dead').reason, '');
  await fs.rm(dir, { recursive: true, force: true });
});

test('生成源 weak：保留启用，不因“首屏空”直接关掉', async () => {
  const { dir, registry } = await setup();
  const gateway = {
    home: async () => ({ items: [], classes: [] }),
    search: async () => ({ items: [] }),
    drop: async () => {}
  };

  const result = await commit([card('gen-weak', true)], { registry, gateway, probe: true });
  assert.equal(result.probe.weak, 1);
  assert.equal(result.probe.disabled, 0);
  assert.equal(registry.get('gen-weak').enabled, true);
  await fs.rm(dir, { recursive: true, force: true });
});
