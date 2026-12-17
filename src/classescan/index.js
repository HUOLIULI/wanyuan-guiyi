/**
 * 分类体检（classscan）：找出「分类存在但一条内容都没有」的类，下发时去掉。
 *
 * 为什么单独一个模块：体检（health）判的是「这个源整体还能不能用」，
 * 一个源可用不代表它每个分类都有片。实测豪华 / 百度云 / 最大 / 桃花 四个采集站，
 * `?ac=detail&t=1|2|3` 全是 0 条、`t=10|30` 各 20 条——采集站的分类表里
 * 前几大类就是空壳。壳子照发全部 class，用户点「电视剧」得到空白页。
 *
 * 三条约束：
 *   1. 只信实测。没扫过的源、扫描失败的分类，一律原样下发，绝不猜。
 *   2. 扫描结果带 TTL（默认 14 天）。今天空的分类明天可能上片，过期就不用了。
 *   3. 过滤后至少要剩一个分类。全被滤掉说明扫描本身有问题，宁可退回原样。
 */
import fs from 'node:fs';
import path from 'node:path';


const DEFAULTS = {
  // 每个源最多探多少个分类。采集站动辄 40~60 个，全探一遍 3000+ 请求没有意义：
  // 空白集中在排在前面的几个大类，尾部的小类反而都有片
  limit: 12,
  concurrency: 3,
  // 结果有效期。分类上片是按天/周变的，两周够用
  ttlDays: 14
};

