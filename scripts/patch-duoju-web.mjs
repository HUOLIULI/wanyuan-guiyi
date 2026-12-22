#!/usr/bin/env node
// 多聚三套前端原本按“独立域名根路径”写死 location.origin：
//   var BASE = location.origin; fetch(BASE + '/api/...')
// 挂到万源的 /m/duoju/ 之后，location.origin 仍然是 7788 的主机根，
// 请求会打到万源自己的 /api，而不是多聚后端。
//
// 这里在构建期注入 __WY_ORIGIN__（带 /m/<id> 前缀），并把前端里的
// location.origin 统一替换掉。保持脚本幂等，方便上游更新后重新执行。
//
// 唯一不能替换的是 URL 的 origin 判断：
//   new URL(url, location.href).origin === location.origin
// URL.origin 永远不带路径，替换成带前缀的值会误判。
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2];
if (!root) {
  console.error('usage: node scripts/patch-duoju-web.mjs <webassets/apps>');
  process.exit(2);
}

const APPS = ['drama', 'read', 'music'];
const MARK = 'window.__WY_ORIGIN__';
const ORIGIN_SNIPPET = [
  '<script>',
  'window.__WY_ORIGIN__=(function(){',
  'var m=location.pathname.match(/^\\/m\\/[^/]+/);',
  'return location.origin+(m?m[0]:"");',
  '})();',
  '</script>',
].join('');

const SAFE = 'new URL(url, location.href).origin === location.origin';

function patchHtml(file) {
  const html = fs.readFileSync(file, 'utf8');
  if (html.includes(MARK)) return false;
  if (!/<head[^>]*>/i.test(html)) throw new Error(`${file}: 缺少 <head>`);
  const out = html.replace(/<head([^>]*)>/i, `<head$1>\n${ORIGIN_SNIPPET}`);
  fs.writeFileSync(file, out);
  return true;
}

function patchJs(file) {
  const src = fs.readFileSync(file, 'utf8');
  if (!src.includes('location.origin')) return false;
  const out = src
    .split(SAFE)
    .join('\u0000SAFE_ORIGIN\u0000')
    .replaceAll('location.origin', MARK)
    .split('\u0000SAFE_ORIGIN\u0000')
    .join(SAFE);
  if (out === src) return false;
  fs.writeFileSync(file, out);
  return true;
}

// rule.js 的浏览器兜底分支直接 fetch(path)，没有拼 BACKEND；
// 挂到 /m/duoju 后会打到主站根路径。DS 桥分支本来就拼了 BACKEND，只修浏览器分支。
function patchApiBase(file) {
  const src = fs.readFileSync(file, 'utf8');
  let out = src.replaceAll(
    'return fetch(path, { headers: { Accept: "application/json" } })',
    'return fetch(BACKEND + path, { headers: { Accept: "application/json" } })',
  );
  // 本机访问 127.0.0.1 时 sameOriginBackend() 会误判为「直连后端根」，
  // 但页面其实在 /m/duoju/ 下；加一条路径判断，走桥接时必须保留前缀。
  out = out.replaceAll(
    'return /^https?:$/.test(location.protocol) &&\n      (location.hostname === "127.0.0.1" || location.hostname === "localhost");',
    'return /^https?:$/.test(location.protocol) &&\n      (location.hostname === "127.0.0.1" || location.hostname === "localhost") &&\n      location.pathname.indexOf("/m/") !== 0;',
  );
  if (out === src) return false;
  fs.writeFileSync(file, out);
  return true;
}

function walk(dir, visit) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, visit);
    else visit(p);
  }
}

let htmlCount = 0;
let jsCount = 0;
let apiCount = 0;
for (const app of APPS) {
  const dir = path.join(root, app);
  if (!fs.existsSync(dir)) throw new Error(`缺少前端目录：${dir}`);
  if (patchHtml(path.join(dir, 'index.html'))) htmlCount++;
  walk(dir, (file) => {
    if (!file.endsWith('.js')) return;
    if (patchJs(file)) jsCount++;
    if (patchApiBase(file)) apiCount++;
  });
}
console.log(`[duoju] 前缀注入 ${htmlCount} 个 HTML，改写 ${jsCount} 个 JS，修正 ${apiCount} 处 API 基址`);
