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
import { HttpClient } from '../core/http.js';
import { AppError, ErrorCode } from '../core/errors.js';

const MD5_RE = /^[0-9a-f]{32}$/i;

export const DEFAULT_CAT_CONFIG = {
  version: 1,
  enabled: true,
  basePort: 9301,
  hosts: []
};

export class CatVodStore {
  constructor({ configDir = 'config', logger = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    this.dir = path.join(configDir, 'catvod');
    this.file = path.join(configDir, 'catvod.json');
    this.state = structuredClone(DEFAULT_CAT_CONFIG);
    this.client = new HttpClient({ timeout: 180_000 });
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
    return this.state;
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
    return true;
  }

  /**
   * 确保本体已就位且校验通过。有缓存且 md5 一致就不再下载（除非 force）。
   * 返回 { path, md5, size, cached }。
   */
  async ensureBundle(host, { force = false } = {}) {
    if (!host) throw new AppError(ErrorCode.NOT_FOUND, '猫源不存在', 404);
    await fs.mkdir(this.dir, { recursive: true });
    const file = this.bundlePath(host.id);
    const meta = await this.#readMeta(host.id);
    const expect = await this.#fetchMd5(host);
    if (!force && meta && (!expect || meta.origMd5 === expect)) {
      const cached = await fs.readFile(file).catch(() => null);
      if (cached && cached.length > 1024) {
        return { path: file, md5: meta.origMd5, size: cached.length, cached: true, expect, patched: !!meta.patched };
      }
    }
    const raw = await this.#fetchBundle(host);
    const got = md5(raw);
    if (expect && got !== expect) {
      throw new AppError(ErrorCode.PARSE_ERROR, `猫源校验失败：期望 ${expect}，实际 ${got}`, 502);
    }
    const { body, applied } = this.#applyPatches(raw, host);
    await fs.writeFile(file, body);
    await this.#writeMeta(host.id, { origMd5: got, patched: applied.length, size: body.length, at: Date.now(), patches: applied });
    return { path: file, md5: got, size: body.length, cached: false, expect, patched: applied.length > 0 };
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
      const res = await this.client.request(md5Url, { headers: authHeaders(host) });
      const text = String(res.text || '').trim();
      const hit = text.match(/[0-9a-f]{32}/i);
      return hit ? hit[0].toLowerCase() : '';
    } catch {
      return '';
    }
  }

  async #fetchBundle(host) {
    const url = bundleUrlOf(host);
    const res = await this.client.request(url, { headers: authHeaders(host) });
    const buf = Buffer.from(res.buffer || res.text || '', res.text ? 'utf8' : undefined);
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
