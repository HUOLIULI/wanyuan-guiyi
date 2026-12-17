#!/usr/bin/env node
/**
 * 候选池单条重探：不开服务、不动线上运行态，直接在命令行判定一个候选现在还行不行。
 *
 * 用途：批量探活要跑十几分钟，改完探活逻辑想验证效果时，用它抽几条现成的候选即可。
 *
 *   node scripts/probe-candidate.mjs                 # 抽 3 条判死的
 *   node scripts/probe-candidate.mjs --status timeout --limit 5
 *   node scripts/probe-candidate.mjs --fp a612a5e77ca73c2f
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeEntry } from '../src/repo/probe.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const stateFile = path.join(ROOT, 'config', 'repo.json');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const pool = Object.entries(state.candidates || {});

const fp = arg('fp');
const status = arg('status', 'dead');
const limit = Number(arg('limit', '3'));
// 默认关键词「测试」在国内小说站基本搜不到，判空会冤枉好源
const keyword = arg('keyword', '斗罗');

let rows = fp ? pool.filter(([k]) => k === fp) : pool.filter(([, v]) => v.status === status);
rows = rows.slice(0, limit);
if (!rows.length) {
  console.log('没有符合条件的候选');
  process.exit(0);
}

for (const [key, rec] of rows) {
  if (!rec.entry) {
    console.log(`${key} ${rec.name} —— 没有留源内容，跳过`);
    continue;
  }
  const report = await probeEntry({ ...rec.entry, id: rec.entry.id || key }, { config: {}, keyword });
  console.log(
    `${rec.status} → ${report.status}  ${report.ms}ms  ${rec.name}\n` +
      `  阶段 ${report.stage} 条数 ${report.count}  ${report.error ? '错误：' + report.error.slice(0, 80) : ''}`
  );
}
