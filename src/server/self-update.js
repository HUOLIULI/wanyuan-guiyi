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
    this.state = {
      version: STATE_VERSION,
      latest: null,
      checkedAt: '',
      autoCheck: conf.autoCheck !== false,
      autoApply: conf.autoApply === true,
      flavor: conf.flavor || '',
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
    await this.#reconcile();
    return this;
  }

  async #save() {
    await writeJsonAtomic(this.stateFile, this.state);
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
      // 版本已经对上就是成功了：即使 result.json 还是上一轮的残留，也不能让界面永远停在「重启中」。
      this.state.job = { ...job, phase: 'done', progress: 100, message: '更新完成，服务已重启', updatedAt: now() };
      this.state.lastResult = result && result.jobId === job.id ? result : { ok: true, version: job.version, at: now() };
      this.state.latest = this.state.latest ? { ...this.state.latest, applied: true } : this.state.latest;
      await this.#save();
      return;
    }
    if (result && result.ok === false) {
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
    const available = Boolean(latest && compareVersions(latest.version, this.version) > 0);
    const latestStatus = !latest
      ? 'unknown'
      : available
        ? 'newer'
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
      // GitHub API 对匿名 IP 的限额很低，云主机经常 403。Release 的 atom 页
      // 不受 API 限额影响，至少能把“有没有新版本、包叫什么”查出来；
      // 没有 API 的 sha256 digest 时只允许检查，apply 仍会被校验闸门拦下。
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
    const flavor = this.state.flavor || (await this.detectFlavor());
    const assetName = `wanyuan-${tag}-${flavor}.zip`;
    const htmlUrl = `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/tag/v${tag}`;
    return {
      data: { tag_name: `v${tag}`, name: `v${tag}`, html_url: htmlUrl, published_at: '', body: '' },
      tag,
      assets: [{
        name: assetName,
        size: 0,
        digest: '',
        browser_download_url: `https://github.com/${this.repo.owner}/${this.repo.repo}/releases/download/v${tag}/${assetName}`
      }],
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
      if (!latest || compareVersions(latest.version, this.version) <= 0) {
        this.busy = false;
        await this.check();
        this.busy = true;
        latest = this.state.latest;
      }
      if (!latest) throw new Error('没有可用的 Release 信息');
      if (compareVersions(latest.version, this.version) <= 0) {
        await this.#progress(job, { phase: 'done', progress: 100, message: '已经是最新版本' }, true);
        this.busy = false;
        return;
      }
      Object.assign(job, {
        version: latest.version,
        assetName: latest.assetName,
        total: latest.size,
        phase: 'downloading',
        message: `正在下载 ${latest.assetName}`
      });
      await this.#progress(job, {}, true);

      dir = path.join(this.updateRoot, `${latest.version}-${job.id}`);
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, latest.assetName);
      const downloaded = await this.#download(latest, file, job);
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

  async #download(latest, file, job) {
    const headers = {
      Accept: 'application/octet-stream',
      'User-Agent': 'wanyuan-self-update',
      ...(token() ? { Authorization: `Bearer ${token()}` } : {})
    };
    const res = await this.#fetch(latest.url, { headers, signal: AbortSignal.timeout(10 * 60_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`下载发布包失败：HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || latest.size || 0;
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
            message: `正在下载 ${fmtBytes(received)}${total ? ` / ${fmtBytes(total)}` : ''}`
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
        if (this.state.autoApply && this.state.latest && compareVersions(this.state.latest.version, this.version) > 0) {
          const last = this.state.lastResult;
          // 失败后下个周期允许重试；成功后同版本不再重复更新。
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
