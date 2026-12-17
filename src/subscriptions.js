/**
 * 订阅：把一个地址记下来，隔一段时间自动再拉一次。
 *
 * 和「导入一次」的区别只有一个字——「再」。同一个地址过两周上游改了规则、
 * 加了站点、换了域名，订阅会自己跟上；手动导入的源只能等人发现不对。
 *
 * 拉取逻辑不在这里重写，统一走 core/importer，避免两套识别规则打架。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from './core/atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { importFromUrl } from './core/importer.js';

const DEFAULT_INTERVAL = 12 * 3600 * 1000;
const MAX_SUBS = 120;

export class SubscriptionManager {
  constructor({ configDir = 'config', registry, gateway = null, catvod = null, iptv = null, logger = null } = {}) {
    this.registry = registry;
    this.catvod = catvod;
    this.iptv = iptv;
    this.gateway = gateway;
    this.logger = logger;
    this.file = path.join(configDir, 'subscriptions.json');
    this.state = { version: 1, subs: [] };
    this.running = false;
    this.timer = null;
    this.lastRun = null;
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.state = {
        version: data.version || 1,
        subs: Array.isArray(data.subs) ? data.subs : []
      };
    } catch {
      this.state = { version: 1, subs: [] };
    }
    return this;
  }

  async #save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true }).catch(() => {});
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  list() {
    return this.state.subs.map((s) => ({ ...s }));
  }

  status() {
    return {
      total: this.state.subs.length,
      enabled: this.state.subs.filter((s) => s.enabled !== false).length,
      running: this.running,
      lastRun: this.lastRun,
      totalImported: this.state.subs.reduce((n, s) => n + (s.lastCount || 0), 0)
    };
  }

  find(id) {
    return this.state.subs.find((s) => s.id === id) || null;
  }

  async add({ url, name = '', board = '', enabled = true }) {
    if (!url || !/^https?:/i.test(url)) throw new Error('订阅地址必须是 http(s)');
    if (this.state.subs.length >= MAX_SUBS) throw new Error(`订阅上限 ${MAX_SUBS} 条`);
    const id = 'sub-' + crypto.createHash('sha1').update(url).digest('hex').slice(0, 10);
    const exist = this.find(id);
    if (exist) {
      // 同地址再贴一次 = 立刻刷新，不新增重复记录
      const r = await this.refreshOne(id);
      return { ...exist, ...r, existed: true };
    }
    const sub = {
      id,
      url,
      name: name || url.replace(/^https?:\/\//, '').split('/')[0],
      board,
      enabled,
      addedAt: new Date().toISOString(),
      lastSync: '',
      lastCount: 0,
      error: ''
    };
    this.state.subs.unshift(sub);
    await this.#save();
    const r = await this.refreshOne(id).catch((e) => ({ error: e.message }));
    return { ...this.find(id), ...r, existed: false };
  }

  async remove(id) {
    const before = this.state.subs.length;
    this.state.subs = this.state.subs.filter((s) => s.id !== id);
    if (this.state.subs.length === before) return false;
    await this.#save();
    return true;
  }

  async setEnabled(id, enabled) {
    const s = this.find(id);
    if (!s) return null;
    s.enabled = Boolean(enabled);
    await this.#save();
    return { ...s };
  }

  /** 拉一条。失败只记错误，不抛给调用方（一条订阅挂了不该拖垮整批）。 */
  async refreshOne(id) {
    const sub = this.find(id);
    if (!sub) throw new Error('订阅不存在');
    try {
      // 猫源（index.js.md5）和直播表（m3u/txt）不是注册表里的源，交给各自的宿主，
      // 否则会被当成一个 .js 源登记进去——看到的是一堆「源」，实际一条都播不了
      if (/\.md5(\?|$)/i.test(sub.url) || /\/index\.js(\?|$)/i.test(sub.url)) {
        if (!this.catvod) throw new Error('猫源未启用，这个地址需要猫源宿主');
        const host = await this.catvod.store.upsert({ url: sub.url, name: sub.name });
        await this.catvod.reload();
        sub.lastSync = new Date().toISOString();
        sub.lastCount = 1;
        sub.lastKind = 'catvod';
        sub.error = '';
        await this.#save();
        return { ok: true, count: 1, kind: 'catvod', host: host.id };
      }
      if (/\.(m3u|txt)(\?|$)/i.test(sub.url) && this.iptv) {
        await this.iptv.addSource({ url: sub.url, name: sub.name });
        sub.lastSync = new Date().toISOString();
        sub.lastCount = 1;
        sub.lastKind = 'iptv';
        sub.error = '';
        await this.#save();
        return { ok: true, count: 1, kind: 'iptv' };
      }
      const r = await importFromUrl({
        registry: this.registry,
        gateway: this.gateway,
        url: sub.url,
        name: sub.name,
        origin: sub.url
      });
      sub.lastSync = new Date().toISOString();
      sub.lastCount = r.count;
      sub.lastKind = r.kind;
      sub.error = '';
      await this.#save();
      this.logger?.info?.(`订阅已刷新 ${sub.name}（${r.count} 条）`);
      return { ok: true, count: r.count, kind: r.kind };
    } catch (e) {
      sub.lastSync = new Date().toISOString();
      sub.error = String(e.message || e).slice(0, 200);
      await this.#save();
      this.logger?.warn?.(`订阅刷新失败 ${sub.name}：${sub.error}`);
      return { ok: false, error: sub.error };
    }
  }

  async refreshAll({ onlyEnabled = true } = {}) {
    if (this.running) return { running: true, skipped: true };
    this.running = true;
    const list = this.state.subs.filter((s) => (onlyEnabled ? s.enabled !== false : true));
    let ok = 0, bad = 0, count = 0;
    try {
      for (const s of list) {
        const r = await this.refreshOne(s.id);
        if (r.ok) { ok += 1; count += r.count || 0; } else bad += 1;
      }
      this.lastRun = new Date().toISOString();
      return { ok, bad, count, total: list.length };
    } finally {
      this.running = false;
    }
  }

  /** 定时刷新。启动后先等 45 秒（别和启动时的探测抢资源），之后每 12 小时一轮。 */
  start(intervalMs = DEFAULT_INTERVAL, { delayMs = 45_000 } = {}) {
    if (this.timer) return;
    const tick = () => {
      this.refreshAll().catch((e) => this.logger?.warn?.(`订阅定时刷新失败：${e.message}`));
    };
    setTimeout(tick, delayMs).unref?.();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
