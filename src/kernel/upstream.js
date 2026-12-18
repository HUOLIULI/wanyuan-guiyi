/**
 * 模块上游更新器。
 *
 * 目标不是「把 vendor 目录整包覆盖」——那会把手机端补丁、用户配置和原生模块一起冲掉。
 * 这里用三方对比：
 *   baseline = 上次绑定/更新时的上游文件哈希
 *   local    = 模块目录现在的文件哈希
 *   incoming = 上游新提交的文件哈希
 *
 * 规则只有一条：**本地改过的文件永远不覆盖**。
 *   local === baseline        → 上游变了就替换
 *   local !== baseline        → 保留本地，记为冲突
 *   baseline 没有、本地有     → 保留本地
 * 这样自动更新只会动「用户没碰过的上游文件」，升级失败也能按备份回滚。
 *
 * 数据库/缓存/日志/node_modules/.env 不进对比；它们不属于上游代码。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeJsonAtomic } from '../core/atomic.js';
import { repoLabel, repoWebUrl } from './repo.js';

const execFileAsync = promisify(execFile);
const MAX_FILE = 64 * 1024 * 1024;
const STATE_VERSION = 1;

function token() {
  return process.env.WANYUAN_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

function authHeaders() {
  const t = token();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

async function fetchWithTimeout(url, options = {}, ms = 25_000) {
  const signal = AbortSignal.timeout(ms);
  return fetch(url, { ...options, signal, redirect: 'follow' });
}

function shortSha(sha) {
  return String(sha || '').slice(0, 12);
}

/** 本地相对上游基线的改动数：本地改动 + 本地新增。上游有、本地没有的裁剪文件不算本地改动。 */
function localDiffCount(local = {}, baseline = {}) {
  let n = 0;
  for (const key of Object.keys(local)) if (local[key] !== baseline[key]) n += 1;
  return n;
}

/** 模块实际代码根：apps/* 的 app.json 在外层，service.cwd 才指向 vendor/projects。 */
function moduleRoot(mod) {
  return mod?.manifest?.service?.cwd || mod?.manifest?.dir || '';
}

async function assertRoot(mod) {
  const root = moduleRoot(mod);
  const st = await fs.stat(root).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`模块代码目录不存在：${root || '未声明'}`);
  return root;
}

/**
 * 只解析 GitHub 的 codeload tar.gz。自己解而不调用系统 tar：
 * Android/Termux 的精简环境不保证有 tar，而更新器本身不能依赖外部命令。
 */
export async function extractTarGz(buffer, dest, { stripFirst = true } = {}) {
  const tar = zlib.gunzipSync(buffer);
  let offset = 0;
  let pax = {};
  const writes = [];

  const readString = (buf, start, len) => {
    const slice = buf.subarray(start, start + len);
    const end = slice.indexOf(0);
    return slice.subarray(0, end < 0 ? slice.length : end).toString('utf8');
  };
  const readOctal = (buf, start, len) => {
    const text = readString(buf, start, len).trim();
    if (!text) return 0;
    const n = parseInt(text, 8);
    return Number.isFinite(n) ? n : 0;
  };
  const safeJoin = (root, rel) => {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean || clean.startsWith('/') || clean.split('/').some((p) => p === '..')) return '';
    const out = path.resolve(root, clean);
    return out.startsWith(path.resolve(root) + path.sep) || out === path.resolve(root) ? out : '';
  };

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    const mode = readOctal(header, 100, 8);
    const type = String.fromCharCode(header[156] || 48);
    const bodyStart = offset + 512;
    const body = tar.subarray(bodyStart, bodyStart + size);
    offset = bodyStart + Math.ceil(size / 512) * 512;

    if (type === 'x' || type === 'g') {
      pax = {};
      let at = 0;
      while (at < body.length) {
        const space = body.indexOf(32, at);
        if (space < 0) break;
        const len = Number(body.subarray(at, space).toString('ascii'));
        if (!Number.isFinite(len) || len <= 0) break;
        const record = body.subarray(space + 1, at + len).toString('utf8').replace(/\n$/, '');
        const eq = record.indexOf('=');
        if (eq > 0) pax[record.slice(0, eq)] = record.slice(eq + 1);
        at += len;
      }
      continue;
    }

    let rel = pax.path || (prefix ? `${prefix}/${name}` : name);
    pax = {};
    if (stripFirst) {
      const parts = rel.replace(/\\/g, '/').split('/');
      parts.shift();
      rel = parts.join('/');
    }
    if (!rel) continue;

    if (type === '5') {
      const dir = safeJoin(dest, rel);
      if (dir) writes.push({ type: 'dir', file: dir });
      continue;
    }
    // 符号链接/硬链接不落盘：更新只应产生普通文件，避免把模块目录链到仓库外。
    if (type !== '0' && type !== '\0' && type !== '7') continue;
    if (size > MAX_FILE) throw new Error(`上游文件过大：${rel} (${size} bytes)`);
    const file = safeJoin(dest, rel);
    if (!file) throw new Error(`上游包包含不安全路径：${rel}`);
    writes.push({ type: 'file', file, body, mode });
  }

  for (const w of writes) {
    if (w.type === 'dir') {
      await fs.mkdir(w.file, { recursive: true });
      continue;
    }
    await fs.mkdir(path.dirname(w.file), { recursive: true });
    await fs.writeFile(w.file, w.body);
    if (w.mode & 0o111) await fs.chmod(w.file, 0o755).catch(() => {});
  }
  return writes.length;
}

