import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SourceRegistry } from '../src/core/registry.js';

test('分类来源与置信度随源表落盘，重启后手改标记不丢', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-class-meta-'));
  try {
    const file = path.join(dir, 'sources.runtime.json');
    await fs.writeFile(file, JSON.stringify({ sources: [{ id: 'a', engine: 'legado', name: 'A', group: 'book' }] }));
    const registry = new SourceRegistry({ configDir: dir, persist: true });
    await registry.load();
    const entry = registry.get('a');
    assert.match(entry.canonicalId, /^src_[0-9a-f]{12}$/);
    assert.ok(entry.aliases.includes('name:a'));
    entry.group = 'film';
    entry.groupSource = 'manual';
    entry.aiClass = { at: Date.now(), confidence: 0.52, reason: '标题像影视', model: 'user-confirmed' };
    await registry.save();

    const saved = JSON.parse(await fs.readFile(file, 'utf8')).sources.find((x) => x.id === 'a');
    assert.equal(saved.group, 'film');
    assert.equal(saved.groupSource, 'manual');
    assert.equal(saved.aiClass.confidence, 0.52);
    assert.equal(saved.canonicalId, entry.canonicalId);
    assert.ok(saved.aliases.includes('id:a'));

    const again = new SourceRegistry({ configDir: dir, persist: false });
    await again.load();
    assert.equal(again.get('a').groupSource, 'manual');
    assert.equal(again.get('a').aiClass.reason, '标题像影视');
    assert.equal(again.get('a').canonicalId, entry.canonicalId);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
