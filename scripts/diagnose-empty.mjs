#!/usr/bin/env node
/**
 * 候选体检的「为什么空」诊断：不走适配器，直接按 searchUrl 发一次请求，
 * 看对方到底回了什么（HTML / JSON / 反爬页 / 空）。
 *
 * 用来区分两件事：
 *   源真的没内容  ← 200 但页面空、或者 403/404
 *   我们解析不出来 ← 200 且有内容，但条目规则对不上
 *
 *   node scripts/diagnose-empty.mjs --limit 10 --keyword 斗罗
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};

const status = arg('status', 'empty');
const limit = Number(arg('limit', '10'));
const keyword = arg('keyword', '斗罗');

const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'repo.json'), 'utf8'));
const rows = Object.entries(state.candidates || {})
  .filter(([, v]) => v.status === status && v.entry?.raw?.searchUrl)
  .slice(0, limit);

for (const [fp, rec] of rows) {
  const raw = rec.entry.raw || {};
  const spec = String(raw.searchUrl || '');
  // searchUrl 常带 ,{"method":"POST","body":"…"} 这样的参数块，先切开
  const idx = spec.indexOf(',{');
  const bare = idx >= 0 ? spec.slice(0, idx) : spec;
  const opts = idx >= 0 ? spec.slice(idx + 1) : '';
  const url = bare.replace(/\{\{\s*key\s*\}\}|\{\{page\}\}/g, encodeURIComponent(keyword));
  let note = '';
  let code = 0;
  let len = 0;
  try {
    const res = await fetch(url, {
      method: /POST/i.test(opts) ? 'POST' : 'GET',
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        ...(/body/.test(opts) ? { 'content-type': 'application/x-www-form-urlencoded' } : {})
      },
      body: /POST/i.test(opts) ? (/(?:"body":")([^"]*)/.exec(opts)?.[1] || '').replace(/\{\{key\}\}/g, encodeURIComponent(keyword)) : undefined,
      signal: AbortSignal.timeout(15_000)
    });
    code = res.status;
    const text = await res.text();
    len = text.length;
    if (/just a moment|cf-browser-verification|challenge-platform/i.test(text)) note = 'Cloudflare 挑战页';
    else if (/验证码|人机验证|访问过于频繁/.test(text)) note = '反爬提示';
    else if (/^\s*[[{]/.test(text)) note = 'JSON 响应';
    else if (text.includes(keyword)) note = '响应里有关键词（规则可能对不上）';
    else note = '响应里没有关键词';
  } catch (err) {
    note = '请求失败：' + err.message.slice(0, 40);
  }
  console.log(`${String(code).padEnd(4)} ${String(len).padStart(7)}  ${note.padEnd(22)}  ${rec.name}  ${url.slice(0, 70)}`);
}
