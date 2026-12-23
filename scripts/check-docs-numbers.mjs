#!/usr/bin/env node
/**
 * 文档门禁：README / HANDOFF / 使用说明 的 METRICS 段必须与 metrics.json 完全一致。
 * 数字只能由 `npm run metrics:refresh` 改，手改即红。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOC_FILES, docsBlockMatches, renderMetricsBlock } from './metrics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const metricsFile = path.join(ROOT, 'metrics.json');
if (!fs.existsSync(metricsFile)) {
  console.error('✗ 缺少 metrics.json，先跑 npm run metrics:refresh');
  process.exit(1);
}
const metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
const expected = renderMetricsBlock(metrics);
const bad = [];
for (const file of DOC_FILES) {
  const p = path.join(ROOT, file);
  if (!fs.existsSync(p)) {
    bad.push(`${file} 不存在`);
    continue;
  }
  const text = fs.readFileSync(p, 'utf8');
  if (!docsBlockMatches(text, metrics)) bad.push(`${file} 的 METRICS 段与 metrics.json 不一致`);
}
if (bad.length) {
  console.error('✗ 文档门禁失败：');
  for (const line of bad) console.error(`  - ${line}`);
  console.error('\n期望片段：\n' + expected);
  console.error('\n修复：npm run metrics:refresh（不要手改数字）');
  process.exit(1);
}
console.log(`✓ 文档门禁通过：${DOC_FILES.length} 份文档的门禁数字与 metrics.json 一致`);
