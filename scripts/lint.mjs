#!/usr/bin/env node
/**
 * 轻量语法检查：对 src / scripts / test / examples 下所有 js/mjs 跑 `node --check`。
 * 不引入 ESLint，够用来挡住「手滑漏括号」这类低级错误；CI 里和 npm test 一起跑。
 *
 * 例外：管理台前端按 admin/app/*.js 分片维护（00-core 开头、99-router 收尾，
 * 中间每块是独立板块），音乐前端按 web/app/*.js 分片维护。单独一个分片本来就
 * 不是完整程序。对这些分片不逐个检查，而是按目录拼起来查一次——这样「漏括号」
 * 照样挡得住，误报也没有。
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = ['src', 'scripts', 'test', 'examples'];
const EXT = new Set(['.js', '.mjs']);
const FRAGMENT_DIRS = {
  管理台: path.join(ROOT, 'src/server/admin/app'),
  音乐前端: path.join(ROOT, 'src/server/web/app')
};

async function walk(dir) {
  const out = [];
  let items;
  try {
    items = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const item of items) {
    if (item.name === 'node_modules' || item.name.startsWith('.')) continue;
    const full = path.join(dir, item.name);
    if (item.isDirectory()) out.push(...(await walk(full)));
    else if (EXT.has(path.extname(item.name))) out.push(full);
  }
  return out;
}

const all = (await Promise.all(TARGETS.map((t) => walk(path.join(ROOT, t))))).flat().sort();
const fragmentDirs = new Set(Object.values(FRAGMENT_DIRS));
const fragments = all.filter((f) => fragmentDirs.has(path.dirname(f)));
const files = all.filter((f) => !fragments.includes(f));
const bad = [];

for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) bad.push({ file: path.relative(ROOT, file), err: (res.stderr || '').trim() });
}

// 分片按文件名顺序拼一遍再查（与 admin.js / web.js 的拼接规则一致）
const { readFileSync, writeFileSync, mkdtempSync } = await import('node:fs');
const os = await import('node:os');
for (const [label, dir] of Object.entries(FRAGMENT_DIRS)) {
  const parts = fragments.filter((f) => path.dirname(f) === dir).sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  if (!parts.length) continue;
  const joined = parts.map((f) => readFileSync(f, 'utf8')).join('');
  const tmp = path.join(mkdtempSync(path.join(os.tmpdir(), 'wy-lint-')), 'bundle.js');
  writeFileSync(tmp, joined);
  const res = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
  if (res.status !== 0) {
    bad.push({ file: `${path.relative(ROOT, dir)}/*.js（拼接后）`, err: (res.stderr || '').trim() });
  }
}

if (bad.length) {
  for (const b of bad) console.error(`✗ ${b.file}\n${b.err}\n`);
  console.error(`语法错误 ${bad.length} 个文件`);
  process.exit(1);
}
console.log(`✓ ${files.length} 个文件语法正常，${Object.keys(FRAGMENT_DIRS).length} 组分片拼接正常`);
