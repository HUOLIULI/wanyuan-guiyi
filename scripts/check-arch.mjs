#!/usr/bin/env node
/**
 * 架构检查：模块化不是「文件夹看着整齐」，而是「依赖方向不能反」。
 *
 * 三层从下往上：
 *   core（数据与执行内核）→ kernel（模块系统）→ server（HTTP 与管理台）
 * 旁路：adapters 只能被 core 的网关驱动；repo / repair / ai / iptv / catvod 是能力包，谁也不许反向依赖 server。
 *
 * 这条规则的价值：以后想「在 registry 里顺手调一下服务层」时，脚本会当场拦住，
 * 而不是等到某天想把源表单独拆出去，发现它已经把整个 HTTP 层缠在身上。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

/** 每一层禁用的目标；allow 是明确写下来的例外。 */
export const RULES = {
  core: { forbid: ['server', 'kernel', 'modules', 'repo', 'ai', 'iptv', 'catvod', 'automation', 'repair'] },
  // catvod 适配器本身要包住 catvod/host：这是唯一一条已知的 adapters → catvod 例外，
  // 记入架构债清单，阶段5 再评估是否改成注入，不在本次重构。
  adapters: { forbid: ['server', 'kernel', 'modules', 'repo', 'ai', 'iptv', 'catvod', 'automation', 'repair'], allow: ['adapters/catvod/index.js -> catvod'] },
  kernel: { forbid: ['server', 'modules', 'adapters'], allow: [] },
  repo: { forbid: ['server', 'kernel', 'modules', 'automation'] },
  repair: { forbid: ['server', 'modules'] },
  // JX 解析是能力包：可以驱动适配器/内核工具，但不能反向依赖 HTTP 层。
  jx: { forbid: ['server', 'kernel', 'modules', 'repo', 'ai', 'iptv', 'catvod', 'automation', 'repair'] },
  // AI 是能力包：可驱动适配器与 repo 探针，但不能反向依赖 HTTP/模块宿主。
  ai: { forbid: ['server', 'kernel', 'modules', 'catvod', 'endpoints', 'iptv', 'automation', 'repair'] },
  // 三个源类型能力包只认 core；server 负责把它们挂到 HTTP 上，方向不能反。
  catvod: { forbid: ['server', 'kernel', 'modules', 'adapters', 'repo', 'ai', 'endpoints', 'iptv', 'automation', 'repair'] },
  endpoints: { forbid: ['server', 'kernel', 'modules', 'adapters', 'repo', 'ai', 'catvod', 'iptv', 'automation', 'repair'] },
  iptv: { forbid: ['server', 'kernel', 'modules', 'adapters', 'repo', 'ai', 'catvod', 'endpoints', 'automation', 'repair'] },
  // 电台是独立能力包：只允许依赖 core 与同层的 IPTV 探测纯函数（复用 HLS/SSRF 判定），
  // 不得反向依赖 HTTP 层、源仓库、AI/猫源/自动化。radio 的频道存储独立于 iptv/store。
  radio: { forbid: ['server', 'kernel', 'modules', 'adapters', 'repo', 'ai', 'catvod', 'endpoints', 'automation', 'repair'] },
  automation: { forbid: [] },
  server: { forbid: [] },
  modules: { forbid: ['server'] }
};

/** 唯一允许的跨层边：网关要驱动适配器，这是它的职责，不是偷懒。 */
const ALLOWED_EDGES = new Set(['core/gateway.js -> adapters']);

/**
 * 已裁决「不重构、只钉住」的反向依赖上限。
 * ai ↔ repo 是能力包之间的历史环：ai 侧 5 条 import 探针，repo 侧 2 条 import 诊断/归因。
 * 阶段 5 裁决保留现状（拆包成本高于收益），但 repo → ai 不许再增加，否则门禁红。
 */
export const REVERSE_EDGE_LIMITS = { 'repo -> ai': 2 };


function listJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, item.name);
    if (item.isDirectory()) out.push(...listJs(p));
    else if (item.name.endsWith('.js')) out.push(p);
  }
  return out;
}


/**
 * 去掉注释但保留字符串内容与换行。
 *
 * 引用检查不能直接对原文跑正则：`src/jx/runtime.js` 里有一句注释示例
 * `$.require('./_lib.request.js')`，照原文扫会把注释当真实依赖。
 */
