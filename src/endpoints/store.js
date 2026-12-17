/**
 * 外部接口（影视壳子配置）的落盘与检测。
 *
 * 它们不是「一个站点一条源」，所以不能塞进 sources.runtime.json：
 *   - 一份配置里有几十个 csp 站点，展开成假源只会把源池冲乱；
 *   - 配置到底能不能跑，取决于 spider 是 JS 还是 Android dex。
 *
 * 这里单独存 `config/endpoints.json`，管理台在影视 / 猫源里做一张接口表。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../core/atomic.js';
import { probeEndpoint } from './parse.js';

export const DEFAULT_ENDPOINTS = [
  {
    id: 'aowu-main',
    name: '嗷呜 · 主接口',
    role: '主接口',
    url: 'http://www.嗷呜.cc/tv',
    priority: 1,
    enabled: true,
    note: 'CatVod / 影视仓配置，PNG 内嵌 JSON'
  },
  {
    id: 'aowu-bak1',
    name: '嗷呜 · 备用一',
    role: '备用 1',
    url: 'http://www.2525666.xyz/tv',
    priority: 2,
    enabled: true,
    note: '主接口镜像'
  },
  {
    id: 'aowu-bak2',
    name: '嗷呜 · 备用二',
    role: '备用 2',
    url: 'http://www.英格里希嗷呜.top/tv',
    priority: 3,
    enabled: true,
    note: '英文域名镜像'
  },
  {
    id: 'aowu-kstore',
    name: '嗷呜 · 凯速',
    role: '凯速',
    url: 'https://9763.kstore.vip/aowu.json',
    priority: 4,
    enabled: true,
    note: 'kstore 加速，纯 JSON 配置'
  },
  {
    id: 'aowu-home',
    name: '嗷呜 · 防失联',
    role: '防失联',
    url: 'http://www.嗷呜.cc',
    priority: 5,
    enabled: true,
    note: '发布页，不是播放接口'
  }
];

export class EndpointStore {
  constructor({ configDir = 'config', logger = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    this.file = path.join(configDir, 'endpoints.json');
    this.state = { version: 1, endpoints: structuredClone(DEFAULT_ENDPOINTS) };
  }

  async load() {
    let saved = null;
    try {
      saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
    } catch {
      /* 首次启动，落默认值 */
    }
    const byId = new Map();
    for (const e of DEFAULT_ENDPOINTS) byId.set(e.id, structuredClone(e));
    for (const e of saved?.endpoints || []) {
      if (!e?.id || !e?.url) continue;
      const base = byId.get(e.id) || {};
      byId.set(e.id, { ...base, ...e, name: e.name || base.name || e.id, role: e.role || base.role || '' });
    }
    this.state = {
      version: 1,
      endpoints: [...byId.values()].sort((a, b) => (a.priority || 99) - (b.priority || 99))
    };
    await this.save();
    return this.state;
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  get endpoints() {
    return this.state.endpoints;
  }

  get(id) {
    return this.state.endpoints.find((e) => e.id === id) || null;
  }

  async update(id, patch = {}) {
    const item = this.get(id);
    if (!item) return null;
    Object.assign(item, patch);
    await this.save();
    return item;
  }

  /** 返回给管理台的摘要：不塞几十个站点，列表才轻。 */
  list({ withSites = false } = {}) {
    return this.state.endpoints.map((e) => {
      const { sites, lives, ...rest } = e;
      return withSites ? { ...e } : { ...rest, hasSites: Array.isArray(sites) && sites.length > 0 };
    });
  }

  stats() {
    const list = this.state.endpoints;
    const checked = list.filter((e) => e.checkedAt);
    // 主接口和两个备用是同一份站点的镜像，直接累加会显示「352 个站点」。
    // 按 key 取并集，只报真实站点数。
    const siteKeys = new Set();
    const liveKeys = new Set();
    for (const e of list) {
      for (const s of e.sites || []) siteKeys.add(`${s.key}|${s.api}`);
      for (const l of e.lives || []) liveKeys.add(`${l.name}|${l.url}|${l.api}`);
    }
    return {
      total: list.length,
      checked: checked.length,
      ok: list.filter((e) => e.status === 'ok').length,
      warn: list.filter((e) => e.status === 'warn').length,
      bad: list.filter((e) => e.status === 'bad').length,
      info: list.filter((e) => e.status === 'info').length,
      compatible: list.filter((e) => e.compatible).length,
      incompatible: list.filter((e) => e.checkedAt && !e.compatible).length,
      // Node 不能执行 dex，但 spider + sites 齐全就能导出给 TVBox/影视仓。
      exportable: list.filter((e) => e.spider && (e.sites || []).length).length,
      sites: siteKeys.size,
      lives: liveKeys.size
    };
  }

  /** 检测一个或全部。并发 2，避免 5 个上游同时打满手机热点。 */
  async check({ id = '', force = true, timeout = 20_000 } = {}) {
    const targets = id ? [this.get(id)].filter(Boolean) : this.state.endpoints.filter((e) => e.enabled !== false);
    if (!targets.length) return [];
    const out = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const e = targets[cursor++];
        const result = await probeEndpoint(e, { timeout });
        const prev = this.get(e.id);
        if (prev) Object.assign(prev, result);
        out.push(result);
      }
    };
    await Promise.all([worker(), worker()]);
    await this.save();
    this.logger?.info?.('外部接口已检测', { count: out.length, compatible: out.filter((x) => x.compatible).length });
    return out.sort((a, b) => (this.get(a.id)?.priority || 99) - (this.get(b.id)?.priority || 99));
  }
}
