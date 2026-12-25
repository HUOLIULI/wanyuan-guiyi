/**
 * 访问配置档：给不同壳子/设备发独立只读令牌，并保存各自的 T4 订阅范围。
 *
 * 边界很重要：配置档令牌只能读 T4 配置、T4 数据、代理/解析和直播，不能进管理 API，
 * 也不能请求圣人出口。令牌只存 sha256，明文只在创建/轮换时返回一次。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJsonAtomic } from '../core/atomic.js';

const FILE = 'profiles.json';
const BOARDS = new Set(['', 'legado', 'tvbox', 'iptv']);
const TOKEN_PREFIX = 'wy_pf_';
const PUBLIC_PREFIX = 'wy_pb_';

function text(value, max = 80) {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeScope(raw = {}) {
  const board = text(raw.board, 16).toLowerCase();
  const only = text(raw.only, 16).toLowerCase() === 'ok' ? 'ok' : 'trusted';
  // 逐源选择用源 id，不用随时可能变的 T4 key；最多 500 条，足够覆盖整池。
  const sources = Array.isArray(raw.sources)
    ? Array.from(new Set(raw.sources.map((x) => text(x, 160)).filter(Boolean))).slice(0, 500)
    : [];
  return {
    board: BOARDS.has(board) ? board : '',
    group: text(raw.group, 80),
    mediaType: text(raw.mediaType, 32),
    sources,
    only,
    live: raw.live !== false
  };
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function previewOf(token) {
  return `${token.slice(0, 10)}…${token.slice(-4)}`;
}

function newToken() {
  return `${TOKEN_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
}

function publicProfile(row) {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled !== false,
    tokenPreview: row.tokenPreview || '',
    hasToken: Boolean(row.tokenHash),
    createdAt: row.createdAt || '',
    updatedAt: row.updatedAt || '',
    rotatedAt: row.rotatedAt || '',
    lastUsedAt: row.lastUsedAt || '',
    scope: normalizeScope(row.scope)
  };
}

export class ProfileStore {
  constructor({ configDir = 'config', logger = null } = {}) {
    this.configDir = configDir;
    this.file = path.join(configDir, FILE);
    this.logger = logger;
    this.state = { version: 1, profiles: [], publicToken: '' };
    this.lastTouchSaveAt = 0;
    this.publicToken = '';
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.state = {
        version: data.version || 1,
        profiles: Array.isArray(data.profiles) ? data.profiles : [],
        publicToken: typeof data.publicToken === 'string' ? data.publicToken : ''
      };
    } catch {
      this.state = { version: 1, profiles: [], publicToken: '' };
    }
    // 匿名纯净出口需要一个「只读公共令牌」：它会被写进公开配置，所以绝不能是主令牌。
    // 公共令牌只放在本机配置文件里，不属于任何用户配置档，也不能进管理 API。
    if (!this.state.publicToken) {
      this.state.publicToken = `${PUBLIC_PREFIX}${crypto.randomBytes(24).toString('base64url')}`;
      await this.save().catch(() => {});
    }
    this.publicToken = this.state.publicToken;
    return this;
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  list() {
    return this.state.profiles.map(publicProfile);
  }

  publicTokenValue() {
    return this.publicToken || '';
  }

  find(id) {
    return this.state.profiles.find((p) => p.id === id) || null;
  }

  async create({ name = '', scope = {} } = {}) {
    const token = newToken();
    const now = new Date().toISOString();
    const row = {
      id: `pf_${crypto.randomBytes(5).toString('hex')}`,
      name: text(name, 40) || `配置档 ${this.state.profiles.length + 1}`,
      enabled: true,
      tokenHash: tokenHash(token),
      tokenPreview: previewOf(token),
      createdAt: now,
      updatedAt: now,
      rotatedAt: '',
      lastUsedAt: '',
      scope: normalizeScope(scope)
    };
    this.state.profiles.push(row);
    await this.save();
    this.logger?.info?.('访问配置档已创建', { id: row.id, name: row.name });
    return { profile: publicProfile(row), token };
  }

  async rotate(id) {
    const row = this.find(id);
    if (!row) throw new Error(`配置档不存在：${id}`);
    const token = newToken();
    const now = new Date().toISOString();
    row.tokenHash = tokenHash(token);
    row.tokenPreview = previewOf(token);
    row.updatedAt = now;
    row.rotatedAt = now;
    await this.save();
    this.logger?.info?.('访问配置档令牌已轮换', { id: row.id });
    return { profile: publicProfile(row), token };
  }

  async update(id, { name, scope, enabled } = {}) {
    const row = this.find(id);
    if (!row) throw new Error(`配置档不存在：${id}`);
    if (name !== undefined) row.name = text(name, 40) || row.name;
    if (scope !== undefined) row.scope = normalizeScope(scope);
    if (enabled !== undefined) row.enabled = Boolean(enabled);
    row.updatedAt = new Date().toISOString();
    await this.save();
    return publicProfile(row);
  }

  async remove(id) {
    const idx = this.state.profiles.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error(`配置档不存在：${id}`);
    const [row] = this.state.profiles.splice(idx, 1);
    await this.save();
    this.logger?.info?.('访问配置档已删除', { id: row.id, name: row.name });
    return { removed: id };
  }

  /** 只匹配启用的配置档；命中后更新 lastUsedAt，但最多每分钟落盘一次。 */
  authenticate(token) {
    const candidate = String(token || '');
    if (candidate && candidate === this.publicToken) {
      return {
        id: 'public',
        name: '匿名纯净出口',
        enabled: true,
        public: true,
        scope: { board: '', group: '', mediaType: '', sources: [], only: 'trusted', live: true }
      };
    }
    if (!candidate.startsWith(TOKEN_PREFIX)) return null;
    const hash = tokenHash(candidate);
    const hashBuf = Buffer.from(hash, 'hex');
    for (const row of this.state.profiles) {
      if (!row.enabled || !row.tokenHash) continue;
      const rowBuf = Buffer.from(String(row.tokenHash), 'hex');
      if (rowBuf.length !== hashBuf.length) continue;
      if (!crypto.timingSafeEqual(rowBuf, hashBuf)) continue;
      row.lastUsedAt = new Date().toISOString();
      const now = Date.now();
      if (now - this.lastTouchSaveAt > 60_000) {
        this.lastTouchSaveAt = now;
        this.save().catch(() => {});
      }
      return publicProfile(row);
    }
    return null;
  }
}

