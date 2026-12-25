/**
 * 猫源（CatVod / T3）的配置与 bundle 缓存。
 *
 * 一个「猫源」就是一个 index.js.md5 地址：
 *   - 同级 index.js 才是本体，.md5 只是 32 位校验值
 *   - 本体常被伪装成图片（302 到 xxx.jpg，Content-Type: image/jpeg），内容是 JS
 *   - 所以拉取必须 ① 先取 md5 ② 再取本体（跟随 302）③ 校验 md5 再落盘
 *
 * 落盘位置 <configDir>/catvod/<id>.cjs：绿色包带上就能离线跑，不依赖再下载。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from '../core/atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { fetchText } from '../core/safe-fetch.js';
import { AppError, ErrorCode } from '../core/errors.js';

const MD5_RE = /^[0-9a-f]{32}$/i;
const TRUST_VERSION = 1;
// 信任库损坏时不能「当作没有钉过」直接放行：那等于把信任闸门静默关掉。
// 只有文件不存在（首次使用）才初始化为空；解析失败走 trustBroken 并 fail-closed。

export const DEFAULT_CAT_CONFIG = {
  version: 1,
  enabled: true,
  basePort: 9301,
  hosts: []
};

export class CatVodStore {
  constructor({ configDir = 'config', logger = null, config = null, allowPrivate = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    // fileConfig（config/sources.json）里的 catvod.allowedHosts/blockedHosts。
    // 允许显式配置局域网源；默认仍走 SSRF 私网拦截。
    this.fileConfig = config && typeof config === 'object' ? config : {};
    this.allowPrivate = allowPrivate === null
      ? (this.fileConfig.catvod?.allowPrivate === true || this.fileConfig.allowPrivate === true)
      : allowPrivate === true;
    this.dir = path.join(configDir, 'catvod');
    this.file = path.join(configDir, 'catvod.json');
    this.trustFile = path.join(configDir, 'catvod-trust.json');
    this.state = structuredClone(DEFAULT_CAT_CONFIG);
    this.trust = { version: TRUST_VERSION, hosts: {} };
    this.trustLoaded = false;
    this.trustBroken = '';
    // 最近一次摘要不一致的新下载，仅内存态，给管理台「放行」按钮提供可行动信息。
    this.pendingTrust = new Map();
  }

  async load() {
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const data = JSON.parse(text);
      this.state = { ...structuredClone(DEFAULT_CAT_CONFIG), ...data };
      if (!Array.isArray(this.state.hosts)) this.state.hosts = [];
    } catch {
      this.state = structuredClone(DEFAULT_CAT_CONFIG);
      await this.save().catch(() => {});
    }
    await this.#loadTrust();
    return this.state;
  }

  async #loadTrust() {
    if (this.trustLoaded) return;
    this.trustLoaded = true;
    let raw;
    try {
      raw = await fs.readFile(this.trustFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        this.trust = { version: TRUST_VERSION, hosts: {} };
        return;
      }
      this.trustBroken = `信任库读取失败：${err?.message || err}`;
      this.logger?.error?.(this.trustBroken);
      return;
    }
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !data.hosts || typeof data.hosts !== 'object' || Array.isArray(data.hosts)) {
        throw new Error('格式不是 {version, hosts:{}}');
      }
      this.trust = { version: TRUST_VERSION, hosts: data.hosts };
    } catch (err) {
      // 保留原文件不动（原子写有 .bak，但这里不擅自修复），后续下载一律 fail-closed。
      this.trustBroken = `信任库格式损坏：${err?.message || err}；请人工修复或删除 ${this.trustFile} 后重新建立信任`;
      this.logger?.error?.(this.trustBroken);
    }
  }

  async #saveTrust() {
    await writeJsonAtomic(this.trustFile, this.trust, { backup: true });
  }

  async #trustRecord(id) {
    await this.#loadTrust();
    if (this.trustBroken) {
      throw new AppError(ErrorCode.INTERNAL, this.trustBroken, 500, { code: 'CAT_TRUST_BROKEN' });
    }
    return this.trust.hosts[id] || null;
  }

  /** 主机允许/拒绝名单；拒绝优先。配置缺失时拒绝名单为空、允许名单为空表示不限制。 */
  #hostPolicy(host = {}) {
    const cat = this.fileConfig.catvod && typeof this.fileConfig.catvod === 'object' ? this.fileConfig.catvod : {};
    const state = this.state || {};
    const pick = (key) => {
      const fromFile = cat[key];
      const fromState = state[key];
      const list = Array.isArray(fromFile) ? fromFile : (Array.isArray(fromState) ? fromState : []);
      return list.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
    };
    const blocked = pick('blockedHosts');
    const allowed = pick('allowedHosts');
    const hostName = String(host.sourceHost || urlHostOf(host.url) || '').toLowerCase();
    const blockedPattern = blocked.find((p) => hostMatches(hostName, p));
    if (blockedPattern) {
      return { allowed: false, blocked: true, pattern: blockedPattern, host: hostName };
    }
    if (allowed.length && !allowed.some((p) => hostMatches(hostName, p))) {
      return { allowed: false, blocked: false, pattern: '', host: hostName };
    }
    return { allowed: true, blocked: false, pattern: '', host: hostName };
  }

  /** 供路由/管理台读取当前主机策略判定（不发网络请求）。 */
  hostPolicySummary(id) {
    const host = this.host(id);
    if (!host) return null;
    const p = this.#hostPolicy(host);
    return { host: p.host, allowed: p.allowed, blocked: p.blocked, pattern: p.pattern };
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  get hosts() {
    return this.state.hosts;
  }

  get(basePort) {
    if (basePort) this.state.basePort = basePort;
    return this.state;
  }

  host(id) {
    return this.state.hosts.find((h) => h.id === id) || null;
  }

  bundlePath(id) {
    return path.join(this.dir, `${sanitizeId(id)}.cjs`);
  }

  /** 追加或更新一个上游；同 id 覆盖，返回落库后的记录。 */
  async upsert(input = {}) {
    const url = String(input.url || '').trim();
    if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '猫源缺少地址', 400);
    // 同一个地址只能有一个实例：手动加过一次、又通过订阅拉一次，
    // 按 URL 派生 id 会得到两个（xuenai / ghfast-xuenai），面板上就是「8 个实例、6 个源」
    const same = this.state.hosts.find((h) => normUrl(h.url) === normUrl(url));
    const id = sanitizeId(input.id || same?.id || deriveId(url) || `cat-${Date.now()}`);
    const prev = this.host(id);
    const next = {
      id,
      name: String(input.name || prev?.name || id).trim(),
      url,
      enabled: input.enabled !== undefined ? !!input.enabled : prev?.enabled !== false,
      // 带 basic auth 的地址拆出来，落到请求头里，避免把密码留在 URL 上
      auth: input.auth !== undefined ? String(input.auth || '') : prev?.auth || authOf(url),
      note: String(input.note ?? prev?.note ?? ''),
      port: Number(input.port || prev?.port || 0) || 0,
      addedAt: prev?.addedAt || new Date().toISOString(),
      // 来源主机与首次来源时间：信任审计、允许/拒绝名单、面板展示共用。
      // 换 URL 时主机随新 URL 更新；firstSourceAt 只在首次建立时写一次。
      sourceHost: urlHostOf(url) || prev?.sourceHost || '',
      firstSourceAt: prev?.firstSourceAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    if (prev) Object.assign(prev, next);
    else this.state.hosts.push(next);
    await this.save();
    return this.host(id);
  }

  async remove(id) {
    const before = this.state.hosts.length;
    this.state.hosts = this.state.hosts.filter((h) => h.id !== id);
    if (this.state.hosts.length === before) return false;
    await this.save();
    await fs.rm(this.bundlePath(id), { force: true }).catch(() => {});
    this.pendingTrust.delete(id);
    // 信任记录（含放行 history）刻意保留：删除实例后若重新添加同一 id，
    // 仍能识别摘要变更；它不含 URL 凭据，只有主机名与哈希。
    return true;
  }

  /** 信任摘要与最近一次待放行变更（管理台 GET /api/v1/cat 用，纯同步）。 */
  trustSummary(id) {
    const rec = this.trust?.hosts?.[id] || null;
    const pending = this.pendingTrust.get(id) || null;
    const host = this.host(id);
    return {
      hostId: id,
      pinned: Boolean(rec),
      sha256: rec?.sha256 || '',
      md5: rec?.md5 || '',
      size: Number(rec?.size) || 0,
      rawSha256: rec?.rawSha256 || '',
      urlHost: rec?.urlHost || host?.sourceHost || '',
      pinnedAt: rec?.pinnedAt || '',
      updatedAt: rec?.updatedAt || '',
      historyCount: Array.isArray(rec?.history) ? rec.history.length : 0,
      lastHistory: Array.isArray(rec?.history) && rec.history.length ? rec.history[rec.history.length - 1] : null,
      history: Array.isArray(rec?.history) ? rec.history : [],
      pending,
      policy: host ? this.hostPolicySummary(id) : null
    };
  }

  /**
   * 确保本体已就位且通过校验。有缓存且同源 md5 一致就不再下载（除非 force）。
   *
   * 信任优先级：
   *   1. 来源主机名单（blocked 优先于 allowed），命中直接 403，不发请求；
   *   2. 同源 index.js.md5 只做传输完整性校验（它和脚本来自同一地址，不能当信任锚）；
   *   3. config/catvod-trust.json 里首次钉住的执行体 sha256 才是信任锚：
   *      不一致一律拒绝落盘/加载，只有显式 approve（带原因）才更新。
   *
   * 返回 { path, md5, sha256, size, cached, expect, patched, trustVerified, approved }。
   */
  async ensureBundle(host, { force = false, approve = null } = {}) {
    if (!host) throw new AppError(ErrorCode.NOT_FOUND, '猫源不存在', 404);
    const policy = this.#hostPolicy(host);
    if (!policy.allowed) {
      const msg = policy.blocked
        ? `猫源来源主机 ${policy.host || '?'} 命中拒绝名单（${policy.pattern}），已拒绝下载与加载；如确需放行，请先调整 config 中 catvod.blockedHosts`
        : `猫源来源主机 ${policy.host || '?'} 不在允许名单（catvod.allowedHosts）内，已拒绝下载与加载`;
      this.#markPending(host.id, { kind: 'host-policy', message: msg, at: new Date().toISOString(), policy });
      throw new AppError(ErrorCode.FORBIDDEN, msg, 403, { code: 'CAT_HOST_BLOCKED', hostId: host.id, policy });
    }
    await fs.mkdir(this.dir, { recursive: true });
    const file = this.bundlePath(host.id);
    const meta = await this.#readMeta(host.id);
    const trust = await this.#trustRecord(host.id);
    const expect = await this.#fetchMd5(host);
    if (!force && meta && (!expect || meta.origMd5 === expect)) {
      const cached = await fs.readFile(file).catch(() => null);
      if (cached && cached.length > 1024) {
        const bodySha = sha256(cached);
        if (trust?.sha256 && bodySha !== trust.sha256) {
          const err = this.#trustMismatchError(host, {
            bodySha,
            md5: meta.origMd5 || '',
            size: cached.length,
            rawSha256: trust.rawSha256 || '',
            urlHost: policy.host
          });
          this.#markPending(host.id, err.extra);
          throw err;
        }
        if (!trust) {
          // 老版本只写了 meta、没有信任库：本次启动对「本地已存在且 md5 传输校验通过」
          // 的缓存做 TOFU 首次钉住。钉的是实际被 require 的补丁后执行体。
          await this.#pinTrust(host, {
            sha256: bodySha,
            md5: meta.origMd5 || '',
            size: cached.length,
            rawSha256: '',
            urlHost: policy.host,
            source: 'legacy-cache'
          });
        }
        this.pendingTrust.delete(host.id);
        return {
          path: file, md5: meta.origMd5, sha256: bodySha, size: cached.length,
          cached: true, expect, patched: !!meta.patched, trustVerified: !!trust, approved: false
        };
      }
    }
    const raw = await this.#fetchBundle(host);
    const got = md5(raw);
    if (expect && got !== expect) {
      // 同源 md5 不匹配：传输损坏或被中间人替换。它不能替代 sha256 信任闸，但仍要拦。
      throw new AppError(
        ErrorCode.PARSE_ERROR,
        `猫源传输校验失败：同源 md5 期望 ${expect}，实际 ${got}（该 md5 与脚本同址，不能作为信任锚）`,
        502,
        { code: 'CAT_MD5_MISMATCH', hostId: host.id, expectedMd5: expect, actualMd5: got }
      );
    }
    const rawSha = sha256(raw);
    const { body, applied } = this.#applyPatches(raw, host);
    const bodySha = sha256(body);

    // 先记下是否发生摘要变更；放行会原地更新 trust，之后再比较就永远相等。
    const digestChanged = Boolean(trust?.sha256 && bodySha !== trust.sha256);
    if (digestChanged) {
      if (!approve || !String(approve.reason || '').trim()) {
        const err = this.#trustMismatchError(host, {
          bodySha, md5: got, size: body.length, rawSha256: rawSha, urlHost: policy.host,
          patchCount: applied.length
        });
        this.#markPending(host.id, err.extra);
        throw err;
      }
      await this.#appendApproval(host, trust, {
        toSha256: bodySha, toMd5: got, toSize: body.length, rawSha256: rawSha,
        urlHost: policy.host, reason: String(approve.reason).trim(), by: String(approve.by || 'admin')
      });
    } else if (!trust) {
      await this.#pinTrust(host, {
        sha256: bodySha, md5: got, size: body.length, rawSha256: rawSha,
        urlHost: policy.host, source: 'download'
      });
    }

    // 只有通过信任闸（或显式放行）后才覆盖磁盘上的旧执行体。
    await fs.writeFile(file, body);
    await this.#writeMeta(host.id, {
      origMd5: got,
      sha256: bodySha,
      rawSha256: rawSha,
      patched: applied.length,
      size: body.length,
      at: Date.now(),
      patches: applied
    });
    this.pendingTrust.delete(host.id);
    return {
      path: file, md5: got, sha256: bodySha, size: body.length, cached: false,
      expect, patched: applied.length > 0, trustVerified: true,
      approved: digestChanged && Boolean(approve?.reason)
    };
  }

  /** 人工放行：强制重新拉取并校验，原因与旧→新摘要写入信任历史。 */
  async approveBundle(id, input = {}) {
    const host = this.host(id);
    if (!host) throw new AppError(ErrorCode.NOT_FOUND, `猫源不存在：${id}`, 404);
    const reason = String(input.reason || '').trim();
    if (!reason) {
      throw new AppError(ErrorCode.BAD_REQUEST, '放行必须填写原因（reason），原因会写入 catvod-trust.json 的 history', 400);
    }
    const policy = this.#hostPolicy(host);
    if (!policy.allowed) {
      throw new AppError(ErrorCode.FORBIDDEN, '来源主机仍在拒绝名单或不在允许名单内，不能放行；请先调整主机名单', 403, {
        code: 'CAT_HOST_BLOCKED', hostId: id, policy
      });
    }
    const before = await this.#trustRecord(id);
    // 先固化旧摘要字符串：#appendApproval 会原地改写同一个 trust 记录对象，
    // 不能在放行后再拿 before.sha256 比较。
    const beforeSha256 = before?.sha256 || '';
    const result = await this.ensureBundle(host, {
      force: true,
      approve: { reason, by: String(input.by || 'admin') }
    });
    const after = await this.#trustRecord(id);
    return {
      id,
      approved: true,
      // 摘要没变时不产生历史；只有真正发生变更的放行才记一条。
      changed: Boolean(beforeSha256 && after?.sha256 && beforeSha256 !== after.sha256),
      ...result,
      trust: this.trustSummary(id)
    };
  }

  #markPending(id, info) {
    this.pendingTrust.set(id, { at: new Date().toISOString(), ...info });
  }

  #short(hash) {
    return String(hash || '').slice(0, 12);
  }

  #trustMismatchError(host, { bodySha, md5, size, rawSha256, urlHost, patchCount = 0 }) {
    const trust = this.trust.hosts[host.id] || {};
    const rawChanged = trust.rawSha256 && rawSha256 ? rawSha256 !== trust.rawSha256 : null;
    const kind = rawChanged === true
      ? '上游本体内容发生变化（可能是作者更新）'
      : rawChanged === false
        ? '上游本体未变，差异来自本地补丁或缓存被改动'
        : '摘要不一致（旧信任记录未保存原始摘要，无法自动区分上游更新、本地补丁或缓存篡改）';
    const message =
      `猫源「${host.name || host.id}」执行摘要与首次信任不一致，已拒绝加载：` +
      `旧 ${this.#short(trust.sha256)} → 新 ${this.#short(bodySha)}（${kind}）。` +
      `同源 index.js.md5 不是信任锚，不能据此放行。` +
      `确认是作者更新/预期补丁后，请在管理台填写原因并「放行新版本」，` +
      `或调用 POST /api/v1/cat/hosts/${encodeURIComponent(host.id)}/trust/approve；` +
      `未放行前不会覆盖本地缓存与已运行进程。`;
    const extra = {
      code: 'CAT_TRUST_MISMATCH',
      hostId: host.id,
      urlHost: urlHost || trust.urlHost || '',
      expectedSha256: trust.sha256 || '',
      actualSha256: bodySha,
      expectedMd5: trust.md5 || '',
      actualMd5: md5,
      rawSha256: rawSha256 || '',
      rawChanged,
      patchCount,
      size,
      pinnedAt: trust.pinnedAt || '',
      detectedAt: new Date().toISOString(),
      message
    };
    const err = new AppError(ErrorCode.CONFLICT, message, 409, extra);
    return err;
  }

  async #pinTrust(host, { sha256: digest, md5: digestMd5, size, rawSha256 = '', urlHost = '', source = 'download' }) {
    await this.#loadTrust();
    const at = new Date().toISOString();
    const record = {
      hostId: host.id,
      urlHost: urlHost || urlHostOf(host.url),
      sha256: digest,
      md5: digestMd5,
      size: Number(size) || 0,
      rawSha256,
      pinnedAt: at,
      updatedAt: at,
      source,
      history: []
    };
    this.trust.hosts[host.id] = record;
    await this.#saveTrust();
    return record;
  }

  async #appendApproval(host, trust, { toSha256, toMd5, toSize, rawSha256, urlHost, reason, by }) {
    await this.#loadTrust();
    const at = new Date().toISOString();
    if (!Array.isArray(trust.history)) trust.history = [];
    trust.history.push({
      at,
      action: 'approve',
      by,
      reason,
      fromSha256: trust.sha256,
      toSha256,
      fromMd5: trust.md5,
      toMd5,
      fromSize: Number(trust.size) || 0,
      toSize: Number(toSize) || 0,
      rawSha256,
      urlHost: urlHost || trust.urlHost || ''
    });
    trust.sha256 = toSha256;
    trust.md5 = toMd5;
    trust.size = Number(toSize) || 0;
    trust.rawSha256 = rawSha256 || trust.rawSha256 || '';
    if (urlHost) trust.urlHost = urlHost;
    trust.updatedAt = at;
    trust.approvedAt = at;
    await this.#saveTrust();
  }

  /**
   * 宿主补丁：部分 bundle 依赖 App 注入的 server decorate（例如弹幕配置），
   * 脱离 App 跑到 `/config` 时会因为读到 undefined 直接 500。
   * 这类问题一律用最小的字符串替换修，不改语义、不动协议。
   */
  #applyPatches(buf, host = {}) {
    const list = Array.isArray(host.patch) ? host.patch : [];
    if (!list.length) return { body: buf, applied: [] };
    let text = buf.toString('utf8');
    const applied = [];
    for (const p of list) {
      const find = String(p?.find || '');
      const replace = String(p?.replace ?? '');
      if (!find || !text.includes(find)) continue;
      const before = text.length;
      text = text.split(find).join(replace);
      applied.push({ find, replace, delta: text.length - before });
    }
    return { body: Buffer.from(text, 'utf8'), applied };
  }

  metaPath(id) {
    return `${this.bundlePath(id)}.meta.json`;
  }

  async #readMeta(id) {
    try {
      return JSON.parse(await fs.readFile(this.metaPath(id), 'utf8'));
    } catch {
      return null;
    }
  }

  async #writeMeta(id, meta) {
    await fs.writeFile(this.metaPath(id), JSON.stringify(meta, null, 2), 'utf8').catch(() => {});
  }

  async #fetchMd5(host) {
    const md5Url = md5UrlOf(host);
    if (!md5Url) return '';
    try {
      const res = await fetchText(md5Url, {
        headers: authHeaders(host),
        timeout: 30_000,
        allowPrivate: this.allowPrivate
      });
      const text = String(res.text || '').trim();
      const hit = text.match(/[0-9a-f]{32}/i);
      return hit ? hit[0].toLowerCase() : '';
    } catch {
      return '';
    }
  }

  async #fetchBundle(host) {
    const url = bundleUrlOf(host);
    // 猫源本体是「可执行 JS」，下载地址同样不能是内网；否则订阅一条地址就能让服务端拉内网资源。
    // allowPrivate 只在显式配置/测试时打开（局域网自建猫源或本机临时上游）。
    const res = await fetchText(url, {
      headers: authHeaders(host),
      timeout: 180_000,
      allowPrivate: this.allowPrivate
    });
    const buf = res.buffer || Buffer.from(res.text || '', 'utf8');
    if (!buf.length) throw new AppError(ErrorCode.PARSE_ERROR, `猫源本体为空：${url}`, 502);
    // 拿到 HTML 说明被 WAF/登录页挡了
    const head = buf.subarray(0, 200).toString('utf8').trim().toLowerCase();
    if (head.startsWith('<!doctype') || head.startsWith('<html')) {
      throw new AppError(ErrorCode.UNSUPPORTED, '猫源地址返回网页而非脚本（可能被拦或地址失效）', 502);
    }
    return buf;
  }
}

