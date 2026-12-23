#!/usr/bin/env node
/**
 * 一次跑全部门禁，写 metrics.json；`--refresh-docs` 同时整段替换三份文档的标记段。
 *
 * 用法：
 *   npm run metrics           # 只刷新 metrics.json
 *   npm run metrics:refresh   # 刷新 metrics.json + README/HANDOFF/使用说明 的数字段
 *
 * 这里不调用 `npm run ui`，避免 check-docs-numbers 反向依赖刚生成的 metrics.json。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachVisibility, parseMetrics, renderMetricsBlock, replaceMetricsBlock, DOC_FILES } from './metrics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'metrics.json');
const REFRESH = process.argv.includes('--refresh-docs');

function run(args, label) {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    const tail = `${r.stdout || ''}\n${r.stderr || ''}`.trim().slice(-2000);
    throw new Error(`${label} 失败（exit ${r.status}）：\n${tail}`);
  }
  return `${r.stdout || ''}\n${r.stderr || ''}`;
}

function testFiles() {
  return fs.readdirSync(path.join(ROOT, 'test'))
    .filter((x) => x.endsWith('.test.js'))
    .sort()
    .map((x) => path.join('test', x));
}

function gitHead() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
}

console.log('== 1/5 arch');
const arch = run(['scripts/check-arch.mjs'], 'arch');
console.log('== 2/5 ui');
const ui = run(['scripts/check-ui.mjs'], 'ui');
console.log('== 3/5 features');
const features = run(['scripts/check-features.mjs'], 'features');
console.log('== 4/5 lint');
const lint = run(['scripts/lint.mjs'], 'lint');
console.log('== 5/5 test');
const test = run(['--test', '--test-concurrency=1', ...testFiles()], 'test');

const featuresJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/server/admin/features.json'), 'utf8'));
let metrics = attachVisibility(parseMetrics({ arch, ui, features, lint, test }), featuresJson);
metrics.gitHead = gitHead();
fs.writeFileSync(OUT, `${JSON.stringify(metrics, null, 2)}\n`);
console.log(`✓ metrics.json 已刷新：${metrics.arch.edges} edges / ${metrics.ui.ids} ids / ${metrics.features.entries} entries / ${metrics.test.pass} tests`);

if (REFRESH) {
  const block = renderMetricsBlock(metrics);
  for (const file of DOC_FILES) {
    const p = path.join(ROOT, file);
    if (!fs.existsSync(p)) throw new Error(`文档不存在：${file}`);
    const next = replaceMetricsBlock(fs.readFileSync(p, 'utf8'), block);
    fs.writeFileSync(p, next);
    console.log(`✓ 已刷新 ${file}`);
  }
}
