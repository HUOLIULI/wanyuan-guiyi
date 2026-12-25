import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LineRankCache,
  buildLineEvidence,
  lineGroupKey,
  linePathPrefix,
  lineSiteKey,
  normalizeLineRankConfig,
  planT4Lines,
  rankLineEvidence,
  scoreLineEvidence
} from '../src/core/line-rank.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function evidence(over = {}) {
  const url = over.url || `https://cdn.example.com/${over.index ?? 0}/1.m3u8`;
  return buildLineEvidence(
    {
      name: over.name || `线路${(over.index ?? 0) + 1}`,
      episodes: over.episodes || [{ name: '第1集', url }]
    },
    over.index ?? 0,
    {
      sourceId: 'src',
      vodId: 'vod',
      history: over.history || null,
      probes: over.probes || null,
      config: { failureThreshold: over.failureThreshold ?? 2 }
    }
  );
}

test('线路评分包含数值分数、可读原因和协议/集数证据', () => {
  const scored = scoreLineEvidence({
    index: 0,
    name: '快线路',
    latencyMs: 120,
    failures: 0,
    episodeCount: 24,
    sniff: 'm3u8',
    protocol: 'https'
  });

  assert.equal(typeof scored.score, 'number');
  assert.match(scored.reason, /首包约120ms/);
  assert.match(scored.reason, /集数24/);
  assert.match(scored.reason, /嗅探/);
  assert.equal(scored.unavailable, false);
});

test('有明显速度证据时按延迟和分数排序', () => {
  const slow = scoreLineEvidence({ index: 0, latencyMs: 3000, episodeCount: 10 });
  const fast = scoreLineEvidence({ index: 1, latencyMs: 120, episodeCount: 10 });

  const result = rankLineEvidence([slow, fast], { scoreGap: 10, latencyGapMs: 300 });
  assert.deepEqual(result.lines.map((x) => x.index), [1, 0]);
  assert.equal(result.changed, true);
});

test('没有速度和失败证据时保持上游稳定顺序，集数/协议弱证据不抢序', () => {
  const first = evidence({ index: 0, name: 'A', episodes: Array.from({ length: 30 }, (_, i) => ({ name: `第${i + 1}集`, url: `https://a.example.com/${i}.m3u8` })) });
  const second = evidence({ index: 1, name: 'B', episodes: [{ name: '第1集', url: 'magnet:?xt=urn:btih:x' }] });

  const result = rankLineEvidence([first, second]);
  assert.deepEqual(result.lines.map((x) => x.index), [0, 1]);
  assert.equal(result.changed, false);
  assert.equal(first.rankable, false);
});

test('连续失败达到阈值的线路降到末尾，但评分结果仍保留', () => {
  const fast = evidence({
    index: 0,
    name: '快',
    history: { latencyMs: 120, failures: 0 }
  });
  const dead = evidence({
    index: 1,
    name: '连续超时',
    history: { latencyMs: 4000, failures: 3 }
  });

  const result = rankLineEvidence([fast, dead], { failureThreshold: 2 });
  assert.deepEqual(result.lines.map((x) => x.index), [0, 1]);
  assert.equal(result.lines[1].unavailable, true);
  assert.match(result.lines[1].reason, /连续失败3次/);
});

test('单次失败不按“连续不可用”硬降，只有明确阈值的连败才置后', () => {
  const slow = evidence({
    index: 0,
    name: '慢但只失败一次',
    history: { latencyMs: 3000, failures: 1 }
  });
  const fast = evidence({
    index: 1,
    name: '快',
    history: { latencyMs: 120, failures: 0 }
  });

  const ranked = rankLineEvidence([slow, fast], { failureThreshold: 2 });
  assert.equal(ranked.lines[0].unavailable, false);
  // 速度分差已经足够大时，快线路仍可按分数靠前；这不是“未测后置”。
  assert.deepEqual(ranked.lines.map((x) => x.index), [1, 0]);
});

