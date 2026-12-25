/**
 * Python 影视源适配器（TVBox / hipy 的 BaseSpider）。
 *
 * 每个源一个常驻 python3 子进程，通过 stdin/stdout 的 JSON Lines 通信：
 *   Node → {"id":1,"method":"searchContent","args":["关键词",0,1]}
 *   Py   → {"id":1,"ok":true,"result":{...}}
 *
 * 设计要点：
 * - 子进程崩溃 / 超时自动重启，不影响其它源；
 * - 源里的 print 在宿主里被重定向到 stderr，不会污染协议；
 * - 只把 JSON 化的结果交给上层，异常带 traceback 截断写日志。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BaseAdapter } from '../base.js';
import { makeMedia, makeList, makeHome, makeDetail, makePlay, makeLine } from '../../core/model.js';
import { parsePlayStrings, pickVod } from '../../core/vod.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { slug } from '../../core/registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(__dirname, 'host.py');

/**
 * Python 源码缓存目录：跟随 `config.pythonCacheDir` → `config.configDir` → `config`。
 * 早期版本写死 `path.resolve('config/.cache/python')`，用 `WANYUAN_CONFIG` 隔离运行时会
 * 把缓存落进当前工作目录（绿色包内），污染包体。
 */
export function resolvePythonCacheDir(config = {}) {
  if (config.pythonCacheDir) return path.resolve(String(config.pythonCacheDir));
  const base = config.configDir ? String(config.configDir) : 'config';
  return path.resolve(base, '.cache/python');
}

export class PythonAdapter extends BaseAdapter {
  async init() {
    const code = await this.#loadCode();
    if (!code) throw new AppError(ErrorCode.BAD_REQUEST, `Python 源 ${this.id} 缺少源码`, 400);

    this.meta = parsePyMeta(code);
    const dir = resolvePythonCacheDir(this.config);
    await fs.mkdir(dir, { recursive: true });
    this.file = path.join(dir, `${slug(this.id)}.py`);
    await fs.writeFile(this.file, code, 'utf8');

    this.pending = new Map();
    this.seq = 0;
    this.stderrTail = [];
    this.queue = Promise.resolve();
    this.defaultTimeout = Number(this.source.timeout) || 30_000;

    await this.#spawn();
    const meta = await this.#request('__meta__', [], 15_000);
    this.has = new Set(meta?.has || []);
    this.ready = true;
  }

  capabilities() {
    const has = (n) => this.has?.has(n);
    return {
      home: has('homeContent'),
      category: has('categoryContent'),
      search: has('searchContent'),
      detail: has('detailContent'),
      toc: false,
      content: false,
      play: has('playerContent')
    };
  }

  descriptor() {
    const base = super.descriptor();
    return { ...base, version: this.meta.version || '', kind: 'python' };
  }

