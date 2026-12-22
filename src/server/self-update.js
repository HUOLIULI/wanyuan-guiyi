/**
 * 应用内自更新。
 *
 * 只认本项目固定的 GitHub Release，不接受任意 URL；发布包必须带 GitHub 的 sha256 digest。
 * 下载、校验、解包都在后台任务里做，管理台轮询进度；真正替换由独立进程执行，
 * 当前服务只负责在响应发出后优雅退出，避免「边跑边换自己的文件」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { writeJsonAtomic } from '../core/atomic.js';
import { extractZip, listZip } from '../core/zip.js';
import { cleanVersion, compareVersions } from '../core/version.js';

const STATE_VERSION = 1;
const MAX_PACKAGE = 512 * 1024 * 1024;
const DEFAULT_INTERVAL = 6 * 60 * 60 * 1000;
const PHASES = new Set(['idle', 'checking', 'downloading', 'verifying', 'extracting', 'ready', 'restarting', 'done', 'error']);
// 内置加速线路：只对 GitHub Release 资产生效，不把任意下载地址交给第三方。
// 线路是否可用、快慢由 apply 时实测决定；失败会自动换下一条。
const DEFAULT_MIRRORS = [
  { id: 'gh-proxy', label: 'gh-proxy.com', prefix: 'https://gh-proxy.com/' },
  { id: 'gh-proxy-org', label: 'gh-proxy.org', prefix: 'https://gh-proxy.org/' },
  { id: 'ghfast', label: 'ghfast.top', prefix: 'https://ghfast.top/' },
  { id: 'ghproxy', label: 'ghproxy.net', prefix: 'https://ghproxy.net/' },
  { id: 'llkk', label: 'gh.llkk.cc', prefix: 'https://gh.llkk.cc/' }
];
const PROBE_TIMEOUT_MS = 4_000;
const PROBE_BYTES = 512 * 1024;
// 同版本覆盖发布：打包完成到上传资产通常有几分钟间隔，给 10 分钟宽限，
// 避免刚装完新包又立刻提示“有更新”。
const OVERWRITE_GRACE_MS = 10 * 60 * 1000;

function isGithubAsset(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.github.com') || host === 'objects.githubusercontent.com';
  } catch {
    return false;
  }
}

function normalizeMirrors(input) {
  const raw = Array.isArray(input) ? input : [];
  const list = [];
  const add = (item) => {
    let prefix = String(typeof item === 'string' ? item : item?.prefix || '').trim();
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    if (prefix && !/^https:\/\//i.test(prefix)) return;
    if (prefix) {
      try {
        new URL(prefix);
      } catch {
        return;
      }
    }
    const id = String(typeof item === 'object' && item?.id ? item.id : prefix || 'direct');
    const label = String(typeof item === 'object' && item?.label ? item.label : prefix ? new URL(prefix).hostname : 'GitHub 直连');
    if (!prefix) {
      if (!list.some((x) => x.id === 'direct')) list.push({ id: 'direct', label: 'GitHub 直连', prefix: '' });
      return;
    }
    if (!list.some((x) => x.prefix === prefix)) list.push({ id, label, prefix });
  };
  add({ id: 'direct', label: 'GitHub 直连', prefix: '' });
  const source = raw.length ? raw : DEFAULT_MIRRORS;
  for (const item of source) add(item);
  return list;
}

function candidateUrl(prefix, url) {
  return prefix ? prefix + url : url;
}

/**
 * 公开 Release 资产页（expanded_assets）会渲染每个 zip 的官方 sha256。
 * API 限流时靠它把摘要补齐，避免「能检查、不能安装」。
 */
