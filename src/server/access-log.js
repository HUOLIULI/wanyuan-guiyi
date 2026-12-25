/**
 * 出口访问日志：只记「谁在什么时候拿了哪类配置」，不记 token、不记查询串。
 *
 * 为什么单独一个模块：T4/TVBox/CMS 出口是壳子高频轮询项，排障时最常问的是
 * 「配置到底有没有人取、成功率多少、慢在哪」，而不是再翻一遍 debug 日志。
 * 这里写 JSONL（一行一个请求），同时在内存保留窗口统计给管理台。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_RECENT = 400;

/** 把路径里的密钥段折叠掉：/t4/abc -> /t4/:key，/api/abc/... -> /api/:key/...。 */
export function normalizeAccessPath(pathname = '') {
  let p = String(pathname || '/').split('?')[0] || '/';
  p = p.replace(/\/+$/, '') || '/';
  if (/^\/t4\/[^/]+/.test(p)) p = p.replace(/^\/t4\/[^/]+/, '/t4/:key');
  if (/^\/api\/v1\/t4\/[^/]+/.test(p)) p = p.replace(/^\/api\/v1\/t4\/[^/]+/, '/api/v1/t4/:key');
  if (/^\/api\/(?!v1(?:\/|$))[^/]+/.test(p)) p = p.replace(/^\/api\/(?!v1(?:\/|$))[^/]+/, '/api/:key');
  if (/^\/proxy\//.test(p)) p = '/proxy/:key';
  // 带令牌的单源出口：/t4/<token>/<源 key>（及 /api/v1/t4/<token>/<源 key>）。第一段折成
  // :key 后，第二段仍是可复用的源 key（能直接拿去拉那一份配置）。这里同样折掉，
  // 归因信息由记录的 source 字段承担；/api/<token>/<路由名> 这类不改，避免抹掉路由语义。
  if (/^\/(?:t4|api\/v1\/t4)\/:key\/[^/]+/.test(p)) p = p.replace(/^(\/(?:t4|api\/v1\/t4)\/:key)\/[^/]+/, '$1/:src');
  return p;
}


function dayKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export class AccessLog {
  constructor({ file = '', logger = null, maxBytes = DEFAULT_MAX_BYTES, recent = DEFAULT_RECENT } = {}) {
    this.file = file;
    this.logger = logger;
    this.maxBytes = Math.max(64 * 1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
    this.recentMax = Math.max(20, Number(recent) || DEFAULT_RECENT);
    this.startedAt = Date.now();
    this.total = 0;
    this.byStatus = new Map();
    this.byRoute = new Map();
    this.bySource = new Map();
    this.recent = [];
    this.chain = Promise.resolve();
  }

  record({ method = 'GET', path: pathname = '/', status = 0, ms = 0, source = '' } = {}) {
    const row = {
      at: Date.now(),
      method: String(method || 'GET').toUpperCase().slice(0, 8),
      path: normalizeAccessPath(pathname),
      status: Number(status) || 0,
      ms: Math.max(0, Math.round(Number(ms) || 0))
    };
    // 源 id 只用于统计哪个源被壳子真正请求；不写源名、地址和 token。
    if (source) row.source = String(source).slice(0, 64);
    this.total += 1;
    this.byStatus.set(row.status, (this.byStatus.get(row.status) || 0) + 1);
    this.byRoute.set(row.path, (this.byRoute.get(row.path) || 0) + 1);
    if (row.source) this.bySource.set(row.source, (this.bySource.get(row.source) || 0) + 1);
    this.recent.push(row);
    if (this.recent.length > this.recentMax) this.recent.splice(0, this.recent.length - this.recentMax);
    if (this.file) {
      // 串行追加，避免高并发下多行交错；失败只记一次 warn，不影响请求。
      this.chain = this.chain
        .then(() => this.#append(`${JSON.stringify(row)}\n`))
        .catch((err) => this.logger?.warn?.('访问日志写入失败', { error: err?.message || String(err) }));
    }
    return row;
  }

  stats({ limit = 20 } = {}) {
    const top = [...this.byRoute.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, Number(limit) || 20))
      .map(([p, count]) => ({ path: p, count }));
    const topSources = [...this.bySource.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, Number(limit) || 20))
      .map(([id, count]) => ({ id, count }));
    return {
      since: this.startedAt,
      total: this.total,
      byStatus: Object.fromEntries([...this.byStatus.entries()].sort((a, b) => a[0] - b[0])),
      topRoutes: top,
      topSources,
      recent: this.recent.slice(-Math.max(1, Math.min(200, Number(limit) * 10 || 100)))
    };
  }

  /**
   * 按天聚合最近 N 天的访问：只读 JSONL，不碰在线请求。
   * 结果缓存 30 秒，状态页和报表接口同时刷新也只读一次文件。
   */
  async #readRows() {
    await this.flush();
    if (!this.file) return this.recent.slice();
    try {
      const text = await fs.readFile(this.file, 'utf8');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter((row) => row && Number.isFinite(Number(row.at)));
    } catch {
      /* 文件还没写出来时退回内存窗口 */
      return this.recent.slice();
    }
  }

  /**
   * 只读原始访问行，供按源趋势/时段检测等 sidecar 复用。
   * JSONL 解析、坏行跳过与文件未落地时回退内存窗口的逻辑仍只在 #readRows 一处；
   * 这里只额外提供可选的毫秒时间窗过滤，不复制解析。
   * @param {{from?:number,to?:number}} [opts] from/to 为毫秒时间戳，缺省不过滤。
   */
  async readRows({ from = 0, to = 0 } = {}) {
    const rows = await this.#readRows();
    if (!from && !to) return rows;
    return rows.filter((row) => {
      const at = Number(row.at);
      if (!Number.isFinite(at)) return false;
      if (from && at < from) return false;
      if (to && at > to) return false;
      return true;
    });
  }

  async history({ days = 7, now = Date.now() } = {}) {
    const span = Math.max(1, Math.min(30, Number(days) || 7));
    const cached = this.historyCache;
    if (cached && cached.span === span && Date.now() - cached.at < 30_000) return cached.value;

    const rows = await this.#readRows();

    const from = now - span * 86_400_000;
    const dayKeys = [];
    for (let i = span - 1; i >= 0; i -= 1) dayKeys.push(dayKey(now - i * 86_400_000));
    const series = new Map(dayKeys.map((key) => [key, { date: key, total: 0, failed: 0 }]));
    const bySource = new Map();
    let total = 0;
    let failed = 0;
    for (const row of rows) {
      const at = Number(row.at);
      if (!Number.isFinite(at) || at < from || at > now) continue;
      const key = dayKey(at);
      const bucket = series.get(key);
      if (!bucket) continue;
      bucket.total += 1;
      total += 1;
      if (Number(row.status) >= 400) {
        bucket.failed += 1;
        failed += 1;
      }
      if (row.source) bySource.set(row.source, (bySource.get(row.source) || 0) + 1);
    }
    const value = {
      days: span,
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      total,
      failed,
      failRate: total ? Math.round((failed / total) * 1000) / 10 : 0,
      series: [...series.values()],
      topSources: [...bySource.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id, count]) => ({ id, count })),
      file: this.file ? 'access.jsonl' : ''
    };
    this.historyCache = { span, at: Date.now(), value };
    return value;
  }

  /**
   * 按源聚合出口访问：总数、失败数、平均延迟、最大连续失败。
   * 只用于四因子评分；不写回访问日志，也没有额外后台任务。
   */
  async sourceStats({ days = 7, now = Date.now() } = {}) {
    const span = Math.max(1, Math.min(30, Number(days) || 7));
    const cached = this.sourceCache;
    if (cached && cached.span === span && Date.now() - cached.at < 30_000) return cached.value;
    const rows = await this.#readRows();
    const from = now - span * 86_400_000;
    const bySource = new Map();
    for (const row of rows) {
      const at = Number(row.at);
      const id = String(row.source || '');
      if (!id || !Number.isFinite(at) || at < from || at > now) continue;
      let stat = bySource.get(id);
      if (!stat) {
        stat = { id, total: 0, failed: 0, msTotal: 0, maxFailStreak: 0, lastAt: 0 };
        bySource.set(id, stat);
      }
      stat.total += 1;
      stat.lastAt = Math.max(stat.lastAt, at);
      stat.msTotal += Math.max(0, Number(row.ms) || 0);
      const failed = Number(row.status) >= 400 || Number(row.status) === 0;
      if (failed) {
        stat.failed += 1;
        stat.streak = (stat.streak || 0) + 1;
        stat.maxFailStreak = Math.max(stat.maxFailStreak, stat.streak);
      } else {
        stat.streak = 0;
      }
    }
    const sources = [...bySource.values()]
      .map((x) => ({
        id: x.id,
        total: x.total,
        failed: x.failed,
        successRate: x.total ? Math.round((1 - x.failed / x.total) * 1000) / 10 : 0,
        avgMs: x.total ? Math.round(x.msTotal / x.total) : 0,
        maxFailStreak: x.maxFailStreak,
        lastAt: x.lastAt
      }))
      .sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));
    const value = {
      days: span,
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      totalSources: sources.length,
      sources,
      file: this.file ? 'access.jsonl' : ''
    };
    this.sourceCache = { span, at: Date.now(), value };
    return value;
  }

  async flush() {
    await this.chain;
  }

  async #append(line) {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    try {
      const st = await fs.stat(this.file);
      if (st.size >= this.maxBytes) await fs.rename(this.file, `${this.file}.1`).catch(() => {});
    } catch {
      /* file not created yet */
    }
    await fs.appendFile(this.file, line, 'utf8');
  }
}
