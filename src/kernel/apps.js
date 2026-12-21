/**
 * 通用应用（apps）：把一个「原包 Node 项目」变成一个模块，不用为它写一行适配代码。
 *
 * 约定：
 *   apps/builtin/<id>/app.json   —— 随包带的项目，声明 dir 指向 vendor/projects/...
 *   apps/local/<项目>/           —— 用户自己丢进来的项目，有 app.json 读声明，
 *                                   没有就按 package.json 的 main / scripts.start 推断。
 *
 * 运行方式仍然是原包：不改源码、不打包，只注入 PORT / HOST 和 --require listen-shim.cjs。
 * 端口由主服务分配并强制收口，对外只有 7788 上的 /m/<id>/ 与 /__<id>/。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { MODULE_GROUPS } from '../core/taxonomy.js';

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const GROUP_IDS = new Set(MODULE_GROUPS.map((g) => g.id));

/** 目录名 → 合法模块 id：小写、字母开头、只留字母数字中划线。 */
export function toAppId(name = '') {
  let id = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!/^[a-z]/.test(id)) id = `app-${id || 'node'}`;
  return id.slice(0, 32);
}

/** 从 `npm start` 脚本里抠出入口文件和额外参数；认不出就返回空。 */
export function parseStartScript(script = '') {
  const text = String(script).trim();
  if (!text) return null;
  const m = text.match(/^(?:cross-env\s+(?:\S+=\S+\s+)*)?node\s+(?!--)(\S+)(.*)$/);
  if (!m) return null;
  const entry = m[1];
  const rest = m[2].trim();
  const args = rest ? rest.split(/\s+/).filter(Boolean) : [];
  return { entry, args };
}

/** 读 package.json；没有或坏掉都当「不是 Node 项目」。 */
async function readPackage(dir) {
  try {
    const text = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把一个应用目录归一成 manifest 的原始结构（kind=service）。
 * @param {string} dir 应用目录（app.json 所在目录）
 * @param {{origin?: string, raw?: object, pkg?: object}} [opts]
 */
export async function buildAppManifest(dir, opts = {}) {
  const appFile = path.join(dir, 'app.json');
  let app = opts.raw || null;
  if (!app && (await exists(appFile))) {
    try {
      app = JSON.parse(await fs.readFile(appFile, 'utf8'));
    } catch (err) {
      throw new Error(`app.json 不是合法 JSON：${err.message}`);
    }
  }
  app = app || {};
  const pkg = opts.pkg || (await readPackage(dir));
  const projectDir = path.resolve(dir, String(app.dir || '.'));
  const id = toAppId(app.id || (pkg && pkg.name) || path.basename(dir));
  if (!ID_RE.test(id)) throw new Error(`应用 id 不合法：${id}`);

  const script = parseStartScript(pkg?.scripts?.start || '');
  const entry = String(app.entry || script?.entry || pkg?.main || '')
    .trim()
    .replace(/^\.\//, '');
  // 原生二进制（Go/Rust 单文件）没有 Node 入口：声明 bin 即可，参数里用 {port} 取分配端口。
  const bin = String(app.bin || '').trim();
  if (!entry && !bin) throw new Error(`应用 ${id} 找不到入口：写 app.json 的 entry 或 bin，或在 package.json 里给 main/scripts.start`);

  const alias = String(app.alias || `/__${id}`).replace(/\/$/, '');
  const outlets = Array.isArray(app.outlets) ? app.outlets : [];
  if (!outlets.length && app.webEntry) {
    outlets.push({ label: '网页版', path: String(app.webEntry), desc: '原项目自带的网页界面' });
  }

  return {
    id,
    name: String(app.name || pkg?.description || pkg?.name || id),
    parent: 'suite',
    kind: 'service',
    group: GROUP_IDS.has(String(app.group || '')) ? String(app.group) : 'service',
    order: Number(app.order) || 500,
    version: String(app.version || pkg?.version || '1.0.0'),
    // app.json 优先；没写就吃 package.json 的 repository 字段
    repo: app.repo || app.repository || pkg?.repository || null,
    desc: String(app.desc || `外部 Node 应用（${path.relative(process.cwd(), projectDir) || '.'}），原包启动、端口收口到 7788`),
    tags: Array.isArray(app.tags) ? app.tags.map(String) : ['外部应用'],
    channel: app.channel === 'adult' ? 'adult' : 'pure',
    autoEnable: app.autostart !== false,
    bridgeRewrite: Boolean(app.bridgeRewrite),
    bridgeRoots: Array.isArray(app.bridgeRoots) ? app.bridgeRoots.map(String).filter(Boolean) : [],
    infoRoot: app.infoRoot !== false,
    webAlias: app.web === false ? '' : alias,
    webEntry: String(app.webEntry || ''),
    apiIndex: Array.isArray(app.apiIndex) ? app.apiIndex : [],
    outlets,
    service: {
      // dir 相对 app.json 自己解析：内置应用指向 vendor/projects，用户应用通常就是 '.'
      cwd: path.relative(dir, projectDir) || '.',
      entry,
      bin,
      args: Array.isArray(app.args) ? app.args.map(String) : script?.args || [],
      env: app.env && typeof app.env === 'object' ? app.env : {},
      port: 0,
      host: '127.0.0.1',
      healthPath: String(app.healthPath ?? '/'),
      startMs: Number(app.startMs) || 40_000,
      restartLimit: Number(app.restartLimit) || 3,
      requireDeps: Array.isArray(app.requireDeps) ? app.requireDeps.map(String) : [],
      requireArch: Array.isArray(app.requireArch) ? app.requireArch.map(String) : [],
      requireBins: (function () {
        const list = Array.isArray(app.requireBins) ? app.requireBins.map(String) : [];
        // bin 本身就是可执行体；不显式写 requireBins 也要预检，否则报错只剩 spawn EACCES/ENOENT。
        if (bin && !list.includes(bin)) list.unshift(bin);
        return list;
      })(),
      seedFiles: app.seedFiles && typeof app.seedFiles === 'object' ? app.seedFiles : null,
      sources: Array.isArray(app.sources) ? app.sources : [],
      // 子服务自己暴露一份 TVBox/T4 配置（子服务自带的 /config）：启动后按纯净/圣人分流并入源表，
      // 不用把 100 多个源的 api 一条条写进清单。
      sourceExport: app.sourceExport && typeof app.sourceExport === 'object'
        ? { path: String(app.sourceExport.path || ''), timeout: Number(app.sourceExport.timeout) || 20_000 }
        : null,
      // 原包不改代码也能收口：启动时 --require 一个劫持 listen 的 shim
      shim: app.shim !== false,
      // 有的项目把「自己的完整前缀」写死在路由里（go-music-dl 的 /m/musicbox/...）。
      // 这时转发到上游要保留 /m/<id>，不能剥掉。
      keepPrefix: Boolean(app.keepPrefix),
      // 给子服务注入固定请求头（如 hongguo 的 Bearer），只由模块声明，不接受外部传入
      headers: app.headers && typeof app.headers === 'object' ? app.headers : {},
      rewriteUrls: Boolean(app.rewriteUrls),
      rewriteManifest: Boolean(app.rewriteManifest)
    }
  };
}

/** 目录是不是一个可托管的 Node 应用（有 app.json，或有 package.json + 入口）。 */
export async function looksLikeApp(dir) {
  if (await exists(path.join(dir, 'app.json'))) return true;
  const pkg = await readPackage(dir);
  if (!pkg) return false;
  const script = parseStartScript(pkg.scripts?.start || '');
  return Boolean(pkg.main || script);
}
