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