export function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 从猫源 URL 取不含凭据、端口保留的主机名（小写）；非法 URL 返回空串。 */
export function urlHostOf(url = '') {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 来源主机名单匹配：
 *   - 精确匹配 `example.com`；
 *   - 子域匹配 `.example.com` 或 `*.example.com`（命中自身及任意子域）；
 *   - 只比 hostname，不比对端口、路径或 URL 凭据。
 */
export function hostMatches(hostname = '', pattern = '') {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  let p = String(pattern || '').toLowerCase().trim().replace(/\.$/, '');
  if (!h || !p) return false;
  if (p.startsWith('*.')) p = p.slice(2);
  if (p.startsWith('.')) p = p.slice(1);
  return h === p || h.endsWith(`.${p}`);
}

export function sanitizeId(id) {
  return String(id || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function deriveId(url = '') {
  const s = String(url);
  const m = s.match(/\/\/([^/]+)\//);
  const host = (m?.[1] || '').replace(/^[^@]*@/, '').split('.')[0];
  const tail = s.match(/\/([a-z0-9_-]+)\/index\.js(\.md5)?$/i);
  return [host, tail?.[1]].filter(Boolean).join('-') || '';
}

/** 比较地址用：去掉尾部斜杠、query 里的时间戳、协议大小写差异 */
function normUrl(u) {
  return String(u || '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function authOf(url = '') {
  try {
    const u = new URL(String(url));
    if (u.username || u.password) return `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
  } catch {
    /* 不是合法 URL 就当作没有 */
  }
  return '';
}

/** URL 里带 user:pass@ 的，取出来拼成 Authorization 头；fetch/undici 不接受 URL 内嵌凭据。 */
export function authHeaders(host = {}) {
  const cred = String(host.auth || authOf(host.url) || '');
  if (!cred) return {};
  return { Authorization: `Basic ${Buffer.from(cred).toString('base64')}` };
}

function cleanUrl(host = {}) {
  try {
    const u = new URL(String(host.url || ''));
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return String(host.url || '');
  }
}

export function bundleUrlOf(host = {}) {
  return cleanUrl(host).replace(/\.md5$/i, '');
}

export function md5UrlOf(host = {}) {
  const u = cleanUrl(host);
  return /\.md5$/i.test(u) ? u : `${u}.md5`;
}
