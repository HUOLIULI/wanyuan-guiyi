#!/usr/bin/env node
/**
 * 源表「归类 + 去重」一次性整理。
 *
 * 合并了几个来源之后，源表里同时存在三种命名习惯：
 *   1. 接口集合按文件夹分（听书/漫画/短剧/电台/影视/直播/网页/音源）；
 *   2. 仓库拉来的源没有分类，只带 mediaType；
 *   3. 子服务登记的 CMS 接口没有分类。
 * 结果就是「分类很杂」：同一部剧可能在影视包里一条、在仓库里又一条，页面上一堆同名同地址的条目。
 *
 * 这个脚本只做两件事，都是幂等的：
 *   - 按 origin 路径 + mediaType 归一出一级分类（group）与来源包（pack）；
 *   - 按「接入点 + 引擎」去重，同一接入点只留一条（优先：已启用 > 成人频道 > 规则更长的那条）。
 *
 * 用法：
 *   node scripts/normalize-sources.mjs            # 整理并落盘
 *   node scripts/normalize-sources.mjs --dry-run  # 只看会怎么归、会删几条
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, categoryFromMedia, packFromOrigin, categoryLabel } from '../src/core/taxonomy.js';
import { writeJsonAtomic } from '../src/core/atomic.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'config/sources.runtime.json');
const DRY = process.argv.includes('--dry-run');

const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const sources = Array.isArray(data.sources) ? data.sources : [];

/** 接入点：能用 url/api 区分就用它，脚本源退化成「内容里的首个地址」。 */
function endpointOf(s) {
  // 顺序很重要：file 最准，其次 url/api，最后才用规则全文哈希。
  // 不能对 raw 直接 String()：Legado 的 raw 是个对象，String() 只会得到 "[object Object]"，
  // 那样所有对象型源都会被当成同一条，去重会把整库删成一条。
  if (s.file) return `f|${s.file}`;
  if (s.url || s.api) return `u|${s.engine || ''}|${s.url || s.api}`;
  const raw = typeof s.raw === 'string' ? s.raw : JSON.stringify(s.raw || {});
  return `r|${createHash('sha1').update(raw).digest('hex')}`;
}

const stats = { total: sources.length, relabeled: 0, dropped: [], byCategory: {} };
const kept = new Map();

for (const s of sources) {
  // 1) 分类：origin 能推出包就用包，否则按 mediaType 兜
  const fromPath = packFromOrigin(s.origin || '');
  const category = fromPath?.category || (s.channel === 'adult' ? 'adult' : categoryFromMedia(s.mediaType));
  const pack = fromPath?.pack || s.pack || (s.module || 'repo');
  const before = `${s.group || ''}/${s.pack || ''}`;
  const after = `${category}/${pack}`;
  if (before !== after) stats.relabeled += 1;
  s.group = category;
  s.pack = pack;

  // 2) 去重：同一接入点只留一条
  const key = endpointOf(s);
  const prev = kept.get(key);
  if (!prev) {
    kept.set(key, s);
    continue;
  }
  const score = (x) =>
    (x.channel === 'adult' ? 2 : 0) + (x.enabled !== false ? 1 : 0) + Math.min(String(x.raw || '').length / 2000, 1);
  const winner = score(s) > score(prev) ? s : prev;
  const loser = winner === s ? prev : s;
  kept.set(key, winner);
  stats.dropped.push({ id: loser.id, name: loser.name, keep: winner.id, category });
}

const out = [...kept.values()];
for (const s of out) stats.byCategory[s.group] = (stats.byCategory[s.group] || 0) + 1;

console.log(`源 ${stats.total} 条 → ${out.length} 条（去重 ${stats.dropped.length}）`);
console.log('重贴分类/包：', stats.relabeled);
console.log('分类分布：');
for (const c of CATEGORIES) {
  const n = stats.byCategory[c.id] || 0;
  if (n) console.log(`  ${c.label.padEnd(8, ' ')} ${n}`);
}
if (stats.dropped.length) {
  console.log('被合并的重复源（前 10）：');
  for (const d of stats.dropped.slice(0, 10)) console.log(`  - ${d.id} → 保留 ${d.keep}`);
}

if (DRY) process.exit(0);
writeJsonAtomic(FILE, { ...data, sources: out });
console.log(`已写回 ${path.relative(ROOT, FILE)}`);
