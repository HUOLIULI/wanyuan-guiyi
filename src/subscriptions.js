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
import { noteRefresh, inBackoff } from './core/refresh-history.js';
import { jitterDelay } from './core/jitter.js';

const DEFAULT_INTERVAL = 12 * 3600 * 1000;
const DEFAULT_FIRST_DELAY = 45_000;
const DEFAULT_JITTER_PCT = 0.1;
const MAX_SUBS = 120;

/**
 * 取订阅失败对应的上游 HTTP 状态。
 * safe-fetch 会把非 2xx 统一转成 AppError(UPSTREAM_HTTP, ..., 502)，原始状态只保留在
 * 「拉取失败：HTTP 404（…）」消息里；因此优先解析消息，再看错误自身状态。
 * 解析不到（DNS/超时/连接重置等）返回 0，按网络类服务故障处理。
 */
function httpStatusOf(err) {
  if (!err) return 0;
  const matched = /HTTP\s+(\d{3})/.exec(String(err.message || ''));
  if (matched) return Number(matched[1]);
  const direct = Number(err.status ?? err.statusCode);
  return Number.isInteger(direct) && direct >= 400 && direct < 600 ? direct : 0;
}

function isClientHttpStatus(status) {
  return status >= 400 && status < 500;
}

export class SubscriptionManager {
  constructor({
    configDir = 'config',
    registry,
    gateway = null,
    catvod = null,
    iptv = null,
    logger = null,
    alerts = null,
    jitterPct = DEFAULT_JITTER_PCT,
    // 订阅常常指向局域网里的自建配置（NAS、本机 127.0.0.1:port）。是否放行私网
    // 由配置决定并透传到导入链路；默认 false，保持 SSRF 默认拦截语义。
    allowPrivate = false
  } = {}) {
    this.registry = registry;
    this.catvod = catvod;
    this.iptv = iptv;
    this.gateway = gateway;
    this.logger = logger;
    // 可选的 AlertService：连续失败达阈值时由它统一做冷却与 webhook 发送。
    this.alerts = alerts;
    this.jitterPct = Number.isFinite(Number(jitterPct)) ? Number(jitterPct) : DEFAULT_JITTER_PCT;
    this.allowPrivate = allowPrivate === true;
    this.file = path.join(configDir, 'subscriptions.json');
    this.state = { version: 1, subs: [] };
    this.running = false;
    this.timer = null;
    this.generation = 0;
    this.firstRun = true;
    this.nextRunAt = null;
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
    const now = Date.now();
    return {
      total: this.state.subs.length,
      enabled: this.state.subs.filter((s) => s.enabled !== false).length,
      running: this.running,
      lastRun: this.lastRun,
      nextRunAt: this.nextRunAt,
      // 正在退避、下一轮定时刷新会被跳过的条数（手动刷新不受影响）
      backoff: this.state.subs.filter((s) => inBackoff(s, now)).length,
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
        noteRefresh(sub, { at: Date.now(), ok: true, lines: 1 });
        await this.#save();
        return { ok: true, count: 1, kind: 'catvod', host: host.id };
      }
      if (/\.(m3u|txt)(\?|$)/i.test(sub.url) && this.iptv) {
        await this.iptv.addSource({ url: sub.url, name: sub.name });
        sub.lastSync = new Date().toISOString();
        sub.lastCount = 1;
        sub.lastKind = 'iptv';
        sub.error = '';
        noteRefresh(sub, { at: Date.now(), ok: true, lines: 1 });
        await this.#save();
        return { ok: true, count: 1, kind: 'iptv' };
      }
      const r = await importFromUrl({
        registry: this.registry,
        gateway: this.gateway,
        url: sub.url,
        name: sub.name,
        origin: sub.url,
        allowPrivate: this.allowPrivate
      });
      sub.lastSync = new Date().toISOString();
      sub.lastCount = r.count;
      sub.lastKind = r.kind;
      sub.error = '';
      // count 是本次新导入的条数；0 条说明上游没变化（或全部去重），记 unchanged 而非 changed。
      noteRefresh(sub, { at: Date.now(), ok: true, lines: r.count, unchanged: Number(r.count) === 0 });
      await this.#save();
      this.logger?.info?.(`订阅已刷新 ${sub.name}（${r.count} 条）`);
      return { ok: true, count: r.count, kind: r.kind };
    } catch (e) {
      const at = Date.now();
      const httpStatus = httpStatusOf(e);
      const clientError = isClientHttpStatus(httpStatus);
      sub.lastSync = new Date(at).toISOString();
      sub.error = String(e.message || e).slice(0, 200);
      noteRefresh(sub, {
        at,
        ok: false,
        error: sub.error,
        httpStatus,
        clientError
      });
      await this.#save();
      this.logger?.warn?.(`订阅刷新失败 ${sub.name}：${sub.error}`);
      // 阈值/冷却/4xx 分级由 AlertService 统一判断；未配置告警或业务跳过时返回原因，
      // 不影响刷新主流程。结果落到 lastAlert 并随响应返回，便于接口/落盘核验。
      let alert = null;
      try {
        alert = await this.#notifyFailure(sub, { httpStatus, clientError });
      } catch (notifyErr) {
        alert = { sent: false, reason: 'notify-error', message: String(notifyErr?.message || notifyErr) };
      }
      if (alert) {
        sub.lastAlert = { at: new Date(at).toISOString(), type: 'subscription.fail', ...alert };
        await this.#save().catch(() => {});
      }
      return { ok: false, error: sub.error, httpStatus, clientError, alert };
    }
  }

  /** 连续失败达阈值时发告警；AlertService 未配置时直接跳过，且不影响刷新主流程。 */
  async #notifyFailure(sub, extra = {}) {
    if (!this.alerts?.notifySubscriptionFailure) return null;
    return this.alerts.notifySubscriptionFailure({
      id: sub.id,
      name: sub.name,
      failCount: sub.failCount,
      nextRetryAt: sub.nextRetryAt,
      error: sub.error,
      httpStatus: sub.httpStatus || 0,
      ...extra
    });
  }

  async refreshAll({ onlyEnabled = true, ignoreBackoff = false } = {}) {
    if (this.running) {
      return { running: true, skipped: true, ok: 0, bad: 0, count: 0, backoff: 0, total: 0 };
    }
    this.running = true;
    const list = this.state.subs.filter((s) => (onlyEnabled ? s.enabled !== false : true));
    // 一轮开始时取一次时间：本轮内刚失败、退避到未来的订阅，不会在同一轮被二次尝试。
    const now = Date.now();
    let ok = 0, bad = 0, count = 0, backoff = 0;
    try {
      for (const s of list) {
        // 定时轮次尊重退避；手动单条刷新（refreshOne）与启动首轮（ignoreBackoff）不受限。
        if (!ignoreBackoff && inBackoff(s, now)) {
          backoff += 1;
          continue;
        }
        const r = await this.refreshOne(s.id);
        if (r.ok) { ok += 1; count += r.count || 0; } else bad += 1;
      }
      this.lastRun = new Date().toISOString();
      return { ok, bad, count, backoff, total: list.length };
    } finally {
      this.running = false;
    }
  }

  /**
   * 定时刷新。启动后先等约 45 秒（别和启动时的探测抢资源），之后每约 12 小时一轮；
   * 基准延迟上下浮动 jitterPct（默认 ±10%），避免多实例/多用户同一秒打上游。
   *
   * 取舍：启动后的第一轮忽略旧的 nextRetryAt。进程重启本身可能意味着网络或上游恢复，
   * 若仍按上次进程留下的 48/72 小时退避跳过，重启后会出现「明明恢复了却长时间不拉」；
   * 首轮之后的常规轮次照常退避，且手动刷新一直可以绕过退避。
   * 递归 setTimeout 而不是固定 setInterval：每轮重新抽抖动，并等上一轮结束再排下一轮。
   */
  start(intervalMs = DEFAULT_INTERVAL, { delayMs = DEFAULT_FIRST_DELAY, jitterPct = this.jitterPct } = {}) {
    if (this.timer) return;
    const interval = Number(intervalMs) > 0 ? Number(intervalMs) : DEFAULT_INTERVAL;
    const firstDelay = Number(delayMs) >= 0 ? Number(delayMs) : DEFAULT_FIRST_DELAY;
    const pct = Number.isFinite(Number(jitterPct)) ? Number(jitterPct) : this.jitterPct;
    const generation = ++this.generation;

    const schedule = (base) => {
      if (generation !== this.generation) return;
      const delay = jitterDelay(base, pct);
      this.nextRunAt = Date.now() + delay;
      this.timer = setTimeout(() => {
        this.timer = null;
        this.nextRunAt = null;
        const first = this.firstRun;
        this.firstRun = false;
        this.refreshAll({ ignoreBackoff: first })
          .catch((e) => this.logger?.warn?.(`订阅定时刷新失败：${e.message}`))
          .finally(() => {
            if (generation === this.generation) schedule(interval);
          });
      }, delay);
      this.timer.unref?.();
    };
    schedule(firstDelay);
  }

  stop() {
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.nextRunAt = null;
  }
}
