import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * 源登录凭证：邮箱/密码/密钥这类「没有就进不去」的东西单独存，不写进书源 JSON，
 * 避免备份、导出、源仓库同步把密码带出去。落盘用 AES-256-GCM，密钥文件 0600。
 *
 * 这不是保险箱：本机同用户仍能读到密钥。它的目标是防误传、防日志、防打包泄露，
 * 不是对抗已经拿到服务器权限的人。
 */
const FILE = 'credentials.json';
const KEY_FILE = '.credentials.key';
const VERSION = 1;

/** 源登录只对 Legado 书源开放：其他引擎的鉴权归源文件或宿主，不在源池代管密码。 */
export const CREDENTIAL_ENGINES = Object.freeze(['legado', 'legado-rss']);

/**
 * 请求头凭证不绑定登录协议：TVBox / Drpy / Python 源也能在请求里带 Cookie、
 * Authorization 或站点自定义 token。密码仍然只给 Legado，因为只有它有统一的
 * login_api / qttoken 换票流程；其余引擎只接受用户显式粘贴的请求头。
 */
export const HEADER_CREDENTIAL_ENGINES = Object.freeze([
  'legado',
  'legado-rss',
  'tvbox-json',
  'tvbox-xml',
  'drpy2',
  'drpy3',
  'json-rule',
  'tvbox-py',
  'spider',
  'builtin-cms'
]);

export function canUseCredentials(engine) {
  return CREDENTIAL_ENGINES.includes(String(engine || ''));
}

export function canUseHeaderCredentials(engine) {
  return HEADER_CREDENTIAL_ENGINES.includes(String(engine || ''));
}

const stores = new Map();

function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at <= 0) return s ? s.slice(0, 2) + '***' : '';
  const name = s.slice(0, at);
  return (name.length <= 2 ? name[0] + '*' : name.slice(0, 2) + '***') + s.slice(at);
}

export class CredentialStore {
  static for(dir) {
    const key = path.resolve(String(dir || '.'));
    if (!stores.has(key)) stores.set(key, new CredentialStore(key));
    return stores.get(key);
  }

  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, FILE);
    this.keyFile = path.join(dir, KEY_FILE);
    this.key = null;
  }

  #secretKey() {
    if (this.key) return this.key;
    try {
      const raw = fs.readFileSync(this.keyFile);
      if (raw.length === 32) {
        this.key = raw;
        return raw;
      }
    } catch {
      /* 首次运行，下面生成 */
    }
    fs.mkdirSync(this.dir, { recursive: true });
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, key, { mode: 0o600 });
    this.key = key;
    return key;
  }

  #encrypt(text) {
    if (text === undefined || text === null || text === '') return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.#secretKey(), iv);
    const data = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ['v1', iv.toString('base64url'), tag.toString('base64url'), data.toString('base64url')].join(':');
  }

  #decrypt(value) {
    const s = String(value || '');
    if (!s) return '';
    const [v, iv64, tag64, data64] = s.split(':');
    if (v !== 'v1' || !iv64 || !tag64 || !data64) return '';
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.#secretKey(), Buffer.from(iv64, 'base64url'));
      decipher.setAuthTag(Buffer.from(tag64, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(data64, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      return '';
    }
  }

  #read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data && data.version === VERSION && data.entries && typeof data.entries === 'object') return data;
    } catch {
      /* 不存在 / 损坏都按空处理 */
    }
    return { version: VERSION, entries: {} };
  }

  #write(data) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    fs.chmodSync(this.file, 0o600);
  }

  listIds() {
    return Object.keys(this.#read().entries);
  }

  get(id) {
    const row = this.#read().entries[String(id)];
    if (!row) return null;
    let headers = null;
    const rawHeaders = this.#decrypt(row.headers);
    if (rawHeaders) {
      try {
        headers = JSON.parse(rawHeaders);
      } catch {
        headers = null;
      }
    }
    let baseHeader = null;
    const rawBase = this.#decrypt(row.baseHeader);
    if (rawBase) {
      try {
        baseHeader = JSON.parse(rawBase);
      } catch {
        baseHeader = null;
      }
    }
    return {
      email: this.#decrypt(row.email),
      password: this.#decrypt(row.password),
      token: this.#decrypt(row.token),
      headers,
      baseHeader,
      deviceId: this.#decrypt(row.deviceId),
      updatedAt: row.updatedAt || 0,
      lastLoginAt: row.lastLoginAt || 0,
      lastError: row.lastError || ''
    };
  }

  #metaOf(row) {
    if (!row) return null;
    const email = this.#decrypt(row.email);
    return {
      emailMasked: maskEmail(email),
      hasPassword: Boolean(this.#decrypt(row.password)),
      hasToken: Boolean(this.#decrypt(row.token)),
      hasHeaders: Boolean(this.#decrypt(row.headers)),
      updatedAt: row.updatedAt || 0,
      lastLoginAt: row.lastLoginAt || 0,
      lastError: row.lastError || ''
    };
  }

  meta(id) {
    return this.#metaOf(this.#read().entries[String(id)]);
  }

  /** 源池一次列表要展示几百条，一次读盘、批量解密，避免逐条读文件。 */
  listMeta() {
    const data = this.#read();
    const out = {};
    for (const [id, row] of Object.entries(data.entries)) out[id] = this.#metaOf(row);
    return out;
  }

  set(id, patch = {}) {
    const data = this.#read();
    const key = String(id);
    const old = data.entries[key] || {};
    const next = {
      email: patch.email !== undefined ? this.#encrypt(patch.email) : old.email,
      password: patch.password !== undefined ? this.#encrypt(patch.password) : old.password,
      token: patch.token !== undefined ? this.#encrypt(patch.token) : old.token,
      headers: patch.headers !== undefined ? this.#encrypt(JSON.stringify(patch.headers || {})) : old.headers,
      baseHeader: patch.baseHeader !== undefined ? this.#encrypt(JSON.stringify(patch.baseHeader || {})) : old.baseHeader,
      deviceId: patch.deviceId !== undefined ? this.#encrypt(patch.deviceId) : old.deviceId,
      updatedAt: patch.updatedAt || Date.now(),
      lastLoginAt: patch.lastLoginAt !== undefined ? patch.lastLoginAt : old.lastLoginAt || 0,
      lastError: patch.lastError !== undefined ? String(patch.lastError).slice(0, 200) : old.lastError || ''
    };
    data.entries[key] = next;
    this.#write(data);
    return this.meta(key);
  }

  remove(id) {
    const data = this.#read();
    delete data.entries[String(id)];
    this.#write(data);
  }
}
