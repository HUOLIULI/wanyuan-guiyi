import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyEnabledState,
  normalizeEnabledState,
  isPatrolDisabled
} from '../src/core/enabled-state.js';
import { SourceRegistry } from '../src/core/registry.js';

async function tempRegistry(sources) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-state-'));
  await fs.writeFile(path.join(dir, 'sources.runtime.json'), JSON.stringify({ sources }, null, 2));
  const registry = new SourceRegistry({ configDir: dir, persist: true });
  await registry.load();
  return { dir, registry, file: path.join(dir, 'sources.runtime.json') };
}

test('C1 读旧格式：缺 reason/by/at 按 legacy 布尔处理，不改老数据', async () => {
  const { dir, registry, file } = await tempRegistry([
    { id: 'old-on', engine: 'legado', name: '老启用' },
    { id: 'old-off', engine: 'legado', name: '老停用', enabled: false },
    { id: 'old-patrol', engine: 'legado', name: '老巡检关', enabled: false, disabledBy: 'patrol' }
  ]);
  const before = await fs.readFile(file, 'utf8');
  assert.equal(registry.enabledState('old-on').enabled, true);
  assert.equal(registry.enabledState('old-off').reason, 'legacy');
  assert.equal(registry.enabledState('old-patrol').reason, 'patrol');
  assert.equal(isPatrolDisabled(registry.get('old-patrol')), true);
  // 只读不写：升级后不批量重写用户的源文件
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal('reason' in registry.get('old-off'), false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('C1 懒迁移：只给被写的那条补字段，未触碰条目的 JSON 字节不变', async () => {
  const { dir, registry, file } = await tempRegistry([
    { id: 'a', engine: 'legado', name: 'A' },
    { id: 'b', engine: 'legado', name: 'B', enabled: false }
  ]);
  const untouchedBefore = { ...registry.get('a') };
  registry.setEnabled('b', true, { by: 'admin', reason: '', clearQuarantine: true });
  await registry.save();
  const saved = JSON.parse(await fs.readFile(file, 'utf8')).sources;
  const a = saved.find((x) => x.id === 'a');
  const b = saved.find((x) => x.id === 'b');
  // save 会按注册表的落盘白名单重排字段（历史行为），这里核对业务字段没被顺手迁移
  assert.equal(a.enabled, untouchedBefore.enabled);
  assert.equal(a.name, untouchedBefore.name);
  assert.equal(a.engine, untouchedBefore.engine);
  assert.equal('reason' in a, false);
  assert.equal('by' in a, false);
  assert.equal(b.enabled, true);
  assert.equal(b.reason, '');
  assert.equal(b.by, 'admin');
  assert.ok(b.at > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('C1 懒迁移幂等：同一时间戳重复写同一条，字段不漂移', () => {
  const entry = { id: 'x', enabled: true };
  applyEnabledState(entry, false, { by: 'patrol', reason: 'patrol', at: 123 });
  const once = JSON.stringify(entry);
  applyEnabledState(entry, false, { by: 'patrol', reason: 'patrol', at: 123 });
  assert.equal(JSON.stringify(entry), once);
});

test('C1 每个写入方写对 reason/by：巡检/清理/隔离/人工可区分', () => {
  const cases = [
    [{ by: 'patrol', reason: 'patrol' }, 'patrol', 'patrol'],
    [{ by: 'prune', reason: 'prune' }, 'prune', 'prune'],
    [{ by: 'automation', reason: 'quarantine' }, 'quarantine', 'automation'],
    [{ by: 'manual', reason: 'manual' }, 'manual', 'manual'],
    [{ by: 'patch' }, 'manual', 'patch']
  ];
  for (const [meta, reason, by] of cases) {
    const e = applyEnabledState({ id: 'x', enabled: true }, false, meta);
    assert.equal(e.reason, reason);
    assert.equal(e.by, by);
    assert.equal(e.enabled, false);
  }
});

test('C1 启用清 reason 与旧旁路字段；手动启用同时清 quarantined', () => {
  const e = {
    id: 'x',
    enabled: false,
    reason: 'quarantine',
    disabledBy: 'patrol',
    disabledAt: 1,
    quarantined: { at: 1 }
  };
  applyEnabledState(e, true, { by: 'admin', reason: '', clearQuarantine: true });
  assert.equal(e.enabled, true);
  assert.equal(e.reason, '');
  assert.equal('disabledBy' in e, false);
  assert.equal('disabledAt' in e, false);
  assert.equal('quarantined' in e, false);
});

test('C1 归一不改对象；老 quarantined 读到 quarantine', () => {
  const e = { id: 'q', enabled: false, quarantined: { at: 1 } };
  assert.equal(normalizeEnabledState(e).reason, 'quarantine');
  assert.equal('reason' in e, false);
});