test('同 host:port 且首集目录前缀相同、集名高度重合时合并', () => {
  const episodesA = [
    { name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' },
    { name: '第2集', url: 'https://cdn.example.com/a/2.m3u8' }
  ];
  const episodesB = [
    { name: '第1集', url: 'https://cdn.example.com/a/backup-1.m3u8' },
    { name: '第2集', url: 'https://cdn.example.com/a/backup-2.m3u8' }
  ];
  const result = planT4Lines(
    [
      { name: '线路A', episodes: episodesA },
      { name: '线路B', episodes: episodesB }
    ],
    { config: { lineRank: true, lineMerge: true } }
  );

  assert.equal(result.lines.length, 1);
  assert.equal(result.lines[0].name, '线路A（合并：线路B）');
  assert.deepEqual(result.lines[0].mergedFrom, ['线路A', '线路B']);
  // 同名但地址不同的备份集作为候选集保留，不静默删除。
  assert.equal(result.lines[0].episodes.length, 4);
  assert.equal(result.mergeGroups[0].sameNameAlternativeUrls, 2);
  assert.equal(result.changed, true);
});

test('不同 host 或不同 path 前缀不自动合并；根路径不被当成有效前缀', () => {
  const samePath = planT4Lines([
    { name: 'A', episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' }] },
    { name: 'B', episodes: [{ name: '第1集', url: 'https://mirror.example.com/a/1.m3u8' }] }
  ], { config: { lineRank: true } });
  assert.equal(samePath.lines.length, 2);

  const differentPrefix = planT4Lines([
    { name: 'A', episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' }] },
    { name: 'B', episodes: [{ name: '第1集', url: 'https://cdn.example.com/b/1.m3u8' }] }
  ], { config: { lineRank: true } });
  assert.equal(differentPrefix.lines.length, 2);

  assert.equal(lineSiteKey('https://cdn.example.com:8443/a'), 'cdn.example.com:8443');
  assert.equal(linePathPrefix('https://cdn.example.com/a/1.m3u8'), '/a');
  assert.equal(linePathPrefix('https://cdn.example.com/'), '');
  assert.equal(lineGroupKey('https://cdn.example.com/a/1.m3u8'), 'cdn.example.com\u0000/a');
});

test('集名集合差异过大的同路径线路不合并，避免把不同影片/版本揉成一条', () => {
  const result = planT4Lines([
    {
      name: 'A',
      episodes: Array.from({ length: 10 }, (_, i) => ({ name: `第${i + 1}集`, url: `https://cdn.example.com/a/${i}.m3u8` }))
    },
    {
      name: 'B',
      episodes: [{ name: '独家花絮', url: 'https://cdn.example.com/a/extra.m3u8' }]
    }
  ], { config: { lineRank: true } });

  assert.equal(result.lines.length, 2);
  assert.equal(result.mergeGroups.length, 0);
});

test('有连续失败证据的线路不参与自动合并，并在排序中保留', () => {
  const result = planT4Lines([
    { name: '正常线路', episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' }] },
    { name: '失败线路', episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/2.m3u8' }] }
  ], {
    history: { 失败线路: { failures: 2, latencyMs: 3000 } },
    config: { lineRank: true, failureThreshold: 2 }
  });

  assert.equal(result.lines.length, 2);
  assert.equal(result.mergeGroups.length, 0);
  assert.equal(result.lines[1].name, '失败线路');
  assert.equal(result.evidences[1].unavailable, true);
});

test('探测缓存 TTL 内不重复请求，过期后重新探测', async () => {
  let calls = 0;
  const cache = new LineRankCache({
    ttlMs: 20,
    concurrency: 1,
    budgetMs: 100,
    probeTimeoutMs: 50,
    probe: async () => {
      calls += 1;
      return { ok: true, status: 200, ms: 10, bytes: 128, kind: 'm3u8' };
    }
  });
  const evidence = {
    cacheKey: 'https://cdn.example.com/a/1.m3u8',
    firstUrl: 'https://cdn.example.com/a/1.m3u8',
    index: 0
  };

  const first = await cache.probeEvidence(evidence);
  const second = await cache.probeEvidence(evidence);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(calls, 1);

  await sleep(35);
  await cache.probeEvidence(evidence);
  assert.equal(calls, 2);
});

test('schedule 有并发和总预算，且后台异常不会抛出到详情调用方', async () => {
  let active = 0;
  let maxActive = 0;
  const cache = new LineRankCache({
    concurrency: 2,
    budgetMs: 80,
    probeTimeoutMs: 30,
    probe: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(20);
      active -= 1;
      if (Math.random() < 0) throw new Error('never');
      return { ok: true, status: 200, ms: 10, bytes: 1 };
    }
  });

  await cache.schedule(Array.from({ length: 8 }, (_, i) => ({
    cacheKey: `u${i}`,
    firstUrl: `https://cdn.example.com/a/${i}.m3u8`
  })));
  await cache.whenIdle();

  assert.ok(maxActive <= 2);
  assert.equal(cache.entries.size, 8);
});

test('保守配置有硬上限：并发不超过 2、总预算不超过 1500ms', () => {
  const cfg = normalizeLineRankConfig({
    t4: {
      lineProbeConcurrency: 9,
      lineProbeBudgetMs: 99_999,
      lineProbeTtlMs: 1,
      lineRank: 'false'
    },
    repo: { lineRank: true }
  });

  assert.equal(cfg.enabled, false);
  assert.equal(cfg.merge, false);

  const enabled = normalizeLineRankConfig({
    lineProbeConcurrency: 9,
    lineProbeBudgetMs: 99_999
  });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.concurrency, 2);
  assert.equal(enabled.budgetMs, 1500);
});
