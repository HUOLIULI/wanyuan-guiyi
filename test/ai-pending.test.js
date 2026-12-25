import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AiService } from '../src/ai/service.js';

function fakeRegistry(entries) {
  const map = new Map(entries.map((e) => [e.id, e]));
  return {
    entries: map,
    saved: 0,
    list: () => [...map.values()],
    get: (id) => map.get(id),
    save: async function () { this.saved += 1; }
  };
}

test('低置信度分类建议持久化，确认后按手改落库并可清空', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-pending-'));
  try {
    const entry = { id: 'a', name: '源A', group: 'book', mediaType: 'novel', engine: 'legado' };
    const registry = fakeRegistry([entry]);
    const ai = new AiService({ configDir: dir, registry, config: {} });
    ai.mergePending({
      rows: [{ id: 'a', applied: false, to: 'film' }],
      pendingRows: [{ id: 'a', name: '源A', from: 'book', to: 'film', confidence: 0.52, reason: '标题像影视' }]
    });
    await ai.savePending();
    assert.equal(ai.pending().total, 1);

    const again = new AiService({ configDir: dir, registry, config: {} });
    await again.loadPending();
    assert.equal(again.pending().items[0].to, 'film');

    await again.confirmPending('a', 'film');
    assert.equal(entry.group, 'film');
    assert.equal(entry.groupSource, 'manual');
    assert.equal(registry.saved, 1);
    assert.equal(again.pending().total, 0);
    await assert.rejects(() => again.confirmPending('missing', 'film'), /不存在/);

    // 建议生成后用户又手改了分类：旧建议必须失效，不能点一下盖回去。
    again.mergePending({ pendingRows: [{ id: 'a', name: '源A', from: 'film', to: 'comic', confidence: 0.51 }] });
    entry.group = 'comic';
    await assert.rejects(() => again.confirmPending('a', 'film'), /已变成 comic/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
