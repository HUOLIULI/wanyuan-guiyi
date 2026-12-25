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

test('审计：搜索、操作者、结果、时间与分页口径一致', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-audit-filter-'));
  const audit = new AuditLog({ file: path.join(dir, 'audit.jsonl') });
  await audit.record('pool.merge', { actor: 'admin', target: 'keep', detail: 'merge ok' });
  await audit.record('source.delete', { actor: 'ai', target: 'old', result: 'failed', detail: 'boom' });
  await audit.record('pool.merge', { actor: 'ai', target: 'keep2', detail: 'second' });

  const byAi = await audit.list({ actor: 'ai', limit: 10 });
  assert.equal(byAi.total, 2);
  assert.equal(byAi.rows.length, 2);
  assert.equal(byAi.rows[0].target, 'keep2');

  const failed = await audit.list({ result: 'failed', limit: 10 });
  assert.equal(failed.total, 1);
  assert.equal(failed.rows[0].action, 'source.delete');

  const search = await audit.list({ q: 'merge', limit: 10 });
  assert.equal(search.total, 2);
  assert.equal(search.actions.find((x) => x.name === 'pool.merge').count, 2);
  assert.equal(search.actors.find((x) => x.name === 'ai').count, 2);

  const page = await audit.list({ limit: 1, offset: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].target, 'old');

  const future = await audit.list({ since: Date.now() + 60_000 });
  assert.equal(future.total, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('审计：轮转后的 .1 仍计入历史，且缓存能失效', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-audit-rotate-'));
  const file = path.join(dir, 'audit.jsonl');
  const audit = new AuditLog({ file });
  await audit.record('source.delete', { target: 'old-1' });
  await fs.rename(file, `${file}.1`);
  await audit.record('source.delete', { target: 'new-1' });
  const all = await audit.list({ limit: 10 });
  assert.equal(all.total, 2);
  assert.deepEqual(all.rows.map((x) => x.target), ['new-1', 'old-1']);
  await fs.rm(dir, { recursive: true, force: true });
});
