/**
 * 内置音乐音源管理：把「随包音源」和「上游 Release 音源」放在同一处管理。
 *
 * 设计取舍：
 *   - 安装/更新只动 LX 源目录里的目标文件，先写临时文件、校验为合法 LX 脚本，再原子替换；
 *   - 版本、来源、摘要和最近一次错误写在 config/music-sources.json，重启不丢；
 *   - 永远不覆盖用户自己放进来的其它源，也不改用户对某个源的启停选择；
 *   - GitHub API 限流时保留上次结果并明确报错，不假装「已是最新」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from '../core/atomic.js';
import { BUNDLED_MUSIC_SOURCES, ensureMusicSource, parseSourceMeta, supportedSourcesOf, validateSourceScript } from './music-bootstrap.js';
import { cleanVersion, compareVersions } from '../core/version.js';

const STATE_VERSION = 1;
const MAX_SOURCE = 5 * 1024 * 1024;
const DEFAULT_INTERVAL = 12 * 60 * 60 * 1000;

function now() {
  return new Date().toISOString();
}

function token() {
  return process.env.WANYUAN_GITHUB_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

function headers(extra = {}) {
  const t = token();
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'wanyuan-music-source',
    ...(t ? { Authorization: `Bearer ${t}` } : {}),
    ...extra
  };
}

function httpError(res, text = '') {
  const remain = res.headers.get('x-ratelimit-remaining');
  const hint = res.status === 403 && remain === '0' ? '（GitHub API 已限流，可配置 WANYUAN_GITHUB_TOKEN）' : '';
  let detail = String(text || '').replace(/\s+/g, ' ').trim();
  try {
    const body = JSON.parse(text);
    if (body && typeof body.message === 'string') detail = body.message;
  } catch {
    /* 不是 JSON，保留原文 */
  }
  return new Error(`GitHub API ${res.status}${hint}${detail ? `：${detail.slice(0, 160)}` : ''}`);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export class MusicSourceManager {
  constructor({ root, configDir, logger = null, fetchImpl = null, config = null } = {}) {
    this.root = root;
    this.configDir = configDir || path.join(root, 'config');
    this.logger = logger;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : fetch;
    this.config = config || {};
    this.stateFile = path.join(this.configDir, 'music-sources.json');
    this.state = { version: STATE_VERSION, sources: {}, autoCheck: true, autoApply: false, checkedAt: '', error: '' };
    this.busy = new Set();
    this.timer = null;
  }

  get lxRoot() {
    return path.join(this.root, 'data', 'modules', 'music', 'lx', 'users', 'source', 'wanyuan');
  }

  get metaFile() {
    return path.join(this.lxRoot, 'sources.json');
  }

  async load() {
    const raw = await fs.readFile(this.stateFile, 'utf8').then(JSON.parse).catch(() => null);
    if (raw && typeof raw === 'object') {
      this.state = {
        ...this.state,
        ...raw,
        sources: raw.sources && typeof raw.sources === 'object' ? raw.sources : {}
      };
    }
    await ensureMusicSource({ root: this.root, logger: this.logger }).catch((err) => {
      this.logger?.warn?.('音乐音源补齐失败', { err: err.message });
    });
    return this;
  }

  async #save() {
    await writeJsonAtomic(this.stateFile, this.state);
  }

  async #meta() {
    const raw = await fs.readFile(this.metaFile, 'utf8').then(JSON.parse).catch(() => []);
    return Array.isArray(raw) ? raw : [];
  }

  async #writeMeta(list) {
    await fs.mkdir(path.dirname(this.metaFile), { recursive: true });
    const tmp = `${this.metaFile}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, this.metaFile);
  }

  #def(id) {
    return BUNDLED_MUSIC_SOURCES.find((x) => x.id === id) || null;
  }

  async list() {
    const meta = await this.#meta();
    const byId = new Map(meta.map((x) => [x?.id, x]));
    const out = [];
    for (const def of BUNDLED_MUSIC_SOURCES) {
      const file = path.join(this.lxRoot, def.id);
      const stat = await fs.stat(file).catch(() => null);
      let text = '';
      if (stat?.isFile()) text = await fs.readFile(file, 'utf8').catch(() => '');
      const parsed = text ? parseSourceMeta(text) : {};
      const entry = byId.get(def.id) || null;
      const st = this.state.sources[def.id] || {};
      const installedVersion = cleanVersion(parsed.version || entry?.version || '');
      const latestVersion = cleanVersion(st.latest?.version || '');
      const updatable = Boolean(def.repo && st.latest && latestVersion && compareVersions(latestVersion, installedVersion) > 0);
      out.push({
        id: def.id,
        name: parsed.name || entry?.name || def.name,
        version: installedVersion || '0.0.0',
        author: parsed.author || entry?.author || '',
        description: parsed.description || entry?.description || '',
        homepage: parsed.homepage || entry?.homepage || '',
        license: parsed.license || '',
        supportedSources: entry?.supportedSources?.length ? entry.supportedSources : supportedSourcesOf(def.id, text),
        enabled: entry ? entry.enabled !== false : true,
        installed: Boolean(stat?.isFile()),
        size: stat?.size || 0,
        mtime: stat ? stat.mtime.toISOString() : '',
        sha256: text ? sha256(text) : '',
        bundled: true,
        upstream: def.repo
          ? {
              provider: def.repo.provider,
              repo: def.repo.label,
              url: `https://github.com/${def.repo.owner}/${def.repo.repo}`,
              latest: st.latest || null,
              checkedAt: st.checkedAt || '',
              updatedAt: st.updatedAt || '',
              updatable,
              status: st.error ? 'error' : updatable ? 'behind' : st.latest ? 'current' : 'unknown',
              error: st.error || ''
            }
          : null,
        backup: st.backup || ''
      });
    }
    return out;
  }

  async setEnabled(id, enabled) {
    const def = this.#def(id);
    if (!def) throw new Error(`没有这个内置音源：${id}`);
    const list = await this.#meta();
    const entry = list.find((x) => x.id === id);
    if (!entry) throw new Error(`音源尚未安装：${id}`);
    entry.enabled = Boolean(enabled);
    await this.#writeMeta(list);
    return { id, enabled: entry.enabled };
  }

  async #latest(def) {
    const repo = def.repo;
    if (!repo) return null;
    const res = await this.fetchImpl(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases/latest`, {
      headers: headers(),
      signal: AbortSignal.timeout(25_000),
      redirect: 'follow'
    });
    if (!res.ok) throw httpError(res, await res.text().catch(() => ''));
    const data = await res.json();
    const tag = cleanVersion(data.tag_name || data.name || '');
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const asset = assets.find((a) => repo.asset.test(String(a.name || ''))) || null;
    if (!asset) throw new Error(`上游 Release ${tag || '?'} 没有匹配 ${repo.asset} 的资产`);
    return {
      version: tag,
      tag: data.tag_name || tag,
      assetName: asset.name,
      size: Number(asset.size) || 0,
      digest: String(asset.digest || ''),
      url: asset.browser_download_url || asset.url,
      apiUrl: asset.url,
      publishedAt: data.published_at || '',
      htmlUrl: data.html_url || `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(tag)}`,
      name: data.name || tag
    };
  }

  async check(id = '') {
    const defs = id ? [this.#def(id)].filter(Boolean) : BUNDLED_MUSIC_SOURCES.filter((x) => x.repo);
    if (id && !defs.length) throw new Error(`没有这个内置音源：${id}`);
    const results = [];
    for (const def of defs) {
      if (this.busy.has(def.id)) {
        results.push({ id: def.id, skipped: true, reason: 'busy' });
        continue;
      }
      this.busy.add(def.id);
      try {
        const latest = await this.#latest(def);
        const st = this.state.sources[def.id] || {};
        this.state.sources[def.id] = {
          ...st,
          latest,
          checkedAt: now(),
          error: ''
        };
        results.push({ id: def.id, latest, ok: true });
      } catch (err) {
        const st = this.state.sources[def.id] || {};
        this.state.sources[def.id] = {
          ...st,
          checkedAt: now(),
          error: err.message
        };
        results.push({ id: def.id, ok: false, error: err.message });
      } finally {
        this.busy.delete(def.id);
      }
    }
    this.state.checkedAt = now();
    await this.#save();
    return { checkedAt: this.state.checkedAt, results, sources: await this.list() };
  }

  async #download(latest) {
    if (!latest?.url) throw new Error('没有可下载的上游资产地址');
    if (!String(latest.digest || '').startsWith('sha256:')) throw new Error('上游资产没有 sha256 digest，拒绝更新');
    if (latest.size > MAX_SOURCE) throw new Error(`上游音源超过 ${MAX_SOURCE} 字节`);
    const res = await this.fetchImpl(latest.url, {
      headers: headers({ Accept: 'application/octet-stream' }),
      signal: AbortSignal.timeout(60_000),
      redirect: 'follow'
    });
    if (!res.ok) throw httpError(res, await res.text().catch(() => ''));
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_SOURCE) throw new Error(`上游音源大小异常：${buf.length}`);
    if (latest.size && buf.length !== latest.size) throw new Error(`上游音源大小不符：${buf.length} != ${latest.size}`);
    const digest = sha256(buf);
    if (latest.digest?.startsWith('sha256:') && latest.digest.slice(7) !== digest) {
      throw new Error(`上游音源 SHA256 校验失败：${digest}`);
    }
    return { buf, digest };
  }

  async update(id) {
    const def = this.#def(id);
    if (!def?.repo) throw new Error(`音源 ${id} 没有绑定上游`);
    if (this.busy.has(id)) throw new Error(`音源 ${id} 正在检查/更新，稍后再试`);
    this.busy.add(id);
    try {
      const latest = await this.#latest(def);
      const file = path.join(this.lxRoot, id);
      const current = await fs.readFile(file, 'utf8').catch(() => '');
      const currentMeta = current ? parseSourceMeta(current) : {};
      if (!current && !latest) throw new Error('本地音源不存在，且上游没有可用资产');
      if (current && compareVersions(latest.version, currentMeta.version) <= 0) {
        return { id, updated: false, version: currentMeta.version, message: '已经是最新' };
      }
      const { buf, digest } = await this.#download(latest);
      const text = buf.toString('utf8');
      validateSourceScript(text);
      const parsed = parseSourceMeta(text);
      if (!parsed.name) throw new Error('上游音源缺少 @name');
      if (latest.version && parsed.version && compareVersions(parsed.version, latest.version) !== 0) {
        throw new Error(`上游资产版本 ${parsed.version} 与 Release ${latest.version} 不一致`);
      }

      const backupDir = path.join(this.root, 'data', 'modules', 'music', 'source-backups', id.replace(/[\\/:*?"<>|]/g, '_'));
      await fs.mkdir(backupDir, { recursive: true });
      const backupFile = path.join(backupDir, `${cleanVersion(currentMeta.version) || 'unknown'}-${Date.now()}.js`);
      if (current) await fs.writeFile(backupFile, current, 'utf8');

      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, text, 'utf8');
      await fs.rename(tmp, file);

      const list = await this.#meta();
      let entry = list.find((x) => x.id === id);
      if (!entry) {
        entry = { id, enabled: true, supportedSources: supportedSourcesOf(id, text), uploadTime: now() };
        list.push(entry);
      }
      Object.assign(entry, {
        name: parsed.name,
        version: parsed.version || latest.version,
        author: parsed.author || entry.author || '',
        description: parsed.description || entry.description || '',
        homepage: parsed.homepage || entry.homepage || '',
        size: buf.length,
        supportedSources: entry.supportedSources?.length ? entry.supportedSources : supportedSourcesOf(id, text),
        uploadTime: now()
      });
      await this.#writeMeta(list);

      const st = this.state.sources[id] || {};
      this.state.sources[id] = {
        ...st,
        latest,
        checkedAt: now(),
        updatedAt: now(),
        installedVersion: parsed.version || latest.version,
        digest,
        backup: backupFile,
        error: ''
      };
      await this.#save();
      this.logger?.info?.('音乐音源已更新', { id, version: parsed.version, digest });
      return {
        id,
        updated: true,
        version: parsed.version || latest.version,
        digest,
        backup: backupFile,
        message: `已更新到 ${parsed.version || latest.version}`
      };
    } catch (err) {
      const st = this.state.sources[id] || {};
      this.state.sources[id] = { ...st, error: err.message, checkedAt: now() };
      await this.#save().catch(() => {});
      throw err;
    } finally {
      this.busy.delete(id);
    }
  }

  async rollback(id) {
    const st = this.state.sources[id] || {};
    if (!st.backup) throw new Error('没有可回滚的备份');
    const file = path.join(this.lxRoot, id);
    const text = await fs.readFile(st.backup, 'utf8');
    validateSourceScript(text);
    const parsed = parseSourceMeta(text);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, text, 'utf8');
    await fs.rename(tmp, file);
    const list = await this.#meta();
    const entry = list.find((x) => x.id === id);
    if (entry) {
      Object.assign(entry, {
        version: parsed.version || entry.version,
        name: parsed.name || entry.name,
        size: Buffer.byteLength(text),
        uploadTime: now()
      });
      await this.#writeMeta(list);
    }
    this.state.sources[id] = { ...st, updatedAt: now(), installedVersion: parsed.version, error: '' };
    await this.#save();
    return { id, rolledBack: true, version: parsed.version };
  }

  startAutoCheck() {
    const conf = this.config?.musicSources || {};
    const interval = Number(conf.intervalMs) || DEFAULT_INTERVAL;
    if (this.timer || conf.autoCheck === false || this.state.autoCheck === false) return;
    const schedule = (ms) => {
      this.timer = setTimeout(async () => {
        this.timer = null;
        try {
          await this.check();
        } catch (err) {
          this.logger?.warn?.('音乐音源自动检查失败', { err: err.message });
        } finally {
          if (this.state.autoCheck !== false) schedule(interval);
        }
      }, ms);
      this.timer.unref?.();
    };
    // 启动后先等几分钟，避免和模块首启抢网络；之后按配置周期跑。
    schedule(Math.min(interval, 3 * 60_000));
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
