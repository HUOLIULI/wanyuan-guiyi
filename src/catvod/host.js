/**
 * 猫源宿主：一个猫源 = 一个本地子进程 + 一个端口。
 *
 * 为什么非得起子进程：
 *   1. bundle 是 6~10MB 的混淆产物，自己在进程里 listen、还往 globalThis 上挂宿主桩；
 *      同进程 require 两个就会互相覆盖（`catServerFactory` 只有一个）。
 *   2. 它崩了不能带走主服务，重启也只重启这一行。
 *
 * 一次启动约 3~8s（加载 bundle + 拉自己的远程配置），所以启动结果要缓存，
 * `/config`（站点表）也要缓存几分钟。
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { CatClient } from './client.js';
import { scanSitesFromBundle } from './scan.js';
import { AppError, ErrorCode } from '../core/errors.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'runner.cjs');
const READY_TIMEOUT = 45_000;
// 已分配的端口：并发启动时两个 host 会同时看到「端口空闲」，必须串行发号
const RESERVED = new Set();
const CONFIG_TTL = 5 * 60 * 1000;

export class CatHost {
  constructor({ host, store, logger = null, basePort = 9301 } = {}) {
    this.host = host;
    this.store = store;
    this.logger = logger;
    this.basePort = basePort;
    this.proc = null;
    this.port = Number(host.port) || 0;
    this.ready = false;
    this.starting = null;
    this.startedAt = 0;
    this.lastError = '';
    this.restarts = 0;
    this.configCache = { at: 0, data: null };
    this.logs = [];
  }

  get id() {
    return this.host.id;
  }

  get base() {
    return this.port ? `http://127.0.0.1:${this.port}` : '';
  }

  /** 宿主管理面（/config 等）的客户端；站点数据请用 clientForKey(key)。 */
  get client() {
    return new CatClient({ base: this.base, timeout: this.host.timeout || 30_000, label: this.host.name });
  }

  /** 某个站点的 T3 客户端：基址带 /spider/<key>/3。 */
  clientForKey(key) {
    return new CatClient({ base: this.urlOf(key), timeout: this.host.timeout || 30_000, label: `${this.host.name || this.id}/${key}` });
  }

  urlOf(key) {
    return `${this.base}/spider/${encodeURIComponent(key)}/3`;
  }

  /** 幂等启动：并发调用共享同一次启动。 */
  async ensure() {
    if (this.ready && this.proc && this.proc.exitCode === null) return this;
    if (this.starting) return this.starting;
    this.starting = this.#doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async #doStart() {
    let bundle;
    try {
      bundle = await this.store.ensureBundle(this.host);
    } catch (err) {
      // 信任闸/主机名单拦截时，把可行动原因留在宿主状态里（管理台卡片直接展示），
      // 不能被后面的 `this.lastError = ''` 清掉，也不能拉起未放行的旧进程。
      this.lastError = String(err?.message || err).split('\n')[0].slice(0, 200);
      this.logger?.warn?.('猫源未通过下载/信任校验，拒绝启动', {
        host: this.id,
        code: err?.code || '',
        reason: err?.extra?.code || ''
      });
      throw err;
    }
    // bundle.path 可能是相对路径（config/catvod/xx.cjs）。子进程 cwd 又切到了
    // 它所在目录，再传相对路径就会拼成 `config/catvod/config/catvod/xx.cjs`，
    // runner 直接 Cannot find module 退出（code 3）。这里统一转绝对路径。
    const bundleFile = path.resolve(bundle.path);
    await this.stop({ quiet: true });
    const port = await pickPort(this.port || this.basePort);
    this.port = port;
    this.lastError = '';

    const proc = spawn(process.execPath, [RUNNER, bundleFile, String(port)], {
      cwd: path.dirname(bundleFile),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DEV_HTTP_PORT: String(port), CATVOD_DISABLE_AUTOSTART: '1' }
    });
    this.proc = proc;

    proc.stdout.on('data', (b) => this.#log(String(b)));
    proc.stderr.on('data', (b) => this.#log(String(b)));
    proc.on('exit', (code) => {
      this.ready = false;
      this.port = 0;
      if (!this.stopping) {
        this.lastError = `猫源进程退出（code ${code}）`;
        this.logger?.warn?.('猫源进程退出', { host: this.id, code });
      }
    });

    const ok = await this.#waitReady(port, proc);
    if (!ok) {
      this.lastError = this.lastError || '启动超时';
      await this.stop({ quiet: true });
      throw new AppError(ErrorCode.UPSTREAM_HTTP, `猫源启动失败：${this.host.name || this.id}（${this.lastError}）`, 502);
    }
    this.ready = true;
    this.startedAt = Date.now();
    this.logger?.info?.('猫源已就绪', { host: this.id, port, bundle: bundle.size });
    return this;
  }

  stopping = false;

  async #waitReady(port, proc) {
    const deadline = Date.now() + READY_TIMEOUT;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        this.lastError = this.lastError || `进程退出码 ${proc.exitCode}`;
        return false;
      }
      if (await portAlive(port)) {
        // 端口通了还不够，得确认 /config 真能出东西
        try {
          await fetch(`http://127.0.0.1:${port}/config`, { signal: AbortSignal.timeout(4000) });
          return true;
        } catch {
          /* 再等一会儿 */
        }
      }
      await sleep(400);
    }
    return false;
  }

  async stop({ quiet = false } = {}) {
    this.stopping = true;
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    if (proc && proc.exitCode === null) {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* 已经没了 */
      }
      await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(3000)]);
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* 忽略 */
        }
      }
    }
    this.stopping = false;
    if (this.port) RESERVED.delete(this.port);
    if (!quiet) this.port = 0;
  }

  /** 站点表（video/read/comic/music），带 5 分钟缓存。 */
  async sites({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.configCache.data && now - this.configCache.at < CONFIG_TTL) {
      return this.configCache.data;
    }
    await this.ensure();
    let raw = null;
    try {
      const res = await fetch(`${this.base}/config`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      raw = await res.json();
      this.lastError = '';
    } catch (err) {
      // /config 失败但静态扫描能兜底：状态写一句人话，不把整段 JS 栈塞进卡片。
      this.lastError = `配置接口异常（${String(err.message || err).split('\n')[0].slice(0, 80)}），已用静态扫描兜底`;
      this.logger?.warn?.('猫源 /config 失败，改用源码扫描', { host: this.id, err: err.message });
    }
    let sites = raw ? normalizeConfig(raw, this) : [];
    if (!sites.length) {
      // /config 依赖 App 注入的装饰，脱离 App 会 500；站点清单本身是写死的，静态抠出来
      const bundle = await this.store.ensureBundle(this.host).catch(() => null);
      if (bundle?.path) {
        sites = await scanSitesFromBundle(bundle.path, {
          hostId: this.id,
          hostName: this.host.name || this.id
        });
      }
    }
    this.configCache = { at: now, data: sites };
    return sites;
  }

  status() {
    return {
      id: this.id,
      name: this.host.name || this.id,
      url: this.host.url,
      sourceHost: this.host.sourceHost || '',
      firstSourceAt: this.host.firstSourceAt || '',
      enabled: this.host.enabled !== false,
      running: !!(this.ready && this.proc && this.proc.exitCode === null),
      port: this.port,
      base: this.base,
      uptime: this.startedAt ? Date.now() - this.startedAt : 0,
      sites: this.configCache.data?.length || 0,
      // 栈只留在日志里，状态面只给一行原因；卡片高度不能被 10 行堆栈撑开。
      lastError: String(this.lastError || '').split('\n')[0].slice(0, 180)
    };
  }

  #log(text) {
    const line = text.trim();
    if (!line) return;
    this.logs.push(line.slice(0, 300));
    if (this.logs.length > 120) this.logs.shift();
    if (/CAT_READY/.test(line)) {
      // 启动期间的 messageToDart / 连接重试错误很多是无害的；
      // 真正 READY 后如果配置还坏，sites() 会写一条有意义的 lastError。
      this.ready = true;
      this.lastError = '';
    } else if (/EADDRINUSE|is not defined|Error:/.test(line) && !this.lastError) {
      this.lastError = line.slice(0, 200);
    }
  }
}