function stripComments(text) {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < text.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 字符串字面量的区间；stripComments 保持原长度，所以区间可直接用于原文/去注释文本。 */
function stringRanges(text) {
  const ranges = [];
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) {
        ranges.push([start, i + 1]);
        quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      start = i;
    }
  }
  return ranges;
}

function inRanges(index, ranges) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

const REFERENCE_PATTERNS = [
  // import x from './a.js' / import { x } from "./a.js" / import './a.js'
  /(?:^|[^\w$.])import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g,
  // require('./a.js')
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  // import('./a.js')
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g
];

function resolveLocalSpecifier(file, spec) {
  const base = path.resolve(path.dirname(file), spec);
  const candidates = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.json`,
    path.join(base, 'index.js'),
    path.join(base, 'index.mjs'),
    path.join(base, 'index.cjs'),
    path.join(base, 'index.json')
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* 继续试下一种扩展名 */
    }
  }
  return '';
}

/**
 * 本地引用存在性：所有相对 import/require 的目标必须真实存在。
 *
 * 只查相对路径；包名交给 npm 解析，不在这里冒充模块解析器。
 * 覆盖静态 import、副作用 import、require、动态 import，并先剥注释。
 */
export function checkLocalImports(root = ROOT) {
  const missing = [];
  let checked = 0;
  const seen = new Set();
  const bases = [path.join(root, 'src'), path.join(root, 'scripts'), path.join(root, 'test')];
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    for (const file of listJs(base)) {
      const text = stripComments(fs.readFileSync(file, 'utf8'));
      const strings = stringRanges(text);
      const specs = new Set();
      for (const pattern of REFERENCE_PATTERNS) {
        for (const m of text.matchAll(pattern)) {
          // 跳过测试夹具/示例字符串里的 “import './x'”：它不是真实依赖。
          const keyword = m[0].search(/\b(?:import|require)\b/);
          if (keyword >= 0 && inRanges(m.index + keyword, strings)) continue;
          specs.add(m[1]);
        }
      }
      for (const spec of specs) {
        if (!spec.startsWith('.')) continue;
        if (seen.has(`${file}\0${spec}`)) continue;
        seen.add(`${file}\0${spec}`);
        checked += 1;
        if (!resolveLocalSpecifier(file, spec)) {
          missing.push({
            file: path.relative(root, file).split(path.sep).join('/'),
            specifier: spec,
            resolved: path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep).join('/')
          });
        }
      }
    }
  }
  return { checked, missing };
}

/** 扫一遍 import，找出跨层且违反方向的边。 */
export function checkArchitecture(root = ROOT) {
  const src = path.join(root, 'src');
  const local = checkLocalImports(root);
  const violations = [];
  const reverseEdges = {};
  let edges = 0;
  for (const [area, rule] of Object.entries(RULES)) {
    for (const file of listJs(path.join(src, area))) {
      const relFile = path.relative(src, file).split(path.sep).join('/');
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/from\s+'(\.[^']+)'/g)) {
        const target = path.resolve(path.dirname(file), m[1]);
        const rel = path.relative(src, target).split(path.sep).join('/');
        const areaOfTarget = rel.split('/')[0];
        if (!Object.hasOwn(RULES, areaOfTarget)) continue;
        edges += 1;
        const edge = `${relFile} -> ${areaOfTarget}`;
        const areaPair = `${area} -> ${areaOfTarget}`;
        if (Object.hasOwn(REVERSE_EDGE_LIMITS, areaPair) && areaOfTarget !== area) {
          reverseEdges[areaPair] = (reverseEdges[areaPair] || 0) + 1;
        }
        if (ALLOWED_EDGES.has(edge)) continue;
        if ((rule.allow || []).includes(edge)) continue;
        if (areaOfTarget === area) continue;
        if (rule.forbid.includes(areaOfTarget)) {
          violations.push({ file: relFile, imports: m[1], target: areaOfTarget, reason: `${area} 不允许依赖 ${areaOfTarget}` });
        }
      }
    }
  }
  for (const [pair, limit] of Object.entries(REVERSE_EDGE_LIMITS)) {
    const count = reverseEdges[pair] || 0;
    if (count > limit) {
      const [from, to] = pair.split(' -> ');
      violations.push({
        file: `${from}/`,
        imports: `(${count} 条 import)`,
        target: to,
        reason: `反向边 ${pair} 共 ${count} 条，超过已裁决上限 ${limit}`
      });
    }
  }
  return { violations, edges, reverseEdges, checked: Object.keys(RULES).length, localImports: local.checked, missingImports: local.missing };
}

/** 模块清单体检：一个模块没清单就不该出现在目录里；清单缺字段在启动时才发现太晚。 */
export function checkModules(root = ROOT) {
  const problems = [];
  const bases = [path.join(root, 'src/modules'), path.join(root, 'src/modules/builtin')];
  const seen = new Map();
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base)) {
      const manifest = path.join(base, name, 'manifest.json');
      if (!fs.existsSync(manifest)) continue;
      let data;
      try {
        data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      } catch (err) {
        problems.push({ module: name, problem: `manifest.json 不是合法 JSON：${err.message}` });
        continue;
      }
      for (const key of ['id', 'name', 'kind', 'version']) {
        if (!data[key]) problems.push({ module: name, problem: `清单缺少 ${key}` });
      }
      if (data.kind && !['native', 'service', 'binary'].includes(data.kind)) {
        problems.push({ module: name, problem: `kind 只能是 native/service/binary，收到「${data.kind}」` });
      }
      if (data.id && data.id !== name) problems.push({ module: name, problem: `清单 id（${data.id}）与目录名不一致` });
      if (seen.has(name)) problems.push({ module: name, problem: `同一 id 出现在 ${seen.get(name)} 与 ${base}` });
      seen.set(name, base);
    }
  }
  // 通用应用（apps/builtin）：一份 app.json 就是一个模块，同样要能指出哪里写坏了
  const appBase = path.join(root, 'apps/builtin');
  if (fs.existsSync(appBase)) {
    for (const name of fs.readdirSync(appBase)) {
      const file = path.join(appBase, name, 'app.json');
      if (!fs.existsSync(file)) continue;
      let app;
      try {
        app = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        problems.push({ module: name, problem: `app.json 不是合法 JSON：${err.message}` });
        continue;
      }
      for (const key of ['id', 'name']) {
        if (!app[key]) problems.push({ module: name, problem: `app.json 缺少 ${key}` });
      }
      if (!app.entry && !app.bin) problems.push({ module: name, problem: 'app.json 缺少 entry 或 bin' });
      if (app.id && app.id !== name) problems.push({ module: name, problem: `app.json id（${app.id}）与目录名不一致` });
      const projectDir = path.resolve(path.dirname(file), app.dir || '.');
      if (!fs.existsSync(projectDir)) problems.push({ module: name, problem: `项目目录不存在：${app.dir || '.'}` });
      else if (app.entry && !fs.existsSync(path.resolve(projectDir, app.entry))) {
        problems.push({ module: name, problem: `入口不存在：${app.entry}` });
      } else if (app.bin && !fs.existsSync(path.resolve(projectDir, app.bin))) {
        problems.push({ module: name, problem: `可执行体不存在：${app.bin}` });
      }
      if (seen.has(name)) problems.push({ module: name, problem: `同一 id 同时出现在 ${seen.get(name)} 与 ${appBase}` });
      seen.set(name, appBase);
    }
  }
  return { modules: [...seen.keys()].sort(), problems };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const arch = checkArchitecture();
  const mods = checkModules();
  if (arch.violations.length) {
    console.error('✗ 依赖方向违规：');
    for (const v of arch.violations) console.error(`  ${v.file} → ${v.imports}（${v.reason}）`);
  }
  if (arch.missingImports.length) {
    console.error('✗ 本地引用目标不存在：');
    for (const m of arch.missingImports) console.error(`  ${m.file} → ${m.specifier}（解析为 ${m.resolved}）`);
  }
  if (mods.problems.length) {
    console.error('✗ 模块清单问题：');
    for (const p of mods.problems) console.error(`  ${p.module}: ${p.problem}`);
  }
  if (!arch.violations.length && !arch.missingImports.length && !mods.problems.length) {
    console.log(`✓ 架构检查通过：${arch.edges} 条跨层 import，${arch.localImports} 条本地引用全部存在，${mods.modules.length} 个模块清单正常`);
  } else {
    process.exit(1);
  }
}