  async #loadCode() {
    if (typeof this.source.raw === 'string') return this.source.raw;
    if (this.source.file) return fs.readFile(this.source.file, 'utf8');
    if (this.source.url) {
      const res = await fetch(this.source.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 wanyuan/0.1', ...(this.source.headers || {}) }
      });
      if (!res.ok) throw new AppError(ErrorCode.UPSTREAM_HTTP, `拉取 Python 源失败：HTTP ${res.status}`, 502);
      return res.text();
    }
    return '';
  }

  async #spawn() {
    this.child = spawn(this.config.pythonBin || 'python3', [HOST, this.file, this.source.extend || ''], {
      cwd: path.dirname(this.file),
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let buffer = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.logger?.debug('python 非协议输出', { source: this.id, line: line.slice(0, 200) });
          continue;
        }
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else {
          if (msg.trace) this.logger?.debug('python 异常', { source: this.id, trace: msg.trace });
          p.reject(new AppError(ErrorCode.ENGINE_ERROR, `Python 源执行失败：${msg.error}`, 502));
        }
      }
    });

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 60) this.stderrTail.shift();
      }
      this.logger?.debug('python stderr', { source: this.id, line: String(chunk).trim().slice(0, 300) });
    });

    this.child.on('exit', (code, signal) => {
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new AppError(ErrorCode.ENGINE_ERROR, `Python 源进程退出（${code ?? signal}）`, 502));
        this.pending.delete(id);
      }
      this.child = null;
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new AppError(ErrorCode.ENGINE_ERROR, 'Python 源启动超时', 502)), 15_000);
      this.child.once('spawn', () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.once('error', (err) => {
        clearTimeout(timer);
        reject(new AppError(ErrorCode.ENGINE_ERROR, `Python 源启动失败：${err.message}`, 502));
      });
    });
  }

  /** 串行执行：Python 进程是单线程的，避免多请求交叉。 */
  #serial(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  #request(method, args, timeout = this.defaultTimeout) {
    return this.#serial(async () => {
      if (!this.child) {
        await this.#spawn();
        await this.#rawRequest('__ping__', [], 10_000);
      }
      return this.#rawRequest(method, args, timeout);
    });
  }

  #rawRequest(method, args, timeout) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.logger?.warn('python 调用超时，重启进程', { source: this.id, method });
        this.#kill();
        reject(new AppError(ErrorCode.UPSTREAM_TIMEOUT, `Python 源 ${method} 超时`, 504));
      }, timeout);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(JSON.stringify({ id, method, args }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new AppError(ErrorCode.ENGINE_ERROR, `Python 源写入失败：${err.message}`, 502));
      }
    });
  }

  #kill() {
    try {
      this.child?.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    this.child = null;
  }

  async home() {
    const data = (await this.#request('homeContent', [false])) || {};
    return makeHome({
      classes: normalizeClasses(data.class),
      filters: normalizeFilters(data.filters),
      items: normalizeList(data.list, this.id)
    });
  }

  async category({ classId = '', page = 1, extend } = {}) {
    const pg = Math.max(1, Number(page) || 1);
    const ext = toObject(extend);
    const data =
      (await this.#request('categoryContent', [String(classId), String(pg), false, ext])) || {};
    const items = normalizeList(data.list, this.id);
    return makeList({
      items,
      page: Number(data.page) || pg,
      pageCount: Number(data.pagecount || data.pageCount || data.total_page) || (items.length ? pg + 1 : pg),
      limit: Number(data.limit) || items.length,
      total: Number(data.total) || 0
    });
  }

  async search({ keyword = '', page = 1, quick = false } = {}) {
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);
    const pg = Math.max(1, Number(page) || 1);
    const data = (await this.#request('searchContent', [wd, quick ? 1 : 0, String(pg)])) || {};
    const items = normalizeList(data.list, this.id);
    return makeList({ items, page: Number(data.page) || pg, pageCount: items.length ? pg + 1 : pg });
  }

  async detail({ id } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少影片 id', 400);
    const data = (await this.#request('detailContent', [[String(id)]])) || {};
    const vod = Array.isArray(data.list) ? data.list[0] : data;
    if (!vod) throw new AppError(ErrorCode.NOT_FOUND, `未找到影片：${id}`, 404);
    const v = pickVod(vod);
    const lines = parsePlayStrings(vod.vod_play_from, vod.vod_play_url);
    return makeDetail({
      ...v,
      id: v.id || String(id),
      sourceId: this.id,
      chapters: [],
      lines,
      playFrom: lines.map((l) => l.name).join(','),
      extra: { raw: vod }
    });
  }

  async play({ id, flag, vipFlags } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少播放 id', 400);
    const data = (await this.#request('playerContent', [flag || '', String(id), vipFlags || []])) || {};
    const url = data.playUrl || data.url || String(id);
    return makePlay({
      url,
      parse: Number(data.parse) || 0,
      headers: normalizeHeader(data.header || data.headers) || this.requestHeaders(url),
      jx: data.jx,
      danmaku: data.danmaku,
      lines: data.lines ? [makeLine({ name: flag || '默认', episodes: [] })] : []
    });
  }

  async dispose() {
    this.#kill();
  }
}

function normalizeList(list, sourceId = '') {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const v = pickVod(item);
    return makeMedia({
      ...v,
      sourceId,
      id: v.id || v.title,
      title: v.title || '未命名',
      extra: { raw: item }
    });
  });
}

function normalizeClasses(input) {
  if (!input) return [];
  if (Array.isArray(input)) {
    return input
      .map((c) => {
        if (Array.isArray(c)) return { id: String(c[0] ?? ''), name: String(c[1] ?? c[0] ?? '') };
        if (typeof c === 'string') return { id: c, name: c };
        return {
          id: String(c.type_id ?? c.id ?? c.key ?? ''),
          name: String(c.type_name ?? c.name ?? c.type_id ?? '')
        };
      })
      .filter((c) => c.id && c.name);
  }
  if (typeof input === 'object') {
    return Object.entries(input).map(([id, name]) => ({ id, name: String(name) }));
  }
  return [];
}

/**
 * TVBox / hipy 的 filters 有两种常见形态：
 *   {"1": [{"key":"area","name":"地区","value":[{"n":"全部","v":""}]}]}   // 按分类挂筛选组
 *   [{"key":"area","name":"地区","value":[...]}]
 * 统一拍平成 [{id,name,values}]，extend 直接用 id 作参数名。
 */
function normalizeFilters(input) {
  if (!input) return [];
  const source = typeof input === 'string' ? safeJson(input) : input;
  if (!source || typeof source !== 'object') return [];

  const groups = [];
  const pushGroup = (g, fallbackKey) => {
    if (!g) return;
    const values = Array.isArray(g.value) ? g.value : Array.isArray(g) ? g : [];
    groups.push({
      id: String(g.key || fallbackKey || ''),
      name: String(g.name || g.key || fallbackKey || ''),
      values: values
        .map((v) =>
          typeof v === 'object'
            ? { id: String(v.v ?? v.id ?? v.value ?? ''), name: String(v.n ?? v.name ?? v.v ?? '') }
            : { id: String(v), name: String(v) }
        )
        .filter((v) => v.id || v.name)
    });
  };

  if (Array.isArray(source)) {
    for (const g of source) pushGroup(g);
  } else {
    for (const [key, value] of Object.entries(source)) {
      if (Array.isArray(value) && value.some((v) => v && typeof v === 'object' && (v.key || v.value))) {
        for (const g of value) pushGroup(g, key);
      } else {
        pushGroup({ key, name: value?.name, value }, key);
      }
    }
  }
  return groups.filter((g) => g.id && g.values.length);
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toObject(extend) {
  if (!extend) return {};
  if (typeof extend === 'string') return safeJson(extend) || {};
  return typeof extend === 'object' ? extend : {};
}

function normalizeHeader(header) {
  if (!header) return null;
  if (typeof header === 'object') return header;
  return safeJson(header) || {};
}

/** 解析 hipy / drpy 的 @header({...}) 元信息。 */
export function parsePyMeta(code = '') {
  const meta = {};
  const m = /@header\s*\(\s*\{([\s\S]*?)\}\s*\)/.exec(code);
  if (m) {
    const body = m[1]
      .replace(/([{,]\s*)([\w$]+)\s*:/g, '$1"$2":')
      .replace(/'([^'\\]*)'/g, '"$1"')
      .replace(/,\s*$/, '');
    try {
      Object.assign(meta, JSON.parse(`{${body}}`));
    } catch {
      for (const kv of m[1].matchAll(/(\w+)\s*:\s*(['"]?)([^,'"\n}]+)\2/g)) {
        meta[kv[1]] = kv[3].trim();
      }
    }
  }
  if (!meta.title) {
    const t = /@title\s*[:=]\s*['"]([^'"]+)/.exec(code);
    if (t) meta.title = t[1];
  }
  return meta;
}

export default PythonAdapter;
