/**
 * V35 入库质量预测：
 *   - 样本不足必须 unknown + score=null，不编造概率；
 *   - 同引擎低存活率拉低 band，理由含具体百分比/样本量；
 *   - 纯函数可重复；
 *   - 特征提取（能力/耗时/条数/登录/访问成功率/域名）；
 *   - Manager 候选列表接入、晋级建议仅提示、低质量不自动拦截、promoteAfter 不变。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  predictSourceQuality,
  aggregateHistory,
  sampleFromCandidate,
  sampleFromHealth,
  featuresFromCandidate,
  mergeDailySamples,
  withoutSample,
  parseHost
} from '../src/core/source-predict.js';
import { RepoManager } from '../src/repo/manager.js';

function engineHistory(engine, alive, total, extra = {}) {
  const samples = [];
  for (let i = 0; i < total; i += 1) {
    samples.push({
      fp: `${engine}-${i}`,
      sourceId: `s${i}`,
      engine,
      host: 'same.example',
      domain: 'example.com',
      tld: 'com',
      status: i < alive ? 'alive' : 'dead',
      alive: i < alive,
      at: 1_700_000_000_000 + i
    });
  }
  return aggregateHistory(samples, extra);
}

test('没有足够历史样本：unknown、score=null、理由说明缺多少', () => {
  const out = predictSourceQuality(
    { engine: 'legado', host: 'new.example.com' },
    aggregateHistory([])
  );
  assert.equal(out.band, 'unknown');
  assert.equal(out.score, null);
  assert.equal(out.confidence, 'insufficient');
  assert.equal(out.review.suggested, true);
  const text = out.reasons.join('\n');
  assert.match(text, /样本不足/);
  assert.match(text, /引擎/);
  assert.match(text, /0\/10/);
  // 不能出现伪造的百分比评分。
  assert.doesNotMatch(text, /存活率 \d+%/);
});

test('同引擎存活率 42%：低 band，中文理由含具体数字与样本量', () => {
  const history = engineHistory('legado', 42, 100);
  const out = predictSourceQuality({ engine: 'legado' }, history);
  assert.equal(out.score, 42);
  assert.equal(out.band, 'low');
  assert.equal(out.confidence, 'high');
  const text = out.reasons.join('\n');
  assert.match(text, /同引擎「legado」历史存活率 42%/);
  assert.match(text, /42\/100/);
  assert.equal(out.review.suggested, true);
  assert.ok(out.review.reasonCodes.includes('low-heuristic-score'));
});

test('纯函数可重复：同输入同输出，且不依赖调用顺序', () => {
  const history = engineHistory('tvbox', 80, 20);
  const features = { engine: 'tvbox', host: 'h.example', totalMs: 4000, hasSearch: true };
  const a = JSON.stringify(predictSourceQuality(features, history));
  const b = JSON.stringify(predictSourceQuality({ ...features }, JSON.parse(JSON.stringify(history))));
  assert.equal(a, b);
});

test('主机维度样本足够而引擎不足时，用主机口径并说明', () => {
  const history = aggregateHistory([
    { fp: 'h1', engine: 'unknown-engine', host: 'only.example', domain: 'example', tld: 'com', status: 'alive', alive: true, at: 1 },
    { fp: 'h2', engine: 'unknown-engine', host: 'only.example', domain: 'example', tld: 'com', status: 'alive', alive: true, at: 2 },
    { fp: 'h3', engine: 'unknown-engine', host: 'only.example', domain: 'example', tld: 'com', status: 'alive', alive: true, at: 3 },
    { fp: 'h4', engine: 'unknown-engine', host: 'only.example', domain: 'example', tld: 'com', status: 'alive', alive: true, at: 4 },
    { fp: 'h5', engine: 'unknown-engine', host: 'only.example', domain: 'example', tld: 'com', status: 'alive', alive: true, at: 5 }
  ]);
  assert.equal(history.host['only.example'].reliable, true);
  const out = predictSourceQuality({ engine: 'unknown-engine', host: 'only.example' }, history);
  assert.equal(out.band, 'high');
  assert.equal(out.score, 100);
  assert.match(out.reasons.join('\n'), /同站点主机「only\.example」/);
});

test('登录/耗时/访问成功率等特征生成可读加减分理由', () => {
  const history = engineHistory('legado', 90, 100);
  const rec = {
    engine: 'legado',
    sourceId: 'src-1',
    status: 'api-degraded',
    requiresLogin: true,
    endpoint: 'https://api.example.com/v1',
    probe: {
      ms: 18_000,
      count: 0,
      searchCount: 0,
      caps: { search: true, detail: true, toc: false },
      timings: { init: 120, search: 17_000 }
    },
    entry: {
      site: 'https://api.example.com',
      raw: { loginUrl: 'https://api.example.com/login' }
    }
  };
  const evidence = {
    accessById: { 'src-1': { total: 25, successRate: 40, avgMs: 320 } },
    healthById: { 'src-1': { ok: false, ms: 900 } }
  };
  const features = featuresFromCandidate(rec, evidence);
  assert.equal(features.host, 'api.example.com');
  assert.equal(features.tld, 'com');
  assert.equal(features.hasSearch, true);
  assert.equal(features.hasToc, false);
  assert.equal(features.searchMs, 17_000);
  assert.equal(features.requiresLogin, true);
  assert.equal(features.accessSuccessRate, 0.4);
  assert.equal(features.accessSamples, 25);
  assert.equal(features.healthOk, false);

  const out = predictSourceQuality(features, history);
  const text = out.reasons.join('\n');
  assert.match(text, /接口失败/);
  assert.match(text, /登录/);
  assert.match(text, /40%/);
  assert.match(text, /18000ms|18s/);
  assert.ok(out.review.reasonCodes.includes('api-degraded'));
});

test('没有登录证据时不把未知当 false 惩罚；IP 主机不伪造后缀', () => {
  const f = featuresFromCandidate({ endpoint: 'http://127.0.0.1:7788/api', engine: 'drpy2' });
  assert.equal(f.requiresLogin, null);
  assert.equal(f.tld, '');
  assert.equal(f.isIp, true);
  assert.equal(parseHost('https://www.example.com.cn/a/b').domain, 'example.com.cn');
});

test('历史样本口径：pending 不进分母，同日仓库/体检去重', () => {
  const repo = [
    sampleFromCandidate({ fp: 'a', sourceId: 's1', engine: 'legado', status: 'alive', lastSeen: '2026-12-24T01:00:00.000Z' }),
    sampleFromCandidate({ fp: 'b', sourceId: 's2', engine: 'legado', status: 'pending', lastSeen: '2026-12-24T01:00:00.000Z' })
  ];
  const health = [{
    id: 's1', engine: 'legado', ok: true, at: Date.parse('2026-12-24T02:00:00.000Z'), ms: 10
  }].map(sampleFromHealth);
  const merged = mergeDailySamples(repo, health);
  assert.equal(merged.duplicates, 1); // s1 同日体检行与仓库行去重
  assert.equal(merged.samples.length, 2); // s1（存活）+ s2（pending）
  const h = aggregateHistory(merged.samples);
  assert.equal(h.total, 2);
  assert.equal(h.eligible, 1);
  assert.equal(h.excluded, 1); // pending 没有探活结论，不进存活率分母
});

test('withoutSample 扣除自身后引擎样本与存活率正确变化', () => {
  const history = engineHistory('legado', 42, 100);
  const self = { engine: 'legado', host: 'same.example', status: 'dead', alive: false };
  const next = withoutSample(history, self);
  assert.equal(next.engine.legado.samples, 99);
  assert.equal(next.engine.legado.failed, 57);
  assert.equal(next.engine.legado.alive, 42);
});

test('Manager 候选列表带 quality/promotionAdvice；低质量不拦人工入库且阈值不变', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-predict-'));
  const candidates = {};
  // 20 条：6 活 14 死，引擎存活率 30%；扣除自身后仍低于 45 分档。
  for (let i = 0; i < 20; i += 1) {
    const alive = i < 6;
    const fp = `fp${i}`;
    candidates[fp] = {
      fp,
      endpointFp: `ep${i}`,
      endpoint: `https://host${i % 2}.example.com/api`,
      sourceId: alive ? `src-${i}` : '',
      name: `候选${i}`,
      engine: 'legado',
      mediaType: 'novel',
      group: '仓库',
      status: alive ? 'alive' : 'dead',
      probe: { ms: 2000, count: alive ? 5 : 0, caps: { search: true, home: true } },
      streak: alive ? 2 : 0,
      promotion: alive ? 'watching' : 'rejected',
      imported: false,
      firstSeen: '2026-12-24T00:00:00.000Z',
      lastSeen: '2026-12-24T00:00:00.000Z',
      entry: { url: `https://host${i % 2}.example.com`, raw: {} }
    };
  }
  await fs.writeFile(path.join(dir, 'repo.json'), JSON.stringify({
    version: 1, upstreams: [], candidates, updatedAt: ''
  }));
  const registry = {
    list: () => [],
    get: () => null,
    register: async (entry) => ({ ...entry, id: entry.id }),
    save: async () => {}
  };

  try {
    const repo = new RepoManager({ configDir: dir, registry, config: { repo: {} } });
    await repo.load();
    assert.equal(repo.promoteAfter, 2);

    const summary = repo.qualitySummary();
    assert.equal(summary.counts.repo, 20);
    assert.equal(summary.counts.eligible, 20);
    assert.equal(summary.counts.engineCohorts, 1);
    assert.ok(summary.topEngines[0].rate <= 31);

    const rows = repo.listCandidatesWithQuality({ limit: 50 });
    assert.equal(rows.length, 20);
    const deadRow = rows.find((r) => r.status === 'dead');
    const aliveRow = rows.find((r) => r.status === 'alive');
    assert.ok(deadRow.quality);
    assert.equal(deadRow.quality.band, 'low');
    assert.ok(deadRow.quality.score < 45);
    assert.ok(deadRow.promotionAdvice.suggestedManualReview);
    assert.equal(deadRow.promotionAdvice.promoteAfter, 2);
    assert.match(deadRow.promotionAdvice.policy, /不拦截/);

    // 存活且达到 2 次观察的行：建议标记存在，但自动晋级资格字段仍按原口径计算。
    assert.equal(aliveRow.promotionAdvice.autoImportEligible, true);

    // 质量建议不构成入库拦截：走原有 importCandidate 路径仍可成功。
    const id = await repo.importCandidate(aliveRow.fp);
    assert.ok(id);
    assert.equal(repo.state.candidates[aliveRow.fp].imported, true);
    assert.equal(repo.state.candidates[aliveRow.fp].promotion, 'promoted');
    assert.equal(repo.promoteAfter, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('api-degraded 候选在列表中带人工复核证据，且普通入库仍被拦截、显式 manual 可放行', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-degraded-'));
  const fp = 'fp-degraded';
  await fs.writeFile(path.join(dir, 'repo.json'), JSON.stringify({
    version: 1,
    upstreams: [],
    candidates: {
      [fp]: {
        fp,
        endpointFp: 'ep-degraded',
        endpoint: 'https://degraded.example.com',
        name: '接口坏了但站活着',
        engine: 'legado',
        status: 'api-degraded',
        streak: 0,
        promotion: 'rejected',
        imported: false,
        probe: {
          status: 'api-degraded',
          ms: 1234,
          error: '搜索接口 HTTP 500',
          http: {
            home: { status: 200, bytes: 2048, ms: 80, host: 'degraded.example.com' },
            adapterHttpStatus: 500
          }
        },
        firstSeen: '2026-12-24T00:00:00.000Z',
        lastSeen: '2026-12-24T00:00:00.000Z',
        entry: { url: 'https://degraded.example.com', raw: { bookSourceUrl: 'https://degraded.example.com' } }
      }
    }
  }));
  const registry = {
    list: () => [],
    get: () => null,
    register: async (entry) => ({ ...entry, id: entry.id }),
    save: async () => {}
  };
  try {
    const repo = new RepoManager({ configDir: dir, registry, config: { repo: {} } });
    await repo.load();
    const [row] = repo.listCandidatesWithQuality({ limit: 10 });
    assert.equal(row.status, 'api-degraded');
    assert.equal(row.manualReview.suggested, true);
    assert.match(row.manualReview.text, /站点可达但接口失败/);
    assert.equal(row.manualReview.httpStatus, 200);
    assert.equal(row.promotionAdvice.suggestedManualReview, true);

    await assert.rejects(() => repo.importCandidate(fp), /不能入库/);
    const id = await repo.importCandidate(fp, { manual: true });
    assert.ok(id);
    const saved = repo.state.candidates[fp];
    assert.equal(saved.imported, true);
    assert.equal(saved.manualImport.reason.includes('人工确认'), true);
    assert.equal(saved.manualImport.httpStatus, 200);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
