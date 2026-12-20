import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepairQueue } from '../src/ai/queue.js';

test('修源队列落盘：入队、状态推进、重启后还在', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-queue-'));
  const file = path.join(dir, 'ai-queue.json');
  const q = new RepairQueue({ file });
  await q.load();
  assert.equal(await q.add([{ id: 's1', name: '源一', engine: 'legado' }]), 1);
  assert.equal(await q.add([{ id: 's1', name: '源一', engine: 'legado' }]), 0);
  await q.patch('s1', { status: 'verified', note: '深探通过' });
  const again = new RepairQueue({ file });
  await again.load();
  assert.equal(again.stats().verified, 1);
  assert.equal(again.list().rows[0].note, '深探通过');
  assert.equal(again.take({ status: ['queued'], limit: 5 }).length, 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('修源队列按优先级取任务，并尊重退避时间', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-queue-priority-'));
  const file = path.join(dir, 'ai-queue.json');
  const q = new RepairQueue({ file });
  await q.load();
  await q.add([{ id: 'low', name: '低', engine: 'legado' }], { priority: 'low' });
  await q.add([{ id: 'high', name: '高', engine: 'legado' }], { priority: 'high' });
  const first = q.take({ status: ['queued'], limit: 1 });
  assert.equal(first[0].id, 'high');
  await q.patch('high', { status: 'failed', nextAt: new Date(Date.now() + 60_000).toISOString() });
  const second = q.take({ status: ['failed', 'queued'], limit: 5 });
  assert.deepEqual(second.map((x) => x.id), ['low']);
  assert.equal(q.stats().retrying, 1);
  assert.equal(q.stats().due, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