const IDLE_MS = 30 * 60 * 1000;

export class CatHosts {
  constructor({ store, logger = null } = {}) {
    this.store = store;
    this.logger = logger;
    this.map = new Map();
    this.lastUsed = new Map();
    // 站点表缓存：手机壳子打开面板不能等 6 个 bundle 慢慢启动
    this.sitesCache = { at: 0, list: [] };
    this.sweeper = setInterval(() => this.#sweep(), 5 * 60 * 1000);
    this.sweeper.unref?.();
  }

  /** 30 分钟没人用的宿主直接停掉，下次访问再懒启动（手机内存经不起 6 个 bundle 常驻）。 */
  async #sweep() {
    const now = Date.now();
    for (const [id, at] of this.lastUsed) {
      const h = this.map.get(id);
      if (!h || !h.ready) continue;
      if (now - at < IDLE_MS) continue;
      this.logger?.info?.('猫源空闲回收', { host: id });
      await h.stop({ quiet: true });
      this.lastUsed.set(id, now);
    }
  }

  async load() {
    await this.store.load();
    await this.#loadProbe();
    await this.#loadSitesCache();
    for (const h of this.store.hosts) {
      this.map.set(h.id, new CatHost({ host: h, store: this.store, logger: this.logger, basePort: this.store.state.basePort }));
    }
    return this;
  }

