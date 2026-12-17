/**
 * 打包时瘦身源仓库：只留「能用」的候选完整规则，不可用的只留摘要。
 *
 * 全量候选（300+ 条）带完整 Legado 规则会让 repo.json 涨到 8MB 以上，
 * 打进包里没必要——那些源本来就探活失败，规则留着也用不了。
 * 保留摘要是为了管理台仍能看到「拉过哪些、为什么不可用」，
 * 真要用点「同步」重新拉一遍即可。
 */
import fs from 'node:fs';

const KEEP = [
  'id', 'name', 'url', 'type', 'mediaType', 'status', 'group', 'upstreamId', 'source',
  'addedAt', 'lastCheck', 'error', 'note', 'reason', 'latency', 'title'
];
const GOOD = new Set(['alive', 'repaired']);

function slimOne(c) {
  if (!c || GOOD.has(c.status)) return c;
  const slim = {};
  for (const k of KEEP) if (c[k] !== undefined) slim[k] = c[k];
  return slim;
}

export function pruneRepo(repo = {}) {
  const src = repo.candidates;
  // 仓库文件里 candidates 可能是数组也可能是 id→候选 的对象，两种都要认
  if (Array.isArray(src)) return { ...repo, candidates: src.map(slimOne) };
  if (src && typeof src === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(src)) out[k] = slimOne(v);
    return { ...repo, candidates: out };
  }
  return repo;
}

/** 子进程用法：node scripts/prune-repo.mjs <in.json> <out.json> */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [inFile, outFile] = process.argv.slice(2);
  const repo = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const slim = pruneRepo(repo);
  fs.writeFileSync(outFile, JSON.stringify(slim, null, 2));
  const before = fs.statSync(inFile).size;
  const after = fs.statSync(outFile).size;
  console.log(`   repo.json 瘦身：${(before / 1048576).toFixed(1)}M → ${(after / 1048576).toFixed(1)}M`);
}