function parsePublicAssets(html) {
  const digests = new Map();
  const digestRe = /aria-label="Copy to clipboard digest for ([^"]+)"[^>]*value="(sha256:[a-f0-9]{64})"/gi;
  for (let m; (m = digestRe.exec(html));) digests.set(m[1], m[2]);
  // GitHub 资产页每个 zip 后跟一个 <relative-time datetime="...">；按出现顺序对齐。
  const times = [];
  const timeRe = /<relative-time[^>]*datetime="([^"]+)"/gi;
  for (let m; (m = timeRe.exec(html));) times.push(m[1]);
  const assets = [];
  const seen = new Set();
  const hrefRe = /href="([^"]*\/releases\/download\/[^"]+\/([^"/]+\.zip))"/gi;
  let index = 0;
  for (let m; (m = hrefRe.exec(html)); index += 1) {
    const name = m[2];
    if (seen.has(name)) continue;
    seen.add(name);
    const url = /^https?:\/\//i.test(m[1]) ? m[1] : `https://github.com${m[1].startsWith('/') ? '' : '/'}${m[1]}`;
    assets.push({
      name,
      size: 0,
      digest: digests.get(name) || '',
      updated_at: times[index] || '',
      browser_download_url: url
    });
  }
  return assets;
}

function now() {
  return new Date().toISOString();
}