export function isIgnored(rel, ignore = []) {
  const clean = String(rel || '').replace(/\\/g, '/');
  for (const rule of ignore) {
    if (!rule) continue;
    if (rule.includes('*')) {
      const re = new RegExp(`^${rule.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      if (re.test(clean)) return true;
      continue;
    }
    if (clean === rule || clean.startsWith(rule + '/')) return true;
  }
  return false;
}

export async function hashTree(root, { ignore = [] } = {}) {
  const out = {};
  async function walk(rel = '') {
    let entries;
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      const child = rel ? `${rel}/${ent.name}` : ent.name;
      if (isIgnored(child, ignore)) continue;
      const abs = path.join(root, child);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        await walk(child);
        continue;
      }
      if (!ent.isFile()) continue;
      const stat = await fs.lstat(abs);
      if (stat.size > MAX_FILE) continue;
      const hash = crypto.createHash('sha256');
      hash.update(await fs.readFile(abs));
      out[child] = hash.digest('hex');
    }
  }
  await walk();
  return out;
}


async function hashOne(abs) {
  const st = await fs.lstat(abs).catch(() => null);
  if (!st?.isFile() || st.size > MAX_FILE) return '';
  const hash = crypto.createHash('sha256');
  hash.update(await fs.readFile(abs));
  return hash.digest('hex');
}

/**
 * 把仓库里的几个子路径映射成模块内的相对路径。
 * paths 为空时就是整个 root，保持旧模块的行为不变。
 */
export async function hashMappedTree(root, paths = [], { ignore = [] } = {}) {
  if (!Array.isArray(paths) || !paths.length) return hashTree(root, { ignore });
  const out = {};
  for (const p of paths) {
    const from = path.resolve(root, p.from);
    const base = path.resolve(root);
    if (!from.startsWith(base + path.sep) && from !== base) throw new Error(`上游路径越界：${p.from}`);
    const st = await fs.lstat(from).catch(() => null);
    if (!st) throw new Error(`上游路径不存在：${p.from}`);
    if (st.isDirectory()) {
      const tree = await hashTree(from, { ignore });
      for (const [rel, hash] of Object.entries(tree)) {
        const key = `${p.to}/${rel}`.replace(/\/+/g, '/');
        if (out[key] && out[key] !== hash) throw new Error(`上游路径映射冲突：${key}`);
        out[key] = hash;
      }
      continue;
    }
    if (!st.isFile()) continue;
    const hash = await hashOne(from);
    if (hash) out[p.to] = hash;
  }
  return out;
}


/** 把虚拟路径（模块内相对路径）还原成上游解包目录里的真实文件。 */
async function sourceFile(root, repo, rel) {
  const key = String(rel || '').replace(/\\/g, '/');
  for (const p of repo.paths || []) {
    if (key === p.to) {
      const abs = path.join(root, p.from);
      const st = await fs.lstat(abs).catch(() => null);
      if (st?.isFile()) return abs;
    } else if (key.startsWith(p.to + '/')) {
      return path.join(root, p.from, key.slice(p.to.length + 1));
    }
  }
  return path.join(root, key);
}

/** 模块本地参与对比的那一块：paths 有值时只哈希映射目标，不碰服务代码。 */
async function hashModule(mod, repo) {
  const root = await assertRoot(mod);
  if (!repo.paths?.length) return hashTree(root, { ignore: repo.ignore });
  return hashMappedTree(root, repo.paths.map((p) => ({ from: p.to, to: p.to })), { ignore: repo.ignore });
}

/**
 * 源库镜像：以 incoming 为准。
 * 本地手改会被覆盖（调用方先备份），但上游没提供的本地新增文件会保留。
 */
export function planMirrorUpdate({ baseline = {}, local = {}, incoming = {} } = {}) {
  const add = [];
  const update = [];
  const del = [];
  for (const rel of Object.keys(incoming).sort()) {
    if (!local[rel]) add.push(rel);
    else if (local[rel] !== incoming[rel]) update.push(rel);
  }
  for (const rel of Object.keys(baseline).sort()) {
    if (!incoming[rel] && local[rel]) del.push(rel);
  }
  return { add, update, delete: del, conflict: [], unchanged: Object.keys(incoming).length - add.length - update.length };
}

/**
 * 纯函数：给一份「基线 / 本地 / 上游」哈希表，算这次能安全做哪些动作。
 * @returns {{add:string[],update:string[],delete:string[],conflict:{path:string,reason:string}[],unchanged:number}}
 */
export function planTreeUpdate({ baseline = {}, local = {}, incoming = {} } = {}) {
  const add = [];
  const update = [];
  const del = [];
  const conflict = [];
  const paths = new Set([...Object.keys(incoming), ...Object.keys(baseline)]);
  let unchanged = 0;
  for (const rel of [...paths].sort()) {
    const b = baseline[rel];
    const l = local[rel];
    const n = incoming[rel];
    if (n && !l) {
      // 本地没这个文件：如果基线也没有，就是上游新增；如果基线有，说明用户删过，不要塞回来。
      if (!b) add.push(rel);
      else conflict.push({ path: rel, reason: '本地已删除，上游仍存在' });
      continue;
    }
    if (!n) {
      if (l && l === b) del.push(rel);
      else if (l) conflict.push({ path: rel, reason: '上游已删除，本地有改动' });
      continue;
    }
    if (l === n) {
      unchanged += 1;
      continue;
    }
    if (l === b) {
      update.push(rel);
      continue;
    }
    if (n === b) {
      unchanged += 1;
      continue;
    }
    conflict.push({ path: rel, reason: '本地与上游都改过' });
  }
  return { add, update, delete: del, conflict, unchanged };
}

function parseRepoCommit(payload) {
  return {
    sha: payload.sha,
    message: String(payload.commit?.message || '').split('\n')[0],
    date: payload.commit?.committer?.date || payload.commit?.author?.date || '',
    url: payload.html_url || ''
  };
}

export class UpstreamManager {
  constructor({ host, dataRoot, logger = null, fetchImpl = null } = {}) {
    this.host = host;
    this.dataRoot = dataRoot;
    this.logger = logger || host?.logger;
    this.fetchImpl = fetchImpl;
    this.states = new Map();
    this.busy = new Set();
    this.timer = null;
  }

  stateFile(id) {
    return path.join(this.dataRoot, id, 'upstream.json');
  }

  async load() {
    for (const mod of this.host?.modules?.values?.() || []) {
      if (!mod.manifest.repo) continue;
      try {
        const raw = JSON.parse(await fs.readFile(this.stateFile(mod.id), 'utf8'));
        if (raw && typeof raw === 'object') this.states.set(mod.id, raw);
      } catch (err) {
        if (err.code !== 'ENOENT') this.logger?.warn('模块上游状态读取失败', { module: mod.id, err: err.message });
      }
    }
    return this;
  }

  #module(id) {
    const mod = this.host?.get?.(id);
    if (!mod) throw new Error(`模块不存在：${id}`);
    if (!mod.manifest.repo) throw new Error(`模块 ${mod.name} 没有绑定上游仓库`);
    return mod;
  }

  summary(id) {
    const mod = this.host?.get?.(id);
    const repo = mod?.manifest.repo;
    if (!repo) return null;
    const st = this.states.get(id) || {};
    const latest = st.latest || null;
    const localDiff = Number(st.localDiff) || 0;
    let status = 'unbound';
    if (st.error) status = 'error';
    else if (repo.kind === 'data') status = latest?.sha ? 'tracking' : 'unbound';
    else if (st.baselineCommit) {
      if (latest?.sha && latest.sha !== st.baselineCommit) status = 'behind';
      else if (repo.mirror && !st.alignedAt && localDiff > 0) status = 'behind';
      else if (localDiff > 0) status = 'modified';
      else status = 'current';
    } else if (latest?.sha) status = 'unbound';
    return {
      configured: true,
      label: repoLabel(repo),
      url: repo.url,
      webUrl: repoWebUrl(repo),
      provider: repo.provider,
      branch: repo.branch,
      subdir: repo.subdir || (repo.paths || []).map((p) => p.from).join(' · '),
      paths: repo.paths || [],
      mirror: Boolean(repo.mirror),
      kind: repo.kind,
      autoCheck: repo.autoCheck,
      autoApply: st.autoApply ?? repo.autoApply,
      status,
      baselineCommit: st.baselineCommit || '',
      baselineShort: shortSha(st.baselineCommit),
      localDiff,
      latest,
      latestShort: shortSha(latest?.sha),
      checkedAt: st.checkedAt || '',
      boundAt: st.boundAt || '',
      lastUpdateAt: st.lastUpdateAt || '',
      conflicts: Array.isArray(st.conflicts) ? st.conflicts.slice(0, 20) : [],
      conflictCount: Array.isArray(st.conflicts) ? st.conflicts.length : 0,
      applied: st.applied || 0,
      needsInstall: Boolean(st.needsInstall),
      error: st.error || ''
    };
  }

  async #save(id, state) {
    this.states.set(id, state);
    await fs.mkdir(path.dirname(this.stateFile(id)), { recursive: true });
    await writeJsonAtomic(this.stateFile(id), state);
  }

  async #latest(repo) {
    if (repo.provider !== 'github') throw new Error(`目前只支持 GitHub 上游：${repo.url}`);
    const url = `https://api.github.com/repos/${repo.owner}/${repo.repo}/commits/${encodeURIComponent(repo.branch)}`;
    try {
      const res = await fetchWithTimeout(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'wanyuan-module-updater',
          ...authHeaders()
        }
      });
      if (!res.ok) throw new Error(`GitHub API ${res.status}`);
      return parseRepoCommit(await res.json());
    } catch (err) {
      // API 限流时退回 git ls-remote：拿不到提交说明，但至少能判断有没有新提交。
      try {
        const { stdout } = await execFileAsync('git', ['ls-remote', `${repo.url}.git`, `refs/heads/${repo.branch}`], {
          timeout: 20_000,
          maxBuffer: 1024 * 1024
        });
        const sha = String(stdout || '').trim().split(/\s+/)[0];
        if (!sha) throw new Error('没有匹配的分支');
        return { sha, message: '', date: '', url: repoWebUrl(repo, sha) };
      } catch {
        throw new Error(`检查上游失败：${err.message}`);
      }
    }
  }

  async #download(repo, sha) {
    if (!/^[0-9a-f]{7,40}$/i.test(String(sha))) throw new Error(`上游提交号不合法：${sha}`);
    const url = `https://codeload.github.com/${repo.owner}/${repo.repo}/tar.gz/${sha}`;
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': 'wanyuan-module-updater', ...authHeaders() }
    }, 60_000);
    if (!res.ok) throw new Error(`下载上游压缩包失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-upstream-'));
    try {
      await extractTarGz(buf, tmp, { stripFirst: true });
      const root = repo.subdir ? path.join(tmp, repo.subdir) : tmp;
      const st = await fs.stat(root);
      if (!st.isDirectory()) throw new Error(`上游子目录不存在：${repo.subdir}`);
      return { root, tmp, tree: await hashMappedTree(root, repo.paths, { ignore: repo.ignore }) };
    } catch (err) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async check(id) {
    if (this.busy.has(id)) return this.summary(id);
    this.busy.add(id);
    try {
      const mod = this.#module(id);
      const repo = mod.manifest.repo;
      const latest = await this.#latest(repo);
      const state = {
        version: STATE_VERSION,
        url: repo.url,
        branch: repo.branch,
        subdir: repo.subdir,
        ...(this.states.get(id) || {}),
        latest,
        checkedAt: new Date().toISOString(),
        error: ''
      };
      // 第一次绑定：以当前上游为基线，不覆盖本地文件。之后只有上游新增的改动才会落地。
      if (repo.kind === 'code' && !state.baselineCommit) {
        await assertRoot(mod);
        const pack = await this.#download(repo, latest.sha);
        try {
          const local = await hashModule(mod, repo);
          state.baseline = pack.tree;
          state.baselineCommit = latest.sha;
          state.boundAt = new Date().toISOString();
          // 不假设本地与上游一致：本地补丁/旧快照都算「本地改动」，只做展示，不覆盖。
          state.localDiff = localDiffCount(local, pack.tree);
          // 源库镜像第一次检查时，如果本地还是旧快照，保持「可更新」状态；
          // 只有本地本来就和上游一致，才标记已对齐。
          if (repo.mirror && state.localDiff === 0) state.alignedAt = new Date().toISOString();
        } finally {
          await fs.rm(pack.tmp, { recursive: true, force: true }).catch(() => {});
        }
      } else if (repo.kind === 'code' && state.baselineCommit) {
        // 基线已存在：顺手重算本地改动数，管理台不用等下一次更新才刷新。
        const local = await hashModule(mod, repo);
        state.localDiff = localDiffCount(local, state.baseline || {});
      }
      await this.#save(id, state);
      return this.summary(id);
    } catch (err) {
      const prev = this.states.get(id) || {};
      await this.#save(id, {
        version: STATE_VERSION,
        ...prev,
        checkedAt: new Date().toISOString(),
        error: err.message
      }).catch(() => {});
      throw err;
    } finally {
      this.busy.delete(id);
    }
  }

  async setAuto(id, enabled) {
    const mod = this.#module(id);
    mod.manifest.repo.autoApply = Boolean(enabled);
    const state = { ...(this.states.get(id) || {}), autoApply: Boolean(enabled), updatedAt: new Date().toISOString() };
    await this.#save(id, state);
    return this.summary(id);
  }

  async update(id, { force = false, auto = false } = {}) {
    if (this.busy.has(id)) throw new Error(`模块 ${id} 正在检查/更新，稍后再试`);
    this.busy.add(id);
    let mod;
    let wasEnabled = false;
    let backupDir = '';
    let appliedPaths = [];
    try {
      mod = this.#module(id);
      const repo = mod.manifest.repo;
      if (repo.kind !== 'code') throw new Error(`模块 ${mod.name} 的上游只用于查看动态，不能覆盖代码`);
      const latest = await this.#latest(repo);
      const state = this.states.get(id) || {};
      if (!state.baselineCommit) {
        this.busy.delete(id);
        await this.check(id);
        return { ...this.summary(id), result: { bound: true, applied: 0, message: '首次绑定完成，未覆盖本地文件' } };
      }
      const needMirrorAlign = repo.mirror && Number(state.localDiff) > 0;
      if (latest.sha === state.baselineCommit && !needMirrorAlign) {
        return { ...this.summary(id), result: { applied: 0, message: '已经是最新' } };
      }

      const root = await assertRoot(mod);
      const pack = await this.#download(repo, latest.sha);
      try {
        const local = await hashModule(mod, repo);
        const plan = repo.mirror
          ? planMirrorUpdate({ baseline: state.baseline || {}, local, incoming: pack.tree })
          : planTreeUpdate({ baseline: state.baseline || {}, local, incoming: pack.tree });
        const changed = [...plan.add, ...plan.update, ...plan.delete];
        if (!repo.mirror && auto && plan.conflict.length) {
          await this.#save(id, { ...state, latest, checkedAt: new Date().toISOString(), conflicts: plan.conflict, error: '' });
          return { ...this.summary(id), result: { applied: 0, conflicts: plan.conflict, message: `有 ${plan.conflict.length} 个本地冲突，自动更新已跳过` } };
        }
        if (!changed.length) {
          await this.#save(id, { ...state, latest, baseline: pack.tree, baselineCommit: latest.sha, alignedAt: repo.mirror ? new Date().toISOString() : state.alignedAt, checkedAt: new Date().toISOString(), conflicts: plan.conflict, error: '' });
          return { ...this.summary(id), result: { applied: 0, conflicts: plan.conflict, message: plan.conflict.length ? '只有冲突文件，没有可安全更新的内容' : '没有文件差异' } };
        }
        if (!repo.mirror && plan.conflict.length && !force) {
          // 手动更新也先做能安全做的部分；冲突原样保留，并在返回里逐条列出。
          this.logger?.warn?.('模块上游存在冲突，保留本地文件', { module: id, conflicts: plan.conflict.length });
        }

        wasEnabled = Boolean(mod.enabled);
        if (wasEnabled) await this.host.disable(id);

        backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-upstream-backup-'));
        for (const rel of changed) {
          const src = path.join(moduleRoot(mod), rel);
          const dst = path.join(backupDir, rel);
          try {
            const st = await fs.lstat(src);
            if (!st.isFile()) continue;
            await fs.mkdir(path.dirname(dst), { recursive: true });
            await fs.copyFile(src, dst);
          } catch (err) {
            if (err.code !== 'ENOENT') throw err;
          }
        }

        for (const rel of [...plan.add, ...plan.update]) {
          const src = await sourceFile(pack.root, repo, rel);
          const dst = path.join(moduleRoot(mod), rel);
          await fs.mkdir(path.dirname(dst), { recursive: true });
          await fs.copyFile(src, dst);
          appliedPaths.push(rel);
        }
        for (const rel of plan.delete) {
          await fs.rm(path.join(moduleRoot(mod), rel), { force: true });
          appliedPaths.push(rel);
        }

        const needsInstall = [...plan.add, ...plan.update].some((rel) => rel === 'package.json');
        const afterLocal = await hashModule(mod, repo);
        const next = {
          ...state,
          latest,
          baseline: pack.tree,
          baselineCommit: latest.sha,
          alignedAt: repo.mirror ? new Date().toISOString() : state.alignedAt,
          checkedAt: new Date().toISOString(),
          lastUpdateAt: new Date().toISOString(),
          conflicts: plan.conflict,
          applied: changed.length,
          localDiff: localDiffCount(afterLocal, pack.tree),
          needsInstall,
          error: ''
        };
        await this.#save(id, next);
        if (wasEnabled) await this.host.enable(id).catch((err) => {
          mod.error = `更新后启动失败：${err.message}`;
        });
        return {
          ...this.summary(id),
          result: {
            applied: changed.length,
            added: plan.add.length,
            updated: plan.update.length,
            deleted: plan.delete.length,
            conflicts: plan.conflict,
            needsInstall,
            message: `更新 ${changed.length} 个文件${plan.conflict.length ? `，保留 ${plan.conflict.length} 个本地冲突` : ''}`
          }
        };
      } finally {
        await fs.rm(pack.tmp, { recursive: true, force: true }).catch(() => {});
      }
    } catch (err) {
      // 写入失败：把备份贴回去。只有已经停过的模块才重启，避免误拉起原本关闭的服务。
      if (mod && backupDir) {
        for (const rel of appliedPaths) {
          const dst = path.join(moduleRoot(mod), rel);
          const src = path.join(backupDir, rel);
          try {
            const st = await fs.lstat(src);
            if (st.isFile()) {
              await fs.mkdir(path.dirname(dst), { recursive: true });
              await fs.copyFile(src, dst);
            } else {
              await fs.rm(dst, { force: true });
            }
          } catch (e) {
            if (e.code === 'ENOENT') await fs.rm(dst, { force: true }).catch(() => {});
          }
        }
      }
      if (mod && wasEnabled && !mod.enabled) await this.host.enable(id).catch(() => {});
      const prev = this.states.get(id) || {};
      await this.#save(id, { ...prev, error: err.message, checkedAt: new Date().toISOString() }).catch(() => {});
      throw err;
    } finally {
      if (backupDir) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      this.busy.delete(id);
    }
  }

  /**
   * 后台只做检查；autoApply 打开且没有冲突时才真正落盘。
   * 默认关闭自动落盘：模块是用户正在跑的服务，静默替换代码比「晚一天更新」更糟。
   */
  startAuto() {
    if (this.timer) return this;
    const every = Math.max(60_000, Number(process.env.WANYUAN_UPSTREAM_INTERVAL_MS) || 6 * 3600 * 1000);
    const tick = async () => {
      for (const mod of this.host?.modules?.values?.() || []) {
        const repo = mod.manifest.repo;
        if (!repo?.autoCheck || !repo || this.busy.has(mod.id)) continue;
        try {
          const out = await this.check(mod.id);
          const st = this.states.get(mod.id) || {};
          const autoApply = st.autoApply ?? repo.autoApply;
          const upstreamMoved = out.latest?.sha && out.latest.sha !== st.baselineCommit;
          const needMirrorAlign = repo.mirror && !st.alignedAt && Number(st.localDiff) > 0;
          if (autoApply && out.status === 'behind' && (upstreamMoved || needMirrorAlign)) {
            await this.update(mod.id, { auto: true });
            this.logger?.info?.('模块已自动更新', { module: mod.id, upstream: repoLabel(repo) });
          }
        } catch (err) {
          this.logger?.warn?.('模块上游检查失败', { module: mod.id, err: err.message });
        }
      }
    };
    this.timer = setInterval(tick, every);
    this.timer.unref?.();
    const warm = setTimeout(tick, 20_000);
    warm.unref?.();
    return this;
  }

  stopAuto() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