  async reload() {
    await this.stopAll();
    this.map.clear();
    return this.load();
  }

  host(id) {
    return this.map.get(id) || null;
  }

  async ensure(id) {
    const h = this.map.get(id);
    if (!h) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `猫源不存在：${id}`, 404);
    if (h.host.enabled === false) throw new AppError(ErrorCode.SOURCE_DISABLED, `猫源已禁用：${id}`, 400);
    this.lastUsed.set(id, Date.now());
    await h.ensure();
    return h;
  }

  urlOf(hostId, key) {
    const h = this.map.get(hostId);
    return h ? h.urlOf(key) : '';
  }

  async sites(hostId, opts) {
    const h = await this.ensure(hostId);
    return h.sites(opts);
  }

  /** 全部已启用猫源的站点，合并成一张平表（id 里带 hostId 前缀）。 */
  async allSites({ force = false } = {}) {
    // 有缓存先给缓存（秒回），超过 10 分钟再在后台悄悄刷一遍：
    // 否则每十分钟就有一个人要等六个 bundle 启动完的 24 秒
    if (!force && this.sitesCache.list.length) {
      if (Date.now() - this.sitesCache.at > 10 * 60 * 1000) this.#refreshInBackground();
      return this.dedupe(this.sitesCache.list);
    }
    // 六个 bundle 加起来 30MB，串行启动要 20s 以上；并发起来首个请求才不至于转圈太久
    const hosts = [...this.map.values()].filter((h) => h.host.enabled !== false);
    const lists = await Promise.all(
      hosts.map(async (h) => {
        try {
          const list = await h.sites({ force });
          return list.map((s) => ({ ...s, hostId: h.id, hostName: h.host.name || h.id }));
        } catch (err) {
          this.logger?.warn?.('猫源站点表拉取失败', { host: h.id, err: err.message });
          return [];
        }
      })
    );
    const out = lists.flat();
    if (out.length) {
      this.sitesCache = { at: Date.now(), list: out };
      await this.#saveSitesCache();
    }
    return this.dedupe(out);
  }

  /**
   * 同一个站点会在多个源里出现（牛二和 kstore 是同一套 95 个站点，雪乃/豆儿也互有重叠）。
   * 按 key 合一份，选「探活可用优先、耗时短优先」的那个；探活没跑过就按配置里的先后。
   */
  dedupe(list) {
    const pr = new Map();
    for (const r of this.probeResult?.results || []) if (r) pr.set(`${r.hostId}/${r.key}`, r);
    const rank = (s) => {
      const r = pr.get(`${s.hostId}/${s.key}`);
      if (!r) return [1, 9e9]; // 未测：排可用之后、不通之前
      return [r.ok ? 0 : 2, r.ms || 9e9];
    };
    const best = new Map();
    const dups = new Map();
    for (const s of list) {
      const cur = best.get(s.key);
      if (!cur) { best.set(s.key, s); dups.set(s.key, 0); continue; }
      const [oa, ma] = rank(cur);
      const [ob, mb] = rank(s);
      dups.set(s.key, dups.get(s.key) + 1);
      if (ob < oa || (ob === oa && mb < ma)) best.set(s.key, s);
    }
    return [...best.values()].map((s) => ({ ...s, mirrors: dups.get(s.key) || 0 }));
  }

  countSites() {
    return this.sitesCache.list.length ? this.dedupe(this.sitesCache.list).length : 0;
  }

  #refreshInBackground() {
    if (this.refreshing) return;
    this.refreshing = true;
    this.allSites({ force: true })
      .catch(() => {})
      .finally(() => { this.refreshing = false; });
  }

  async #loadSitesCache() {
    try {
      const raw = await fs.readFile(path.join(this.store.configDir, 'catvod-sites.json'), 'utf8');
      const data = JSON.parse(raw);
      if (Array.isArray(data?.list)) this.sitesCache = { at: Number(data.at) || 0, list: data.list };
    } catch {
      /* 没有就先空着 */
    }
  }

  async #saveSitesCache() {
    const file = path.join(this.store.configDir, 'catvod-sites.json');
    await fs.writeFile(file, JSON.stringify(this.sitesCache), 'utf8').catch(() => {});
  }

  async #loadProbe() {
    try {
      const raw = await fs.readFile(path.join(this.store.configDir, 'catvod-probe.json'), 'utf8');
      const data = JSON.parse(raw);
      if (Array.isArray(data?.results)) this.probeResult = data;
    } catch {
      /* 第一次跑，没有就没有 */
    }
  }

  /** 探活结果落盘：手机重启一次不该让用户再等五分钟。 */
  async saveProbe() {
    if (!this.probeResult?.results?.length) return;
    const file = path.join(this.store.configDir, 'catvod-probe.json');
    await fs.writeFile(file, JSON.stringify({ at: this.probeResult.at, results: this.probeResult.results }), 'utf8').catch(() => {});
  }

  status() {
    return [...this.map.values()].map((h) => h.status());
  }

  async stopAll() {
    await Promise.all([...this.map.values()].map((h) => h.stop({ quiet: true })));
  }
}