function token() {
  return process.env.WANYUAN_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(1)} MB`;
}

export class SelfUpdateManager {
  constructor({ root, configDir, version, logger = null, config = null, fetchImpl = null, onReadyToRestart = null } = {}) {
    this.root = root;
    this.configDir = configDir || path.join(root, 'config');
    this.version = cleanVersion(version);
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.onReadyToRestart = onReadyToRestart;
    this.stateFile = path.join(this.configDir, 'self-update.json');
    this.updateRoot = path.join(root, '.runtime', 'updates');
    const conf = config?.selfUpdate || {};
    this.repo = {
      provider: 'github',
      owner: conf.owner || 'HUOLIULI',
      repo: conf.repo || 'wanyuan-guiyi',
      label: `${conf.owner || 'HUOLIULI'}/${conf.repo || 'wanyuan-guiyi'}`
    };
    this.intervalMs = Number(conf.intervalMs) || DEFAULT_INTERVAL;
    this.mirrors = normalizeMirrors(conf.mirrors);
    this.state = {
      version: STATE_VERSION,
      latest: null,
      checkedAt: '',
      autoCheck: conf.autoCheck !== false,
      autoApply: conf.autoApply === true,
      flavor: conf.flavor || '',
      installedAt: '',
      job: null,
      lastResult: null,
      history: []
    };
    this.busy = false;
    this.timer = null;
  }

  async load() {
    const raw = await fs.readFile(this.stateFile, 'utf8').then(JSON.parse).catch(() => null);
    if (raw && typeof raw === 'object') {
      this.state = {
        ...this.state,
        ...raw,
        job: raw.job && typeof raw.job === 'object' ? raw.job : null
      };
    }
    if (!this.state.flavor) this.state.flavor = await this.detectFlavor();
    // 安装基线时间：包内 build-info.json 优先；老包没有 build-info 时退回
    // package.json / src/index.js 的 mtime。保留状态里的更晚时间，兼容手工覆盖安装。
    const detected = await this.#detectInstalledAt();
    if (!this.state.installedAt || Date.parse(detected) > Date.parse(this.state.installedAt)) {
      this.state.installedAt = detected;
    }
    await this.#reconcile();
    await this.#save().catch(() => {});
    return this;
  }

  async #save() {
    await writeJsonAtomic(this.stateFile, this.state);
  }

  /** 安装基线：优先用包内 build-info.json 的构建时间，老包退回关键文件 mtime。 */
  async #detectInstalledAt() {
    const info = await fs.readFile(path.join(this.root, 'build-info.json'), 'utf8').then(JSON.parse).catch(() => null);
    const infoAt = Date.parse(info?.builtAt || '');
    const candidates = [Date.parse(this.state.installedAt || '')].filter(Number.isFinite);
    if (Number.isFinite(infoAt)) {
      // 有新包自带的构建时间就信它；文件 mtime 会被解压/拷贝刷新，不能混入。
      candidates.push(infoAt);
    } else {
      for (const rel of ['package.json', 'src/index.js']) {
        const st = await fs.stat(path.join(this.root, rel)).catch(() => null);
        if (st?.mtimeMs) candidates.push(st.mtimeMs);
      }
    }
    return candidates.length ? new Date(Math.max(...candidates)).toISOString() : new Date(0).toISOString();
  }

  /** 同版本但上游资产更新时间晚于本地安装时间（留 10 分钟宽限）才算可覆盖。 */
  #overwriteAvailable(latest) {
    if (!latest || compareVersions(latest.version, this.version) !== 0) return false;
    const remote = Date.parse(latest.assetUpdatedAt || latest.publishedAt || '');
    const local = Date.parse(this.state.installedAt || '');
    return Number.isFinite(remote) && Number.isFinite(local) && remote > local + OVERWRITE_GRACE_MS;
  }

  #canApply(latest) {
    const cmp = compareVersions(latest?.version, this.version);
    if (cmp > 0) return true;
    return cmp === 0 && this.#overwriteAvailable(latest);
  }

  async detectFlavor() {
    const conf = this.state.flavor;
    if (['green', 'nosource', 'arm64'].includes(conf)) return conf;
    const parent = path.join(path.dirname(this.root), 'server.json');
    try {
      const shell = JSON.parse(await fs.readFile(parent, 'utf8'));
      if (shell && String(shell.workDir || '') === path.basename(this.root)) return 'arm64';
    } catch {
      /* 不是壳子安装 */
    }
    const collections = await fs.stat(path.join(this.root, 'vendor', 'collections')).then((s) => s.isDirectory()).catch(() => false);
    if (!collections) return 'nosource';
    return 'green';
  }

  /** 服务重启后把上次 job 从 restarting 收敛成 done/error。 */
  async #reconcile() {
    const job = this.state.job;
    if (!job || job.phase !== 'restarting') return;
    const resultFile = path.join(this.updateRoot, 'result.json');
    const result = await fs.readFile(resultFile, 'utf8').then(JSON.parse).catch(() => null);
    if (cleanVersion(this.version) === cleanVersion(job.version)) {
      // 正常升版：目标版本已经跑起来，就是替换成功。
      // 同版本覆盖：版本号本来就不变，必须拿本轮 result.json 的成功凭据，
      // 否则更新进程还没换文件、服务先起来时会被误判成成功。
      const overwrite = job.fromVersion && cleanVersion(job.fromVersion) === cleanVersion(job.version);
      const proof = result && result.jobId === job.id && result.ok === true;
      if (overwrite && !proof) {
        this.state.job = {
          ...job,
          phase: 'error',
          error: '没有找到本轮替换成功凭据，服务可能提前重启；请重新执行更新',
          message: '覆盖更新未确认',
          updatedAt: now()
        };
        this.state.lastResult = { ok: false, version: job.version, error: '缺少本轮成功凭据', at: now() };
        await this.#save();
        return;
      }
      this.state.job = { ...job, phase: 'done', progress: 100, message: '更新完成，服务已重启', updatedAt: now() };
      this.state.lastResult = result && result.jobId === job.id ? result : { ok: true, version: job.version, at: now() };
      // 覆盖更新版本号不变，用资产时间推进本地基线；但不能把 build-info 更新的安装时间往回拨。
      const marks = [Date.parse(this.state.installedAt || ''), Date.parse(job.assetUpdatedAt || '')].filter(Number.isFinite);
      if (marks.length) this.state.installedAt = new Date(Math.max(...marks)).toISOString();
      this.state.latest = this.state.latest ? { ...this.state.latest, applied: true } : this.state.latest;
      await this.#save();
      return;
    }
    if (result && result.jobId === job.id && result.ok === false) {
      this.state.job = { ...job, phase: 'error', error: result.error || '更新失败', updatedAt: now() };
      this.state.lastResult = result;
      await this.#save();
      return;
    }
    // 新进程起来了但版本没变、也找不到结果：不能一直显示「重启中」。
    this.state.job = {
      ...job,
      phase: 'error',
      error: `更新后版本仍是 ${this.version}，替换没有生效`,
      message: '更新未生效',
      updatedAt: now()
    };
    this.state.lastResult = { ok: false, version: job.version, error: '替换没有生效，版本未变化', at: now() };
    await this.#save();
  }

  async summary() {
    const latest = this.state.latest;
    const newer = Boolean(latest && compareVersions(latest.version, this.version) > 0);
    const overwrite = this.#overwriteAvailable(latest);
    const available = newer || overwrite;
    const latestStatus = !latest
      ? 'unknown'
      : newer
        ? 'newer'
        : overwrite
          ? 'overwrite'
          : compareVersions(latest.version, this.version) === 0
            ? 'same'
            : 'older';
    return {
      currentVersion: this.version,
      flavor: this.state.flavor,
      flavorLabel: { green: '完整绿色包', nosource: '无源包', arm64: 'DSPlayer arm64 包' }[this.state.flavor] || this.state.flavor,
      repo: this.repo,
      htmlUrl: latest?.htmlUrl || `https://github.com/${this.repo.owner}/${this.repo.repo}/releases`,
      latest,
      latestStatus,
      overwriteAvailable: overwrite,
      installedAt: this.state.installedAt || '',
      updateAvailable: available,
      checkedAt: this.state.checkedAt || '',
      autoCheck: this.state.autoCheck !== false,
      autoApply: Boolean(this.state.autoApply),
      intervalMs: this.intervalMs,
      job: this.state.job,
      lastResult: this.state.lastResult,
      history: Array.isArray(this.state.history) ? this.state.history.slice(0, 8) : [],
      phases: [...PHASES]
    };
  }

  async #fetch(url, opts = {}) {
    const fn = this.fetchImpl || fetch;
    return fn(url, opts);
  }

  async #release() {
    try {
      return await this.#releaseApi();
    } catch (err) {
      // GitHub API 对匿名 IP 的限额很低，云主机经常 403。公开 Release 页
      // 不受 API 限额影响；再从 expanded_assets 读官方 sha256，
      // 拿不到摘要时只允许检查，apply 仍会被校验闸门拦下。
      if (!/GitHub API (403|429)|rate limit|API rate limit/i.test(String(err.message || ''))) throw err;
      const fallback = await this.#releasePublic().catch((err2) => {
        throw new Error(`${err.message}；公开 Release 页兜底也失败：${err2.message}`);
      });
      this.logger?.warn?.('GitHub API 限流，改用公开 Release 页兜底', { tag: fallback.tag });
      return fallback;
    }
  }

  async #releaseApi() {
    const url = `https://api.github.com/repos/${this.repo.owner}/${this.repo.repo}/releases/latest`;
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'wanyuan-self-update',
      ...(token() ? { Authorization: `Bearer ${token()}` } : {})
    };
    const res = await this.#fetch(url, { headers, signal: AbortSignal.timeout(25_000), redirect: 'follow' });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const remain = res.headers.get('x-ratelimit-remaining');
      const hint = res.status === 403 && remain === '0' ? '（GitHub API 已限流，可配置 WANYUAN_GITHUB_TOKEN）' : '';
      let detail = body.replace(/\s+/g, ' ').trim();
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed.message === 'string') detail = parsed.message;
      } catch {
        /* 保留原文 */
      }
      throw new Error(`GitHub API ${res.status}${hint}${detail ? `：${detail.slice(0, 160)}` : ''}`);
    }
    const data = await res.json();
    const tag = cleanVersion(data.tag_name || data.name || '');
    if (!tag) throw new Error('Release 缺少版本号');
    return { data, tag, assets: Array.isArray(data.assets) ? data.assets : [] };
  }

  /**
   * 公开仓 Release 页兜底：`/releases/latest` 只跳到“最新正式版”，
   * 不会像 atom 那样把预发布分支（v3.7.9）当成最新。
   */
  async #releasePublic() {
    const latestPage = `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/latest`;
    const res = await this.#fetch(latestPage, {
      headers: { Accept: 'text/html', 'User-Agent': 'wanyuan-self-update' },
      signal: AbortSignal.timeout(25_000),
      redirect: 'follow'
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const finalUrl = String(res.url || '');
    const tag = cleanVersion(finalUrl.match(/\/releases\/tag\/([^/?#]+)/)?.[1] || '');
    if (!tag) throw new Error('Release 页没有跳到版本标签');
    const htmlUrl = `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/tag/v${tag}`;
    const expanded = `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/expanded_assets/v${tag}`;
    let assets = [];
    try {
      const page = await this.#fetch(expanded, {
        headers: { Accept: 'text/html', 'User-Agent': 'wanyuan-self-update' },
        signal: AbortSignal.timeout(25_000),
        redirect: 'follow'
      });
      if (page.ok) assets = parsePublicAssets(await page.text());
    } catch {
      /* 公开资产页拿不到时仍可检查，只是 apply 会因为没有 digest 被拦下 */
    }
    if (!assets.length) {
      const flavor = this.state.flavor || (await this.detectFlavor());
      const assetName = `wanyuan-${tag}-${flavor}.zip`;
      assets = [{
        name: assetName,
        size: 0,
        digest: '',
        updated_at: '',
        browser_download_url: `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/download/v${tag}/${assetName}`
      }];
    }
    return {
      data: { tag_name: `v${tag}`, name: `v${tag}`, html_url: htmlUrl, published_at: '', body: '' },
      tag,
      assets,
      fallback: 'public'
    };
  }

  async #selectAsset(assets, version) {
    const flavor = this.state.flavor || (await this.detectFlavor());
    // 安装形态决定包：绿色包不接受无源包，避免一次更新把内置源悄悄清空。
    const order = [flavor];
    for (const f of order) {
      const name = `wanyuan-${version}-${f}.zip`;
      const hit = assets.find((a) => a.name === name);
      if (hit) return { asset: hit, flavor: f };
    }
    throw new Error(`Release ${version} 没有当前安装形态（${flavor}）可用的包；已尝试：${order.map((f) => `wanyuan-${version}-${f}.zip`).join(' / ')}`);
  }

  async check() {
    if (this.busy) return this.summary();
    this.busy = true;
    const activeJob = this.state.job?.phase && !['done', 'error', 'idle'].includes(this.state.job.phase) ? this.state.job : null;
    this.state.job = activeJob;
    try {
      const { data, tag, assets, fallback } = await this.#release();
      const { asset, flavor } = await this.#selectAsset(assets, tag);
      const latest = {
        version: tag,
        tag: data.tag_name || tag,
        name: data.name || tag,
        assetName: asset.name,
        flavor,
        size: Number(asset.size) || 0,
        sizeText: fmtBytes(asset.size),
        digest: String(asset.digest || ''),
        digestMissing: !String(asset.digest || '').startsWith('sha256:'),
        source: fallback || 'api',
        url: asset.browser_download_url || asset.url,
        assetUpdatedAt: asset.updated_at || '',
        publishedAt: data.published_at || '',
        htmlUrl: data.html_url || `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/tag/${data.tag_name || tag}`,
        body: String(data.body || '').slice(0, 4_000),
        checkedAt: now()
      };
      this.state.latest = latest;
      this.state.checkedAt = now();
      this.state.job = activeJob;
      await this.#save();
      return this.summary();
    } catch (err) {
      this.state.checkedAt = now();
      if (!activeJob) {
        this.state.job = {
          id: `check-${Date.now()}`,
          phase: 'error',
          error: err.message,
          message: '检查更新失败',
          updatedAt: now()
        };
      }
      await this.#save().catch(() => {});
      throw err;
    } finally {
      this.busy = false;
    }
  }

  async apply() {
    if (this.busy) throw new Error('已有检查或更新任务在进行');
    const running = this.state.job?.phase;
    if (running && !['done', 'error', 'idle'].includes(running)) throw new Error('已有更新任务在进行');
    const job = {
      id: `up-${Date.now().toString(36)}`,
      phase: 'downloading',
      fromVersion: this.version,
      version: '',
      assetName: '',
      progress: 0,
      received: 0,
      total: 0,
      message: '准备下载',
      startedAt: now(),
      updatedAt: now(),
      error: ''
    };
    this.state.job = job;
    this.busy = true;
    this.#save().catch(() => {});
    this.#run(job).catch((err) => {
      this.logger?.warn?.('自更新任务失败', { err: err.message });
    });
    return { accepted: true, job };
  }

  async #progress(job, patch, force = false) {
    Object.assign(job, patch, { updatedAt: now() });
    const t = Date.now();
    if (!force && job._lastSave && t - job._lastSave < 600) return;
    job._lastSave = t;
    await this.#save().catch(() => {});
  }

  async #run(job) {
    let dir = '';
    try {
      let latest = this.state.latest;
      if (!latest || !this.#canApply(latest)) {
        this.busy = false;
        await this.check();
        this.busy = true;
        latest = this.state.latest;
      }
      if (!latest) throw new Error('没有可用的 Release 信息');
      if (!this.#canApply(latest)) {
        await this.#progress(job, { phase: 'done', progress: 100, message: '已经是最新版本' }, true);
        this.busy = false;
        return;
      }
      Object.assign(job, {
        version: latest.version,
        assetName: latest.assetName,
        assetUpdatedAt: latest.assetUpdatedAt || '',
        total: latest.size,
        phase: 'downloading',
        message: `正在下载 ${latest.assetName}`
      });
      await this.#progress(job, {}, true);

      dir = path.join(this.updateRoot, `${latest.version}-${job.id}`);
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, latest.assetName);
      const downloaded = await this.#downloadBest(latest, file, job);
      if (latest.size && downloaded.size !== latest.size) throw new Error(`下载大小不符：${downloaded.size} != ${latest.size}`);

      await this.#progress(job, { phase: 'verifying', progress: 88, message: '校验 SHA256' }, true);
      const buf = await fs.readFile(file);
      if (buf.length > MAX_PACKAGE) throw new Error('发布包超过大小上限');
      const digest = sha256(buf);
      if (latest.digest?.startsWith('sha256:')) {
        if (latest.digest.slice(7) !== digest) throw new Error(`发布包 SHA256 校验失败：${digest}`);
      } else {
        throw new Error('Release 资产没有 sha256 digest，拒绝自动更新');
      }
      job.digest = digest;

      await this.#progress(job, { phase: 'extracting', progress: 92, message: '解包并核对版本' }, true);
      const entries = listZip(buf);
      if (!entries.length) throw new Error('发布包为空');
      const extractDir = path.join(dir, 'stage');
      await fs.rm(extractDir, { recursive: true, force: true });
      await extractZip(buf, extractDir);
      let stageRoot = extractDir;
      const nested = path.join(extractDir, 'wanyuan');
      if (await fs.stat(path.join(nested, 'package.json')).then((s) => s.isFile()).catch(() => false)) stageRoot = nested;
      const pkg = JSON.parse(await fs.readFile(path.join(stageRoot, 'package.json'), 'utf8'));
      if (cleanVersion(pkg.version) !== cleanVersion(latest.version)) {
        throw new Error(`发布包版本 ${pkg.version} 与 Release ${latest.version} 不一致`);
      }
      for (const rel of ['src/index.js', 'package.json']) {
        const ok = await fs.stat(path.join(stageRoot, rel)).then((s) => s.isFile()).catch(() => false);
        if (!ok) throw new Error(`发布包缺少 ${rel}`);
      }
      await fs.writeFile(path.join(dir, 'digest.txt'), `${digest}  ${latest.assetName}\n`, 'utf8');

      const jobFile = path.join(dir, 'job.json');
      const logFile = path.join(this.updateRoot, 'update.log');
      const resultFile = path.join(this.updateRoot, 'result.json');
      const payload = {
        root: this.root,
        stageRoot,
        fromVersion: this.version,
        version: latest.version,
        assetName: latest.assetName,
        digest,
        jobId: job.id,
        pid: process.pid,
        pidFile: path.join(this.root, '.runtime', 'serve.pid'),
        entry: 'src/index.js',
        args: process.argv.slice(2),
        waitMs: 90_000,
        logFile,
        resultFile
      };
      await fs.writeFile(jobFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      job.stageRoot = stageRoot;
      job.jobFile = jobFile;

      if (!this.onReadyToRestart) {
        await this.#progress(job, {
          phase: 'ready',
          progress: 96,
          message: '已下载并校验完成；当前运行方式没有自动重启入口，请手动重启服务完成替换'
        }, true);
        this.busy = false;
        return;
      }

      const runner = path.join(this.root, 'scripts', 'apply-update.mjs');
      const ok = await fs.stat(runner).then((s) => s.isFile()).catch(() => false);
      if (!ok) throw new Error('缺少 scripts/apply-update.mjs，无法安全替换');
      const child = spawn(process.execPath, [runner, jobFile], {
        cwd: this.root,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env }
      });
      child.unref();
      job.applyPid = child.pid;
      await this.#progress(job, {
        phase: 'restarting',
        progress: 98,
        message: '已交给更新进程，服务即将重启'
      }, true);
      this.busy = false;
      setTimeout(() => {
        Promise.resolve(this.onReadyToRestart?.()).catch((err) => this.logger?.warn?.('自更新重启失败', { err: err.message }));
      }, 900);
    } catch (err) {
      this.busy = false;
      const failed = {
        ...job,
        phase: 'error',
        error: err.message,
        message: `更新失败：${err.message}`,
        updatedAt: now()
      };
      this.state.job = failed;
      this.state.lastResult = { ok: false, version: job.version || '', error: err.message, at: now() };
      await this.#save().catch(() => {});
      this.logger?.warn?.('自更新失败', { err: err.message, dir });
    }
  }

  #headersFor(url, extra = {}) {
    // GitHub token 只发给 GitHub；第三方加速线路绝不能拿到凭证。
    const headers = {
      Accept: 'application/octet-stream',
      'User-Agent': 'wanyuan-self-update',
      ...extra
    };
    if (isGithubAsset(url) && token()) headers.Authorization = `Bearer ${token()}`;
    return headers;
  }

  #candidates(url) {
    if (!isGithubAsset(url)) {
      return [{ id: 'direct', label: 'GitHub 直连', url }];
    }
    const seen = new Set();
    const out = [];
    for (const mirror of this.mirrors) {
      const href = candidateUrl(mirror.prefix, url);
      if (seen.has(href)) continue;
      seen.add(href);
      out.push({ ...mirror, url: href });
    }
    return out;
  }

  /** 用 512KB Range 请求测真实吞吐和可用性，不把整个包拉下来。 */
  async #probeCandidate(candidate) {
    const started = Date.now();
    const res = await this.#fetch(candidate.url, {
      headers: this.#headersFor(candidate.url, { Range: `bytes=0-${PROBE_BYTES - 1}` }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      redirect: 'follow'
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
    if (!reader) throw new Error('响应没有可读内容');
    let received = 0;
    let signatureOk = false;
    try {
      while (received < PROBE_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value || []);
        if (!signatureOk) {
          // 加速站偶尔会用 200 返回拦截页/说明页，必须确认真的是 zip。
          if (chunk.length < 4 || chunk[0] !== 0x50 || chunk[1] !== 0x4b) throw new Error('返回内容不是 zip');
          signatureOk = true;
        }
        received += chunk.length;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const ms = Math.max(1, Date.now() - started);
    if (!received) throw new Error('没有收到数据');
    return { ...candidate, ms, bytes: received, kbps: Math.round(received / ms) };
  }

  async #rankCandidates(url, job) {
    const candidates = this.#candidates(url);
    if (candidates.length <= 1) return candidates;
    await this.#progress(job, {
      phase: 'downloading',
      progress: Math.max(1, Number(job.progress) || 0),
      message: `正在测速 ${candidates.length} 条下载线路，自动选择最快的一条…`
    }, true);
    const probed = await Promise.all(candidates.map((c) => this.#probeCandidate(c).catch((err) => ({
      ...c,
      ms: Number.POSITIVE_INFINITY,
      probeError: err.message
    }))));
    const ok = probed.filter((c) => !c.probeError).sort((a, b) => (b.kbps || 0) - (a.kbps || 0) || a.ms - b.ms);
    const failed = probed.filter((c) => c.probeError);
    this.logger?.info?.('自更新线路测速完成', {
      ok: ok.map((c) => `${c.label}:${c.kbps}KB/s`),
      failed: failed.map((c) => `${c.label}:${c.probeError}`)
    });
    job.probe = probed.map((c) => ({
      line: c.label,
      ms: Number.isFinite(c.ms) ? c.ms : null,
      kbps: Number.isFinite(c.kbps) ? c.kbps : null,
      error: c.probeError || ''
    }));
    // 全部测速失败时仍按内置顺序尝试，避免测速接口被墙但下载可用。
    return ok.length ? [...ok, ...failed] : candidates;
  }

  async #downloadBest(latest, file, job) {
    const ranked = await this.#rankCandidates(latest.url, job);
    let lastError = null;
    for (let i = 0; i < ranked.length; i += 1) {
      const candidate = ranked[i];
      const switching = i > 0;
      job.accelerator = candidate.label;
      job.acceleratorMs = Number.isFinite(candidate.ms) ? candidate.ms : null;
      const speed = Number.isFinite(candidate.kbps) ? ` · ${candidate.kbps} KB/s` : '';
      await this.#progress(job, {
        phase: 'downloading',
        progress: switching ? 1 : Math.max(1, Number(job.progress) || 0),
        received: switching ? 0 : job.received || 0,
        message: `${switching ? '线路失败，自动切换' : '已选最快线路'}：${candidate.label}${speed}，开始下载…`
      }, true);
      try {
        const stat = await this.#download(candidate.url, file, job, { label: candidate.label });
        if (latest.size && stat.size !== latest.size) {
          throw new Error(`下载大小不符：${stat.size} != ${latest.size}`);
        }
        return stat;
      } catch (err) {
        lastError = err;
        await fs.rm(file, { force: true }).catch(() => {});
        this.logger?.warn?.('自更新下载线路失败，尝试下一条', { line: candidate.label, err: err.message });
        if (i < ranked.length - 1) {
          await this.#progress(job, {
            phase: 'downloading',
            progress: 1,
            received: 0,
            message: `${candidate.label} 下载失败（${err.message}），自动切换下一条线路…`
          }, true);
        }
      }
    }
    throw new Error(`所有下载线路均失败${lastError ? `：${lastError.message}` : ''}`);
  }

  async #download(url, file, job, { label = 'GitHub 直连' } = {}) {
    const headers = this.#headersFor(url);
    const res = await this.#fetch(url, { headers, signal: AbortSignal.timeout(10 * 60_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`下载发布包失败：HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || job.total || 0;
    const fh = await fs.open(file, 'w');
    let received = 0;
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          received += chunk.length;
          if (received > MAX_PACKAGE) throw new Error('发布包超过大小上限');
          await fh.write(chunk);
          const progress = total ? Math.min(85, Math.round((received / total) * 85)) : Math.min(80, Math.round(received / 1024 / 1024));
          await this.#progress(job, {
            phase: 'downloading',
            progress,
            received,
            total,
            message: `正在通过 ${label} 下载 ${fmtBytes(received)}${total ? ` / ${fmtBytes(total)}` : ''}`
          });
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        received = buf.length;
        if (received > MAX_PACKAGE) throw new Error('发布包超过大小上限');
        await fh.write(buf);
      }
    } finally {
      await fh.close();
    }
    const stat = await fs.stat(file);
    return stat;
  }

  async setOptions({ autoCheck, autoApply } = {}) {
    if (typeof autoCheck === 'boolean') this.state.autoCheck = autoCheck;
    if (typeof autoApply === 'boolean') this.state.autoApply = autoApply;
    await this.#save();
    if (this.state.autoCheck !== false) this.startAutoCheck();
    else this.stop();
    return this.summary();
  }

  startAutoCheck() {
    if (this.timer || this.state.autoCheck === false) return;
    const tick = async () => {
      this.timer = null;
      try {
        await this.check();
        if (this.state.autoApply && this.#canApply(this.state.latest)) {
          const last = this.state.lastResult;
          // 失败后下个周期允许重试；成功后同一次资产不再重复更新。
          if (!last || last.version !== this.state.latest.version || last.ok === false) await this.apply();
        }
      } catch (err) {
        this.logger?.warn?.('自动检查更新失败', { err: err.message });
      } finally {
        this.startAutoCheck();
      }
    };
    this.timer = setTimeout(tick, Math.min(this.intervalMs, 3 * 60_000));
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
