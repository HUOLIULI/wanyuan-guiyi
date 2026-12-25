import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RepoManager } from '../src/repo/manager.js';

/**
 * 回归：`stats().qualityReview` 必须与候选列表里算出来的「建议复核」条数一致。
 *
 * 曾经的两处根因：
 *  1) 老版本落盘的候选记录没有 `fp` 字段（对象键才是 fp），列表算完建议后写不回记录；
 *  2) `stats()` 只读 `state.candidates`，而列表接口是「staging + 常驻候选」一起返回的。
 */

function candidate(fp, extra = {}) {
  const now = new Date().toISOString();
  return {
    fp,
    endpointFp: `${fp}-ep`,
    endpoint: 'https://example.com',
    upstreamId: 'u1',
    name: `源-${fp}`,
    engine: 'legado',
    mediaType: 'novel',
    group: '仓库',
    status: 'empty',
    streak: 1,
    promotion: 'watching',
    imported: false,
    sourceId: '',
    firstSeen: now,
    lastSeen: now,
    entry: { name: `源-${fp}`, engine: 'legado', mediaType: 'novel', url: 'https://example.com', raw: { bookSourceUrl: 'https://example.com' } },
    ...extra
  };
}

test('stats.qualityReview：与列表的建议复核条数一致（含无 fp 的老记录与 staging）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-repo-quality-'));
  // 故意写成老格式：records 内部没有 fp，只有对象键
  const legacy = candidate('fp-legacy');
  delete legacy.fp;
  const fresh = candidate('fp-fresh');
  await fs.writeFile(
    path.join(dir, 'repo.json'),
    JSON.stringify({ version: 1, upstreams: [], candidates: { 'fp-legacy': legacy, 'fp-fresh': fresh }, updatedAt: '' })
  );
  const stagedRec = candidate('fp-staged');
  await fs.writeFile(
    path.join(dir, 'repo-staging.json'),
    JSON.stringify({ version: 1, id: 'batch', at: new Date().toISOString(), records: { 'fp-staged': stagedRec }, report: null })
  );
  const registry = { get: () => null, list: () => [], register: async (entry) => ({ ...entry, id: entry.id }), save: async () => {} };
  try {
    const repo = new RepoManager({ configDir: dir, registry, config: { repo: {} } });
    await repo.load();

    // 自愈：老记录补回 fp，否则建议永远写不回去
    assert.equal(repo.state.candidates['fp-legacy'].fp, 'fp-legacy');

    // 列表：两种判定任一成立都算「建议复核」
    const rows = repo.listCandidatesWithQuality({ limit: 200 });
    const suggested = rows.filter(
      (r) => r.promotionAdvice?.suggestedManualReview === true || r.manualReview?.suggested === true
    ).length;
    assert.ok(suggested > 0, '这批空/超时状态候选应当产生建议复核');
    assert.equal(rows.length, 3, '常驻候选 2 条 + staging 1 条');

    // 统计必须与列表同口径（以前这里是 0）
    assert.equal(repo.stats().qualityReview, suggested);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