/** 配置档范围谓词：构建配置与运行时单源都必须用同一把尺子。 */
export function profileAllowsEntry(profile, entry) {
  if (!profile) return true;
  // 配置档是纯净订阅：即使成人出口已开，也不能靠猜 key 从单源 API 绕过去。
  if (String(entry?.channel || 'pure') === 'adult') return false;
  const scope = profile.scope || {};
  if (Array.isArray(scope.sources) && scope.sources.length && !scope.sources.includes(String(entry?.id || ''))) return false;
  if (scope.board && String(entry?.board || '') !== String(scope.board)) return false;
  if (scope.group && String(entry?.group || '') !== String(scope.group)) return false;
  if (scope.mediaType && String(entry?.mediaType || '') !== String(scope.mediaType)) return false;
  return true;
}

/** 缓存键里只放范围，不放明文令牌；范围改了同一令牌也不能复用旧配置。 */
export function profileSignature(profile) {
  if (!profile) return '';
  const s = profile.scope || {};
  const selected = Array.isArray(s.sources) ? s.sources.slice().sort().join(',') : '';
  const sourceHash = selected ? crypto.createHash('sha256').update(selected).digest('hex').slice(0, 16) : '';
  return [profile.id || '', s.board || '', s.group || '', s.mediaType || '', sourceHash, s.only || '', s.live === false ? '0' : '1'].join('|');
}

export function profilePathAllowed(method, pathname, profile = null) {
  if (!/^(GET|HEAD)$/i.test(String(method || ''))) return false;
  // 单源 API 是 TVBox 配置里的实际播放入口；是否在范围内由 handleT4 再判一次。
  if (/^\/api\/(?!v1(?:\/|$)|custom-source(?:\/|$)|user(?:\/|$)|admin(?:\/|$)|status$)/.test(pathname)) return true;
  if (pathname === '/t4.json' || pathname === '/t4/pure.json' || pathname === '/api/v1/t4.json') return true;
  if (pathname === '/json/all.json' || pathname === '/json/pure.json' || pathname === '/json/config.json' || pathname === '/json/index.json') return true;
  if (/^\/json\/[^/]+\.json$/.test(pathname)) return true;
  if (/^\/export\/(?:tvbox|t4|legado)(?:\.preview)?\.json$/.test(pathname)) return true;
  if (pathname === '/export/t4.json') return true;
  // CMS 是 TVBox 老壳子的常用出口；配置档令牌可以读，但 handleCms 会按同一范围筛源。
  if (pathname === '/api.php/provide/vod' || /^\/api\.php\/provide\/vod\/[^/]+$/.test(pathname)) return true;
  return /^\/(?:t4|proxy|parse|novel|tv)\//.test(pathname);
}

/** 把配置档范围写成 query；只补默认值，不允许客户端用 query 扩大到成人/全量。 */
export function applyProfileScope(url, profile) {
  const params = url.searchParams;
  const scope = normalizeScope(profile?.scope);
  params.set('channel', 'pure');
  if (scope.board) params.set('board', scope.board);
  if (scope.group) params.set('group', scope.group);
  if (scope.mediaType) params.set('mediaType', scope.mediaType);
  params.delete('all');
  params.delete('includeDisabled');
  params.delete('quality');
  // 逐源集合只走服务端 profileAllowsEntry，不能伪装成 query 参数绕过。
  params.delete('sources');
  if (scope.only === 'ok') params.set('only', 'ok');
  else params.delete('only');
}
