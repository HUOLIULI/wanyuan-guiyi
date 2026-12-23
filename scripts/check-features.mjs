#!/usr/bin/env node
/**
 * 功能主表门禁：features.json 里的每个功能/入口都必须有可核验的落点。
 *
 * 管理台没有构建步骤，功能表如果只靠人写，很快就会变成“写了但代码里没有”。
 * 这里做四件事：
 *   1. 计数、id、入口归属自洽（每个功能至少一条入口）
 *   2. 每条入口的 文件:行 真实存在，行号不越界
 *   3. 有后端路由的入口，路由必须真的注册过（查询串/动态段统一归一）
 *   4. 前端 111 条 api() 调用都能在入口表里找到承接
 *
 *   node scripts/check-features.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { backendRoutes, frontendCalls, isRouted } from './check-ui.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const FEATURES = path.join(ROOT, 'src/server/admin/features.json');
const read = (p) => fs.readFileSync(p, 'utf8');

export const VISIBILITIES = ['默认可见', '需展开或切换', '仅深链可达', '默认隐藏实际不可达'];

/** 统一 method+path：去查询串/hash、去尾斜杠，<id>/:id 都折成 :id。 */
export function routePath(route) {
  return String(route || '')
    .replace(/^[A-Z]+\s+/, '')
    .split('?')[0]
    .split('#')[0]
    .replace(/<[^>]+>/g, ':id')
    .replace(/:[A-Za-z][A-Za-z0-9_]*/g, ':id')
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '') || '';
}

export function entryFile(root, file) {
  if (!file) return null;
  if (file.startsWith('src/')) return path.join(root, file);
  if (file === 'page.html' || file === 'guide.html') return path.join(root, 'src/server/admin', file);
  if (file.endsWith('.js')) return path.join(root, 'src/server/admin/app', file);
  return path.join(root, 'src/server/admin', file);
}

/** 静态页面/模块入口不是后端路由，但仍要求文件存在。 */
function isStaticRoute(route) {
  const p = routePath(route);
  return p.startsWith('/app') || p.startsWith('/m') || p.startsWith('/guide') || p.startsWith('/t4') || p.startsWith('http');
}

export function checkFeatures(root = ROOT) {
  const data = JSON.parse(read(path.join(root, 'src/server/admin/features.json')));
  const features = Array.isArray(data.features) ? data.features : [];
  const entries = features.flatMap((f) => (f.entries || []).map((e) => ({ ...e, feature: f.id })));
  const problems = [];
  const visibility = Object.fromEntries(VISIBILITIES.map((v) => [v, 0]));
  const routes = backendRoutes(root);
  const calls = frontendCalls(root);

  if (!data.counts || data.counts.features !== features.length) {
    problems.push(`counts.features=${data.counts?.features}，实际 ${features.length}`);
  }
  if (!data.counts || data.counts.entries !== entries.length) {
    problems.push(`counts.entries=${data.counts?.entries}，实际 ${entries.length}`);
  }
  const action = entries.filter((e) => !e.auto).length;
  const auto = entries.filter((e) => e.auto).length;
  if (data.counts && data.counts.actionEntries !== action) problems.push(`counts.actionEntries=${data.counts.actionEntries}，实际 ${action}`);
  if (data.counts && data.counts.autoEntries !== auto) problems.push(`counts.autoEntries=${data.counts.autoEntries}，实际 ${auto}`);

  const fids = new Set();
  const eids = new Set();
  for (const f of features) {
    if (!f.id) problems.push('功能缺少 id');
    else if (fids.has(f.id)) problems.push(`功能 id 重复：${f.id}`);
    else fids.add(f.id);
    if (!Array.isArray(f.entries) || !f.entries.length) problems.push(`功能没有入口：${f.id}`);
  }

  for (const e of entries) {
    if (!VISIBILITIES.includes(e.visibility)) {
      problems.push(`入口可见性非法：${e.id || '(无 id)'} ${e.visibility || '(空)'}`);
    } else {
      visibility[e.visibility] += 1;
    }
    if (!e.id) problems.push('入口缺少 id');
    else if (eids.has(e.id)) problems.push(`入口 id 重复：${e.id}`);
    else eids.add(e.id);
    if (!e.label) problems.push(`入口缺少 label：${e.id}`);
    if (!e.handler) problems.push(`入口缺少 handler：${e.id}`);
    const file = entryFile(root, e.file);
    if (!file || !fs.existsSync(file)) {
      problems.push(`入口文件不存在：${e.id} ${e.file}`);
      continue;
    }
    const lines = read(file).split('\n').length;
    if (!Number.isInteger(e.line) || e.line < 1 || e.line > lines) {
      problems.push(`入口行号越界：${e.id} ${e.file}:${e.line}（文件 ${lines} 行）`);
    }
    if (e.route) {
      const p = routePath(e.route);
      if (!p) problems.push(`入口路由为空：${e.id}`);
      else if (!isStaticRoute(e.route) && !isRouted(p, routes)) {
        problems.push(`入口路由未注册：${e.id} ${e.route}`);
      }
    }
  }

  const missingCalls = calls.filter((c) => {
    const p = routePath(c);
    const entryRoutes = entries.filter((e) => e.route).map((e) => `GET ${routePath(e.route)}`);
    return !isStaticRoute(c) && !isRouted(p, entryRoutes);
  });
  for (const c of missingCalls) problems.push(`前端调用没有入口承接：${c}`);

  for (const v of VISIBILITIES) {
    if (data.counts?.visibility?.[v] !== visibility[v]) {
      problems.push(`counts.visibility.${v}=${data.counts?.visibility?.[v]}，实际 ${visibility[v]}`);
    }
  }

  return {
    features: features.length,
    entries: entries.length,
    actionEntries: action,
    autoEntries: auto,
    calls: calls.length,
    routes: routes.length,
    missingCalls,
    visibility,
    unreachable: visibility['默认隐藏实际不可达'],
    problems,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const r = checkFeatures();
  if (r.problems.length) {
    for (const p of r.problems) console.error('✗ ' + p);
    process.exit(1);
  }
  console.log(`✓ 功能主表正常：${r.features} 个功能 / ${r.entries} 条入口（${r.actionEntries} 操作 + ${r.autoEntries} 自动），${r.calls} 条前端调用全覆盖，${r.routes} 条后端路由`);
}
