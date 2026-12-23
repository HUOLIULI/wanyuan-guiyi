/**
 * V1 制源证据：连续 10 次真实 CMS 接口制源，记录请求数与写库行为。
 *
 * 运行：node scripts/v1-forge-evidence.mjs
 * 输出：stdout JSON + audit-stage3/v1-forge-evidence.json
 *
 * 不碰项目 data/、config/：注册表写在系统临时目录，跑完删除。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { preview } from '../src/core/intake/preview.js';
import { commit } from '../src/core/intake/commit.js';
import { probeEntry } from '../src/repo/probe.js';
import { SourceRegistry } from '../src/core/registry.js';

const TARGET = 'https://api.guangsuapi.com/api.php/provide/vod/?ac=list';
const ROUNDS = 10;
const OUT = process.env.EVIDENCE_OUT || path.resolve(new URL('../../audit-stage3/v1-forge-evidence.json', import.meta.url).pathname);

const realFetch = globalThis.fetch;
let fetchCalls = 0;
let phase = 'preview';
const requestLog = [];
globalThis.fetch = async (...args) => {
  fetchCalls += 1;
  const started = Date.now();
  try {
    const res = await realFetch(...args);
    requestLog.push({
      phase,
      url: String(args[0]).slice(0, 240),
      status: res.status,
      ms: Date.now() - started
    });
    return res;
  } catch (error) {
    requestLog.push({
      phase,
      url: String(args[0]).slice(0, 240),
      status: 0,
      ms: Date.now() - started,
      error: error?.message || String(error)
    });
    throw error;
  }
};

async function listFiles(dir) {
  try {
    return (await fs.readdir(dir)).sort();
  } catch {
    return [];
  }
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-v1-evidence-'));
const registry = new SourceRegistry({ configDir: dir, persist: true });
const rows = [];
let commitResult = null;
let probe = null;

try {
  for (let i = 1; i <= ROUNDS; i += 1) {
    const beforeCalls = fetchCalls;
    const beforeFiles = await listFiles(dir);
    phase = 'preview';
    const plan = await preview({ registry, urls: [TARGET] });
    const afterFiles = await listFiles(dir);
    const row = {
      round: i,
      requests: fetchCalls - beforeCalls,
      items: plan.items.length,
      duplicates: plan.summary.duplicates,
      errors: plan.errors,
      registrySources: registry.list().length,
      newFiles: afterFiles.filter((f) => !beforeFiles.includes(f)),
      duplicateOf: plan.items[0]?.duplicateOf || ''
    };

    if (i === 1) {
      const probeBefore = fetchCalls;
      phase = 'probe';
      probe = await probeEntry(plan.items[0].entry, { timeout: 20_000 });
      row.probeRequests = fetchCalls - probeBefore;
      row.probe = { status: probe.status, stage: probe.stage, count: probe.count, ms: probe.ms, error: probe.error };
      commitResult = await commit(plan.items, { registry });
      await registry.save();
      row.committed = commitResult.count;
      row.afterCommitFiles = await listFiles(dir);
    }
    rows.push(row);
  }

  const result = {
    generatedAt: new Date().toISOString(),
    url: TARGET,
    rounds: ROUNDS,
    totalForgeRequests: rows.reduce((n, r) => n + r.requests, 0),
    requestsPerRound: rows.map((r) => r.requests),
    totalProbeRequests: rows.reduce((n, r) => n + (r.probeRequests || 0), 0),
    committed: commitResult?.count || 0,
    probe: probe ? { status: probe.status, stage: probe.stage, count: probe.count, ms: probe.ms, error: probe.error } : null,
    registryWrites: (await listFiles(dir)).filter((f) => f.includes('sources.runtime')),
    requestLog,
    rows
  };
  const outPath = path.resolve(OUT);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(result, null, 2));
} finally {
  globalThis.fetch = realFetch;
  await fs.rm(dir, { recursive: true, force: true });
}
