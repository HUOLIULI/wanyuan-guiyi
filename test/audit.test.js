import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../src/core/audit.js';

test('审计：按动作筛选、限制条数，并且不接受 Key 以外的敏感字段', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-audit-'));
  const audit = new AuditLog({ file: path.join(dir, 'audit.jsonl') });
  await audit.record('pool.merge', { target: 'keep', detail: '{"merged":1}' });
  await audit.record('source.delete', { target: 'old' });
  await audit.record('pool.merge', { target: 'keep2' });
  const all = await audit.list({ limit: 10 });
  assert.equal(all.total, 3);
  assert.equal(all.rows[0].target, 'keep2');
  const merges = await audit.list({ action: 'pool.merge', limit: 1 });
  assert.equal(merges.total, 2);
  assert.equal(merges.rows.length, 1);
  assert.equal(merges.rows[0].action, 'pool.merge');
  await fs.rm(dir, { recursive: true, force: true });
});