/** 把 /config 的原始结构摊平成统一站点表。 */
export function normalizeConfig(raw = {}, host = null) {
  const out = [];
  const push = (list, mediaType) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (!s) continue;
      const api = String(s.api || '');
      const m = api.match(/\/spider\/([^/]+)\//);
      const key = m?.[1] || String(s.key || '').replace(/^nodejs_/, '');
      if (!key) continue;
      out.push({
        key,
        configKey: String(s.key || key),
        name: String(s.name || key),
        type: Number(s.type ?? 3),
        api,
        mediaType,
        searchable: s.searchable !== 0,
        quickSearch: s.quickSearch !== 0,
        filterable: s.filterable !== 0,
        indexs: s.indexs ?? 1,
        ext: s.ext ?? '',
        group: String(s.group || ''),
        hostId: host?.id || '',
        hostName: host?.host?.name || host?.id || ''
      });
    }
  };
  push(raw.video?.sites || raw.video, 'video');
  push(raw.read, 'novel');
  push(raw.comic, 'comic');
  push(raw.music, 'audio');
  return out;
}

async function pickPort(start, max = 40) {
  const base = Number(start) || 9301;
  for (let p = base; p < base + max; p++) {
    if (RESERVED.has(p)) continue;
    if (!(await portAlive(p))) {
      RESERVED.add(p);
      return p;
    }
  }
  RESERVED.add(base);
  return base;
}

function portAlive(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => {
      sock.destroy();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.setTimeout(600, () => {
      sock.destroy();
      resolve(false);
    });
  });
}

let singleton = null;

export function getCatHosts() {
  return singleton;
}

export function setCatHosts(hosts) {
  singleton = hosts;
  return hosts;
}
