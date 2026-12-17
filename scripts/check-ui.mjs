#!/usr/bin/env node
/**
 * 界面接线检查：按钮有没有落点、前端调的接口后端是不是真注册了。
 *
 * 管理台没有构建步骤，id 拼错、路径写错，浏览器里只表现成「点了没反应」，
 * 控制台还不一定报错，人肉点很难覆盖全。把这两类问题交给脚本扫。
 *
 *   node scripts/check-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const APP_DIR = path.join(ROOT, 'src/server/admin/app');
const read = (p) => fs.readFileSync(p, 'utf8');

function scriptFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.js'))
    .sort()
    .map((n) => path.join(dir, n));
}

function appScript() {
  return scriptFiles(APP_DIR).map(read).join('\n');
}

/** 从 src/server 的 router.xxx('路径') 里收路由，:param 统一成 :id。 */
export function backendRoutes(root = ROOT) {
  const out = new Set();
  const files = [
    ...fs.readdirSync(path.join(root, 'src/server')).filter((n) => n.endsWith('.js')).map((n) => path.join(root, 'src/server', n)),
    ...fs.readdirSync(path.join(root, 'src/server/routes')).map((n) => path.join(root, 'src/server/routes', n))
  ];
  for (const file of files) {
    for (const m of read(file).matchAll(/router\.(get|post|patch|put|delete)\(\s*'([^']+)'/g)) {
      out.add(`${m[1].toUpperCase()} ${m[2].replace(/:[A-Za-z]+/g, ':id')}`);
    }
  }
  return [...out];
}

/**
 * 解析 api('/api/a/' + id + '/run') 这类拼接，把动态段折成 :id。
 * 手动扫描而不是正则，是因为表达式里可能有括号和三元，容易把后面的代码吃进来。
 */
export function parseCallArg(src, start) {
  let i = start;
  let out = '';
  let lastDynamic = false;
  const skipSpace = () => {
    while (i < src.length && /\s/.test(src[i])) i++;
  };
  const readLiteral = () => {
    if (src[i] !== "'") return null;
    const end = src.indexOf("'", i + 1);
    if (end < 0) return null;
    const text = src.slice(i + 1, end);
    i = end + 1;
    return text;
  };
  skipSpace();
  const first = readLiteral();
  if (first === null) return '';
  out = first;
  for (;;) {
    skipSpace();
    if (src[i] !== '+') break;
    i++;
    skipSpace();
    const lit = readLiteral();
    if (lit !== null) {
      out += lit;
      lastDynamic = false;
      continue;
    }
    // 动态表达式：吃到这一层的下一个 + 或 ) 为止
    let depth = 0;
    let expr = '';
    while (i < src.length) {
      const ch = src[i];
      if (ch === "'" || ch === '"') {
        const q = ch;
        let j = i + 1;
        while (j < src.length && src[j] !== q) j += src[j] === '\\' ? 2 : 1;
        expr += src.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      if ('([{'.includes(ch)) depth++;
      if (')]}'.includes(ch)) {
        if (depth === 0) break;
        depth--;
      }
      if (ch === '+' && depth === 0) break;
      expr += ch;
      i++;
    }
    // 只做查询串的表达式（cat/sites + (force ? '?force=1' : '')）不构成路径段
    if (!/\?/.test(expr) && !lastDynamic) {
      out += ':id';
      lastDynamic = true;
    }
  }
  return out;
}

/** 前端所有 api() 调用，去掉查询串，动态段折成 :id。 */
export function frontendCalls(root = ROOT) {
  const js = appScript();
  const calls = [];
  for (const m of js.matchAll(/\bapi\(/g)) {
    const raw = parseCallArg(js, m.index + m[0].length);
    if (!raw.startsWith('/api/')) continue;
    const pathOnly = raw.split('?')[0].replace(/\/{2,}/g, '/').replace(/\/$/, '');
    calls.push(pathOnly.replace(/:[A-Za-z]+/g, ':id'));
  }
  return [...new Set(calls)];
}

export function isRouted(call, routes) {
  const target = call.replace(/\/$/, '');
  return routes.some((route) => {
    const p = route.split(' ')[1].replace(/:[A-Za-z]+/g, ':id').replace(/\/$/, '');
    const re = new RegExp('^' + p.replace(/:id/g, '[^/]+') + '$');
    return re.test(target);
  });
}

/** 页面 id ↔ 脚本引用；按钮是否都有落点；是否有重复 id。 */
export function checkDom(root = ROOT) {
  const html = read(path.join(root, 'src/server/admin/page.html'));
  const js = appScript();
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const idSet = new Set(ids);
  const refs = new Set(
    [...js.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)|getElementById\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1] || m[2])
  );
  return {
    missingIds: [...refs].filter((id) => !idSet.has(id)),
    orphanButtons: [...html.matchAll(/<button[^>]*id="([^"]+)"[^>]*>/g)]
      .map((m) => m[1])
      .filter((id) => !js.includes(id)),
    dup: ids.filter((id, idx) => ids.indexOf(id) !== idx),
    // 转义函数只剩一个名字：以前 esc / escapeHtml 两份，改名时漏一处就是运行时报错
    legacyEsc: [...js.matchAll(/[^A-Za-z0-9_$.]esc\(/g)].length,
    ids: idSet.size,
    refs: refs.size
  };
}

export function checkWiring(root = ROOT) {
  const calls = frontendCalls(root);
  const routes = backendRoutes(root);
  return { unrouted: calls.filter((c) => !isRouted(c, routes)), calls: calls.length, routes: routes.length };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const dom = checkDom();
  const wiring = checkWiring();
  const problems = [];
  if (dom.missingIds.length) problems.push(`脚本引用了页面上不存在的 id：${dom.missingIds.join(', ')}`);
  if (dom.orphanButtons.length) problems.push(`按钮没有落点（JS 里没出现）：${dom.orphanButtons.join(', ')}`);
  if (dom.dup.length) problems.push(`重复 id：${dom.dup.join(', ')}`);
  if (dom.legacyEsc) problems.push(`前端还有 ${dom.legacyEsc} 处 esc( 调用，统一改用 escHtml(`);
  if (wiring.unrouted.length) problems.push(`前端调用了不存在的接口：${wiring.unrouted.join(', ')}`);
  if (problems.length) {
    for (const p of problems) console.error('✗ ' + p);
    process.exit(1);
  }
  console.log(`✓ 界面接线正常：${dom.ids} 个 id / ${dom.refs} 处引用，${wiring.calls} 条接口调用对得上 ${wiring.routes} 条路由`);
}