export class ClassScan {
  constructor({ configDir = 'config', gateway = null, logger = null, conf = {} } = {}) {
    this.file = path.join(configDir, '..', '.runtime', 'classes.json');
    this.gateway = gateway;
    this.logger = logger;
    this.conf = { ...DEFAULTS, ...pickConf(conf) };
    // { [sourceId]: { at, limit, rows: [{id,name,count}] } }
    this.state = { sources: {} };
    this.scanning = false;
    this.last = null;
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      if (raw?.sources && typeof raw.sources === 'object') this.state.sources = raw.sources;
      if (raw?.last) this.last = raw.last;
    } catch {
      /* 没扫过就是空的 */
    }
    return this;
  }

  async save() {
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      // last 也要落盘：不然一重启「上次扫描时间」就变空，用户会以为从来没扫过
      await fs.promises.writeFile(tmp, JSON.stringify({ ...this.state, last: this.last || null }, null, 2));
      await fs.promises.rename(tmp, this.file);
    } catch (err) {
      this.logger?.warn?.('分类体检结果写不出去', { err: err?.message || String(err) });
    }
  }

  /** 这个源被实测为空的分类 id。过期或没扫过返回空集合。 */
  emptiesOf(id) {
    const rec = this.state.sources[String(id || '')];
    if (!rec || !Array.isArray(rec.rows)) return new Set();
    const ttl = Math.max(1, Number(this.conf.ttlDays) || DEFAULTS.ttlDays) * 86_400_000;
    if (!Number.isFinite(rec.at) || Date.now() - rec.at > ttl) return new Set();
    // count === 0 才算空。探测失败记的是 -1，那是「不知道」，不是空
    return new Set(rec.rows.filter((r) => r && Number(r.count) === 0).map((r) => String(r.id)));
  }

  /**
   * 下发前过滤。只去掉实测空的分类；滤完若一个不剩，退回原样。
   * 返回新数组，不改调用方传进来的对象（home 结果进过缓存，改了会污染缓存）。
   */
  filter(id, classes) {
    if (!Array.isArray(classes) || !classes.length) return classes;
    const empties = this.emptiesOf(id);
    if (!empties.size) return classes;
    const kept = classes.filter((c) => !empties.has(String(c.id)));
    if (!kept.length) return classes;
    if (kept.length !== classes.length) {
      this.logger?.debug?.('分类体检过滤空分类', { source: id, removed: classes.length - kept.length });
    }
    return kept;
  }

  /** 扫一个源：取前 limit 个分类，逐个看第一页有没有内容。 */
  async scanSource(id, { limit = this.conf.limit, concurrency = this.conf.concurrency } = {}) {
    if (!this.gateway?.classCounts) throw new Error('分类体检缺少 gateway');
    const key = String(id || '');
    if (!key) throw new Error('缺少源 id');
    const { rows } = await this.gateway.classCounts(key, { limit, concurrency });
    const rec = {
      at: Date.now(),
      limit: Number(limit) || DEFAULTS.limit,
      rows: rows.map((r) => ({ id: String(r.id), name: r.name || '', count: Number(r.count) }))
    };
    this.state.sources[key] = rec;
    await this.save();
    return rec;
  }

  /**
   * 批量扫。ids 给了就只扫这些；没给就挑「启用的影视源」。
   * 一条条串行：分类请求本身已经并发 3 了，源之间再并发会把上游打得很明显。
   */
  async scanMany({ ids = null, limit = this.conf.limit, concurrency = this.conf.concurrency } = {}) {
    if (this.scanning) return { reused: true, ...this.status() };
    this.scanning = true;
    const t0 = Date.now();
    const targets = Array.isArray(ids) && ids.length
      ? ids.map(String)
      : (this.gateway?.registry?.list?.({ enabled: true }) || [])
          .filter((e) => e.mediaType === 'video' || e.mediaType === 'comic')
          .map((e) => e.id);
    const done = [];
    const failed = [];
    this.progress = { done: 0, total: targets.length };
    try {
      for (const id of targets) {
        try {
          const rec = await this.scanSource(id, { limit, concurrency });
          const empty = rec.rows.filter((r) => r.count === 0).length;
          done.push({ id, classes: rec.rows.length, empty });
        } catch (err) {
          failed.push({ id, error: err?.message || String(err) });
        }
        this.progress.done += 1;
      }
    } finally {
      this.scanning = false;
      this.progress = null;
      this.last = {
        at: Date.now(),
        ms: Date.now() - t0,
        total: targets.length,
        ok: done.length,
        failed: failed.length,
        emptyClasses: done.reduce((n, d) => n + d.empty, 0)
      };
      await this.save();
    }
    this.logger?.info?.('分类体检完成', { total: targets.length, ok: done.length, failed: failed.length });
    return { ...this.last, done, failed };
  }

  /**
   * id → 该源自己的分类名（只名字，不带条数）。
   * 分类打标要用这个，而不是靠源名猜：「xx影视」这种名字谁也不告诉你它到底有没有短剧，
   * 但它自己首页那排分类会。
   */
  classMap() {
    const out = {};
    for (const [id, rec] of Object.entries(this.state.sources || {})) {
      const rows = Array.isArray(rec.rows) ? rec.rows : [];
      const names = rows.map((r) => String(r?.name || '').trim()).filter(Boolean);
      if (names.length) out[id] = names;
    }
    return out;
  }

  status() {
    const now = Date.now();
    const ttl = Math.max(1, Number(this.conf.ttlDays) || DEFAULTS.ttlDays) * 86_400_000;
    const sources = Object.entries(this.state.sources).map(([id, rec]) => ({
      id,
      at: rec.at,
      stale: !Number.isFinite(rec.at) || now - rec.at > ttl,
      classes: Array.isArray(rec.rows) ? rec.rows.length : 0,
      empty: Array.isArray(rec.rows) ? rec.rows.filter((r) => r.count === 0).length : 0
    }));
    return {
      ...this.conf,
      scanning: this.scanning,
      progress: this.progress,
      last: this.last,
      ttlDays: this.conf.ttlDays,
      sources,
      scanned: sources.length,
      emptyTotal: sources.reduce((n, s) => n + s.empty, 0)
    };
  }
}

function pickConf(src = {}) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (src[k] !== undefined) out[k] = src[k];
  out.limit = Math.max(1, Math.min(60, Number(out.limit ?? DEFAULTS.limit) || DEFAULTS.limit));
  out.concurrency = Math.max(1, Math.min(6, Number(out.concurrency ?? DEFAULTS.concurrency) || DEFAULTS.concurrency));
  out.ttlDays = Math.max(1, Number(out.ttlDays ?? DEFAULTS.ttlDays) || DEFAULTS.ttlDays);
  return out;
}
