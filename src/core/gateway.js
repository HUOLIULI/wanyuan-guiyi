/**
 * 源运行时与统一网关。
 *
 * SourceRuntime：单源的超时、并发闸门、熔断、缓存与健康度。
 * Gateway：对上层只暴露一组方法（home/category/search/detail/toc/content/play），
 *          并负责多源聚合搜索。
 */
import { TtlCache } from './cache.js';
import { AppError, ErrorCode, toErrorPayload, wrapError } from './errors.js';
import { HttpClient } from './http.js';
import { createAdapter } from '../adapters/index.js';
import { filterImages } from './text.js';
import { pMap } from './pmap.js';
import { proxyUrl, sanitizeProxyHeaders } from './proxy-policy.js';
import { dedupeKey } from './dedupe.js';

const TTL = {
  home: 300_000,
  category: 120_000,
  search: 60_000,
  detail: 300_000,
  toc: 300_000,
  content: 1_800_000,
  play: 600_000
};

export class Semaphore {
  constructor(limit = 2) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active++;
      return () => this.release();
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active++;
    return () => this.release();
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) next();
  }
}

export class SourceRuntime {
  constructor(adapter, { logger = null, cache = null, config = {} } = {}) {
    this.adapter = adapter;
    this.logger = logger;
    this.cache = cache || new TtlCache({ max: 300, ttl: 300_000, name: `src:${adapter.id}` });
    this.semaphore = new Semaphore(Number(adapter.source.concurrency) || config.sourceConcurrency || 2);
    this.timeout = Number(adapter.source.timeout) || config.timeout || 15_000;
    this.breaker = {
      threshold: Number(config.breakerThreshold) || 3,
      cooldown: Number(config.breakerCooldown) || 60_000
    };
    this.failures = 0;
    this.cooldownUntil = 0;
    this.stats = { calls: 0, errors: 0, totalMs: 0, lastAt: 0, lastError: '' };
  }

  get id() {
    return this.adapter.id;
  }

  get available() {
    return this.cooldownUntil <= Date.now();
  }

  async call(action, params = {}, { cacheTtl, skipCache = false } = {}) {
    const adapter = this.adapter;
    if (typeof adapter[action] !== 'function') throw adapter.unsupported(action);
    if (!this.available) {
      throw new AppError(
        ErrorCode.SOURCE_COOLDOWN,
        `源 ${this.id} 熔断中，${Math.ceil((this.cooldownUntil - Date.now()) / 1000)}s 后重试`,
        503
      );
    }

    const key = `${this.id}:${action}:${stableKey(params)}`;
    if (!skipCache && cacheTtl !== 0) {
      const hit = this.cache.get(key);
      if (hit !== undefined) return hit;
    }

    const release = await this.semaphore.acquire();
    const started = Date.now();
    this.stats.calls++;
    try {
      const result = await withTimeout(adapter[action](params), this.timeout, `源 ${this.id} ${action} 超时`);
      this.failures = 0;
      const ms = Date.now() - started;
      this.stats.totalMs += ms;
      this.stats.lastAt = Date.now();
      this.stats.lastError = '';
      // 空列表只缓存 10 秒：上游偶发返回空（反爬、限流）时，长 TTL 会让
      // 「首页有 12 条、点分类却一直空白」持续整整两分钟
      const ttl = cacheTtl ?? TTL[action] ?? 120_000;
      const empty = Array.isArray(result?.items) && result.items.length === 0;
      if (cacheTtl !== 0) this.cache.set(key, result, empty ? Math.min(ttl, 10_000) : ttl);
      this.logger?.debug('源调用', { source: this.id, action, ms });
      return result;
    } catch (err) {
      const ms = Date.now() - started;
      // 适配器里抛出的 ReferenceError（典型是规则里的 play_url 未定义）以前会原样冒到
      // 路由层变成 500，前端只看到「服务器错误」。这里统一包成可归因的 502：
      // 规则类错误给 RULE_ERROR，其他引擎/网络异常给 ENGINE_ERROR，已有的 AppError 原样保留。
      const message = String(err?.message || err || '');
      const ruleLike =
        err instanceof ReferenceError ||
        err instanceof SyntaxError ||
        /is not defined|Cannot read|Cannot set|Unexpected token|Unexpected identifier|不是函数|未定义/i.test(message);
      const appErr = err instanceof AppError
        ? err
        : wrapError(
            err,
            ruleLike ? ErrorCode.RULE_ERROR : ErrorCode.ENGINE_ERROR,
            `源 ${this.id} ${action} 失败`
          );
      this.stats.errors++;
      this.stats.totalMs += ms;
      this.stats.lastAt = Date.now();
      this.stats.lastError = appErr.message;
      this.failures++;
      if (this.failures >= this.breaker.threshold) {
        this.cooldownUntil = Date.now() + this.breaker.cooldown;
        this.failures = 0;
        this.logger?.warn('源进入熔断', { source: this.id, cooldown: this.breaker.cooldown, err: appErr.message });
      }
      this.logger?.warn('源调用失败', { source: this.id, action, ms, err: appErr.message });
      throw appErr;
    } finally {
      release();
    }
  }

  health() {
    const avg = this.stats.calls ? Math.round(this.stats.totalMs / this.stats.calls) : 0;
    return {
      id: this.id,
      name: this.adapter.name,
      engine: this.adapter.source.engine,
      mediaType: this.adapter.source.mediaType,
      available: this.available,
      cooldownSeconds: this.available ? 0 : Math.ceil((this.cooldownUntil - Date.now()) / 1000),
      calls: this.stats.calls,
      errors: this.stats.errors,
      errorRate: this.stats.calls ? Number((this.stats.errors / this.stats.calls).toFixed(3)) : 0,
      avgMs: avg,
      lastAt: this.stats.lastAt ? new Date(this.stats.lastAt).toISOString() : '',
      lastError: this.stats.lastError,
      cache: this.cache.stats()
    };
  }

  clearCache() {
    this.cache.deletePrefix(`${this.id}:`);
  }
}

export class Gateway {
  constructor({ registry, logger = null, config = {} } = {}) {
    this.registry = registry;
    this.logger = logger;
    this.config = config;
    this.runtimes = new Map();
    this.bareClient = null;
    // 分类体检实例由 boot 注入；没注入时 home 原样下发，不猜
    this.classScan = null;
    // 假分页检测：`sourceId|classId` → 第一页的 id 集合
    this.pageGuard = new Map();
    // 发现页聚合结果：多个源的首页/首分类各拉一次就够，别让每次刷新都去敲上游
    this.discoverCache = new Map();
  }

  /**
   * 开机预热。
   *
   * 0.11 是「把所有源的 init 全跑一遍」——252 个源还能忍，接上 500 个源包之后
   * 直接变成开屏卡死：python 源每个 init 都要起一次子进程，超时 15s，串不过来。
   * 现在预热是「有预算的」：并发 8，总预算默认 4s，超预算就停手，
   * 剩下的源等第一次真被访问时再 init（runtime 本来就是惰性的）。
   *
   * config.warmup: 'fast'（默认，跳过 python/二进制源）| 'full' | 'off'
   */
  async bootstrap() {
    const mode = String(this.config.warmup || 'fast').toLowerCase();
    if (mode === 'off') return this.sources();
    const budget = Number(this.config.warmupBudget) || 4000;
    const concurrency = Math.max(1, Number(this.config.warmupConcurrency) || 8);
    const entries = this.registry.list().filter((e) => {
      if (e.enabled === false) return false;
      if (mode === 'full') return true;
      // fast：跳过重引擎（python 起子进程、binary 起端口），它们首次访问再起
      return e.engine !== 'python' && e.engine !== 'binary';
    });
    const deadline = Date.now() + budget;
    const sliceMs = Number(this.config.warmupSliceMs) || 2500;
    let cursor = 0;
    const worker = async () => {
      while (cursor < entries.length && Date.now() < deadline) {
        const entry = entries[cursor++];
        // 单个源再慢也不能拖住整轮预热：到点就放弃，留它首次访问时自己 init
        await Promise.race([
          this.runtime(entry.id).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, sliceMs).unref?.())
        ]);
      }
    };
    await Promise.allSettled(Array.from({ length: Math.min(concurrency, entries.length) }, worker));
    this.logger?.debug?.('预热结束', { warmed: this.runtimes.size, total: entries.length, budget });
    return this.sources();
  }

  /**
   * 单个源的对外描述。
   * 已经 init 过的走 adapter.descriptor()（带真实 capabilities）；
   * 没 init 过的用注册表字段拼一个轻量描述 —— 列个源表不该把所有源都拉起来。
   */
  descriptorOf(entry) {
    const rt = this.runtimes.get(entry.id);
    if (rt?.adapter) {
      try {
        const d = rt.adapter.descriptor();
        d.health = rt.health?.();
        d.channel = entry.channel;
        d.module = entry.module || '';
        d.warm = true;
        return d;
      } catch {
        /* 描述失败就退回轻量版 */
      }
    }
    return {
      id: entry.id,
      name: entry.name,
      engine: entry.engine,
      mediaType: entry.mediaType,
      group: entry.group || '',
      enabled: entry.enabled !== false,
      channel: entry.channel,
      module: entry.module || '',
      capabilities: {},
      warm: false
    };
  }

  /** 惰性创建并初始化适配器；并发调用只初始化一次。 */
  async runtime(sourceId) {
    const entry = this.registry.get(sourceId);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${sourceId}`, 404);
    if (entry.enabled === false) throw new AppError(ErrorCode.SOURCE_DISABLED, `源已停用：${sourceId}`, 403);

    let rt = this.runtimes.get(entry.id);
    if (rt) {
      // 并发首次访问时，第二个请求可能拿到还没 init 完的实例，必须等同一个 ready
      if (rt.ready) {
        try {
          await rt.ready;
        } catch (err) {
          if (this.runtimes.get(entry.id) === rt) this.runtimes.delete(entry.id);
          throw new AppError(ErrorCode.ENGINE_ERROR, `源 ${entry.id} 初始化失败：${err.message}`, 502);
        }
      }
      return rt;
    }

    const adapter = createAdapter(entry, { logger: this.logger, config: this.config });
    rt = new SourceRuntime(adapter, { logger: this.logger, config: this.config });
    rt.ready = withTimeout(adapter.init(), Number(this.config.initTimeout) || 20_000, `源 ${entry.id} 初始化超时`);
    this.runtimes.set(entry.id, rt);

    try {
      await rt.ready;
    } catch (err) {
      this.runtimes.delete(entry.id);
      throw new AppError(ErrorCode.ENGINE_ERROR, `源 ${entry.id} 初始化失败：${err.message}`, 502);
    }
    return rt;
  }

  async drop(sourceId) {
    this.invalidate(sourceId);
    this.registry.remove(sourceId);
  }

  /** 只丢弃运行时实例（源被热更新后重新装载），不动注册表。 */
  invalidate(sourceId) {
    const rt = this.runtimes.get(sourceId);
    this.runtimes.delete(sourceId);
    if (rt) Promise.resolve(rt.adapter?.dispose?.()).catch(() => {});
  }

  /**
   * 源列表。
   * 默认「快照模式」：不 init、不探活，几百个源也能秒回（管理台/源管理页靠这个）。
   * 需要真实 capabilities 时传 { detail: true }，会逐个 init —— 只给单个源详情用。
   */
  async sources(filter = {}, { detail = false } = {}) {
    const entries = this.registry.list(filter);
    if (!detail) return entries.map((entry) => this.descriptorOf(entry));
    const out = [];
    for (const entry of entries) {
      try {
        const rt = await this.runtime(entry.id);
        const descriptor = rt.adapter.descriptor();
        descriptor.health = rt.health();
        descriptor.channel = entry.channel;
        descriptor.module = entry.module || '';
        descriptor.warm = true;
        out.push(descriptor);
      } catch (err) {
        out.push({ ...this.descriptorOf(entry), error: err.message });
      }
    }
    return out;
  }

  async #call(sourceId, action, params, opts) {
    const rt = await this.runtime(sourceId);
    return rt.call(action, { ...params, sourceId }, opts);
  }

  // 第二个参数是缓存选项（skipCache / cacheTtl），不是 params：
  // home 本来不收参数，以前把 opts 当 params 传下去，{skipCache:true} 全被丢了
  async home(sourceId, opts = {}) {
    const data = await this.#call(sourceId, 'home', {}, opts);
    // 分类体检实测为空的类不下发：采集站的分类表里常有空壳大类，
    // 壳子照发全部 class，用户点开就是空白页，只会以为整个源坏了。
    if (this.classScan && data && Array.isArray(data.classes)) {
      try {
        const kept = this.classScan.filter(sourceId, data.classes);
        if (kept !== data.classes) return { ...data, classes: kept };
      } catch {
        /* 过滤失败不影响主链路 */
      }
    }
    return data;
  }

  /**
   * 分类体检用：取前 limit 个分类，各拉第一页数条数。
   * 走同一条 runtime，避免为「数分类」另建一套适配器。
   */
  async classCounts(sourceId, { limit = 12, concurrency = 3 } = {}) {
    const rt = await this.runtime(sourceId);
    const home = await rt.call('home', { sourceId }, {});
    const classes = (home.classes || []).slice(0, Math.max(1, Number(limit) || 12));
    const rows = await pMap(
      classes,
      async (c) => {
        try {
          const r = await rt.call('category', { classId: c.id, page: 1, sourceId }, {});
          return { id: String(c.id), name: c.name || '', count: (r.items || []).length };
        } catch (err) {
          return { id: String(c.id), name: c.name || '', count: -1, error: err?.message || String(err) };
        }
      },
      Math.max(1, Math.min(6, Number(concurrency) || 3))
    );
    return { classes, rows };
  }

  /**
   * 内容采样：真拉几个分类的第一页，喂给 core/content-class 判题材。
   */
  async contentSample(sourceId, { classes = 6, per = 20, concurrency = 3 } = {}) {
    const rt = await this.runtime(sourceId);
    const home = await rt.call('home', { sourceId }, {});
    const all = Array.isArray(home.classes) ? home.classes : [];
    const picked = all.slice(0, Math.max(1, Number(classes) || 6));
    const rows = await pMap(
      picked,
      async (c) => {
        try {
          const r = await rt.call('category', { classId: c.id, page: 1, sourceId }, {});
          const items = (r.items || []).slice(0, Math.max(1, Number(per) || 20));
          return { id: String(c.id), name: c.name || '', count: items.length, items };
        } catch (err) {
          return { id: String(c.id), name: c.name || '', count: -1, items: [], error: err?.message || String(err) };
        }
      },
      Math.max(1, Math.min(6, Number(concurrency) || 3))
    );
    const items = rows.flatMap((r) => r.items || []);
    if (!items.length && Array.isArray(home.items)) {
      for (const it of home.items.slice(0, Math.max(Number(per) || 20, 20))) items.push(it);
    }
    return { classes: rows.map(({ items: _i, ...rest }) => rest), items, total: items.length };
  }

  async category(sourceId, params, opts = {}) {
    const data = await this.#call(sourceId, 'category', params, {});
    return this.#guardPaging(sourceId, params, data);
  }

  /**
   * 假分页护栏。
   *
   * 大量 Legado 源不认 page 参数，翻到第 2 页还是第 1 页那批书。以前 pageCount
   * 一律给 `page + 1`，壳子就一路自动加载下去，用户看到列表无限重复同一批内容
   * （或者一直转圈）。这里把「与第一页重合 ≥80%」的页判成空页，pageCount 退回上一页，
   * 壳子收到空列表就停住。
   */
  #guardPaging(sourceId, params, data) {
    const page = Number(params?.page) || 1;
    const classId = String(params?.classId ?? '');
    const items = Array.isArray(data?.items) ? data.items : [];
    const key = `${sourceId}|${classId}`;
    const idOf = (item) => String(item?.id || item?.url || item?.title || '');

    if (page <= 1) {
      if (items.length) {
        this.pageGuard.set(key, { ids: new Set(items.map(idOf)), at: Date.now() });
        if (this.pageGuard.size > 400) {
          const oldest = [...this.pageGuard.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (oldest) this.pageGuard.delete(oldest[0]);
        }
      }
      return data;
    }

    const first = this.pageGuard.get(key);
    if (!first || !first.ids.size || !items.length) return data;

    const hit = items.filter((item) => first.ids.has(idOf(item))).length;
    if (hit / items.length < 0.8) return data;

    this.logger?.debug?.('判定为假分页，本页按空处理', { sourceId, classId, page, hit });
    return { ...data, items: [], page, pageCount: Math.max(1, page - 1) };
  }

  toc(sourceId, params, opts = {}) {
    return this.#call(sourceId, 'toc', params, {});
  }

  async content(sourceId, params, opts = {}) {
    const data = await this.#call(sourceId, 'content', params, { skipCache: opts.skipCache });
    if (!data || this.config.proxyMedia === false) return data;
    // 图片/音视频地址统一走网关代理，壳子不必再关心 Referer。
    // 必须返回副本：`data` 是缓存里的对象，就地改 images 会把代理后的地址写回缓存，
    // 下次命中缓存就再包一层 `/proxy?url=%2Fproxy%3F…`，几轮之后壳子拿到的
    // 图片地址彻底变成套娃，漫画一章都加载不出来。
    const prefix = this.config.publicBase || '';
    const token = opts.token ?? (this.config.token || '');
    const out = { ...data };
    if (data.type === 'image' && Array.isArray(data.images)) {
      // 直链模式：原样给真实图地址，壳子按 Referer 自己取（省掉网关这一跳）。
      // 地址里带 `@` 的不敢直链——壳子用第一个 `@` 拆 header 尾缀，会把它当分隔符切坏。
      const direct = this.config.picsMode === 'direct';
      out.images = filterImages(data.images).map((u) =>
        direct && u && !String(u).includes('@') ? String(u) : proxyUrl(prefix, sourceId, u, token)
      );
      out.imageMode = direct ? 'direct' : 'proxy';
    }
    if ((data.type === 'audio' || data.type === 'video') && data.url) {
      // 音频直链模式：真实地址交给壳子，Referer/UA 走 header 带过去（少一跳）。
      // 直播流更是必须直连——经网关中转会因为「永不结束」把连接一直占着。
      const direct = data.type === 'audio' && this.config.audioMode !== 'proxy';
      if (!direct) out.proxyUrl = proxyUrl(prefix, sourceId, data.url, token);
    }
    return out;
  }

  async detail(sourceId, params, opts = {}) {
    const detail = await this.#call(sourceId, 'detail', params, {});
    return this.#decorate(detail, sourceId, opts);
  }

  async play(sourceId, params, opts = {}) {
    const play = await this.#call(sourceId, 'play', params, {});
    if (!play?.url || this.config.proxyMedia === false) return play;
    return {
      ...play,
      proxyUrl: proxyUrl(this.config.publicBase || '', sourceId, play.url, opts.token ?? (this.config.token || ''))
    };
  }

  /** 代理/播放器需要的请求头（Referer、UA、Cookie 等）。 */
  async requestHeadersFor(sourceId, target) {
    const rt = await this.runtime(sourceId);
    const adapter = rt.adapter;
    const headers =
      typeof adapter.requestHeaders === 'function'
        ? adapter.requestHeaders(target) || {}
        : { ...(adapter.source?.headers || {}) };
    // 代理是公开路径，不能让攻击者把 url 换成自己的域名后收走源站 Cookie。
    return sanitizeProxyHeaders(headers, target, this.registry.get(sourceId));
  }

  /**
   * 媒体/图片代理：用源自己的请求头（Referer/Cookie/UA）回源。
   * allowPrivate=false 防 SSRF；仅 http/https。
   */
  async proxy(sourceId, target, { timeout = 20_000, retry = 0 } = {}) {
    if (!/^https?:\/\//i.test(String(target || ''))) {
      throw new AppError(ErrorCode.PROXY_BLOCKED, `只允许 http/https：${target}`, 400);
    }
    // 不带 source 也要能代理：壳子拉封面/分片时往往只给 url，
    // 这时用一个通用 client（没有源级 header，但至少能取到公开地址）。
    if (!sourceId) {
      const client = this.bareClient || (this.bareClient = new HttpClient({ timeout }));
      return client.request(target, {
        responseType: 'buffer',
        timeout,
        allowPrivate: false,
        retry
      });
    }
    const rt = await this.runtime(sourceId);
    const adapter = rt.adapter;
    const entry = this.registry.get(sourceId);
    const headers = sanitizeProxyHeaders(
      typeof adapter.requestHeaders === 'function'
        ? adapter.requestHeaders(target) || {}
        : adapter.source?.headers || {},
      target,
      entry
    );
    // 不复用 adapter.http：它的默认 headers 里可能含源 Cookie，跨域目标必须用过滤后的副本。
    const client = new HttpClient({ headers, timeout, proxy: adapter.http?.proxy || '' });
    const res = await client.request(target, {
      responseType: 'buffer',
      timeout,
      allowPrivate: false,
      retry
    });
    return res;
  }

  async #decorate(detail, sourceId, opts) {    if (!detail) return detail;
    detail.sourceId = sourceId;
    if (detail.cover && this.config.proxyMedia !== false) {
      detail.coverProxy = proxyUrl(this.config.publicBase || '', sourceId, detail.cover, opts.token ?? (this.config.token || ''));
    }
    if (detail.chapters?.length) {
      detail.chapters = detail.chapters.map((c, i) => ({ ...c, index: Number.isFinite(c.index) ? c.index : i }));
    }
    return detail;
  }

  /**
   * 发现页：不靠用户先搜，直接从口碑源的首屏/首分类拼一组书架。
   * 只做聚合与去重，不新增抓取规则；单源失败/超时只是少一格，不影响整页。
   */
  async discover({ limit = 14, page = 1, refresh = false } = {}) {
    const pageSize = Math.max(1, Math.min(48, Number(limit) || 14));
    const pageNo = Math.max(1, Number(page) || 1);
    const key = `discover:${pageSize}`;
    const hit = this.discoverCache.get(key);
    if (!refresh && hit && Date.now() - hit.at < 10 * 60_000) {
      return pageDiscover(hit.data, pageNo, pageSize);
    }

    const started = Date.now();
    const entries = this.registry
      .list({ enabled: true, channel: 'pure' })
      .filter((e) => ['novel', 'comic', 'audio'].includes(e.mediaType));
    const picked = pickDiscoverSources(entries);
    // 每个口碑源多取一些首屏条目，发现页才能在客户端连续翻页；
    // 仍然只发一次首页请求，不额外抓站。
    const per = Math.max(24, pageSize * 3);

    const rows = await pMap(picked, async (entry) => {
      try {
        const home = await withTimeout(this.home(entry.id, { cacheTtl: 600_000 }), 5000, `${entry.name} 首页超时`);
        let items = Array.isArray(home.items) ? home.items : [];
        // 听书/部分漫画源首页只有分类，没有条目；退回第一个分类再拉一页
        if (!items.length && Array.isArray(home.classes) && home.classes.length) {
          const cat = await withTimeout(
            this.category(entry.id, { classId: home.classes[0].id, page: 1 }),
            5000,
            `${entry.name} 分类超时`
          );
          items = Array.isArray(cat.items) ? cat.items : [];
        }
        return {
          entry,
          ok: true,
          items: items
            .filter((it) => it && String(it.title || '').trim())
            .slice(0, per)
            .map((it) => ({
              ...it,
              sourceId: entry.id,
              sourceName: entry.name,
              mediaType: entry.mediaType
            }))
        };
      } catch (err) {
        return { entry, ok: false, error: err?.message || String(err), items: [] };
      }
    }, 8);

    const seen = new Set();
    const byType = { novel: [], comic: [], audio: [] };
    for (const row of rows) {
      for (const it of row.items) {
        const k = `${it.mediaType}|${String(it.title).replace(/\s+/g, '')}|${it.author || ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        byType[it.mediaType].push(it);
      }
    }
    // 首屏先给有封面的、像小说的：没有封面的会摆成一片黑块，散文/评论会毁掉「小说热读」。
    for (const type of Object.keys(byType)) {
      byType[type].sort(type === 'novel'
        ? (a, b) => shelfRank(b) - shelfRank(a)
        : (a, b) => Number(Boolean(b.cover)) - Number(Boolean(a.cover)));
    }

    const mkSection = (id, name, sub) => ({ id, name, sub, kind: id, items: byType[id].slice(0, per) });
    const sections = [
      mkSection('novel', '小说热读', '从口碑书源的首屏里挑的，点开直接读'),
      mkSection('comic', '漫画上新', '条漫/页漫都能在线翻'),
      mkSection('audio', '听书精选', '通勤路上，用耳朵读')
    ].filter((s) => s.items.length);

    let featured = pickFeatured([...byType.novel, ...byType.comic, ...byType.audio]);
    if (featured) {
      featured = { ...featured };
      featured.badge = featured.mediaType === 'comic' ? '漫画精选' : featured.mediaType === 'audio' ? '听书精选' : '编辑精选';
      featured.reason = String(featured.intro || featured.lastChapter || [featured.author, '打开就能读'].filter(Boolean).join(' · ')).slice(0, 92);
    }

    const data = {
      generatedAt: new Date().toISOString(),
      tookMs: Date.now() - started,
      featured,
      sections,
      stats: {
        picked: picked.length,
        ok: rows.filter((r) => r.ok && r.items.length).length,
        items: sections.reduce((n, s) => n + s.items.length, 0)
      }
    };
    this.discoverCache.set(key, { at: Date.now(), data });
    while (this.discoverCache.size > 8) this.discoverCache.delete(this.discoverCache.keys().next().value);
    return pageDiscover(data, pageNo, pageSize);
  }

  /**
   * 聚合搜索：并发受限、单源失败不影响整体。
   * @returns {{keyword:string,page:number,items:object[],sources:object[]}}
   */
  async search({ keyword = '', page = 1, mediaType, engine, channel = '', sources, limit = 20, concurrency, deadlineMs } = {}) {
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);

    const wanted = new Set((sources || []).map((s) => s.toLowerCase()));
    // 指定了 sources 就按指定来（管理台单源测试要能测圣人源）；
    // 否则按出口过滤：聚合搜索默认纯净，不会把圣人结果混进来。
    const candidates = this.registry
      .list({ mediaType, engine, enabled: true, channel: wanted.size ? '' : channel })
      .filter((e) => !wanted.size || wanted.has(e.id.toLowerCase()));

    const max = Math.max(1, Number(concurrency) || Number(this.config.searchConcurrency) || 6);
    // 每个源至少取 20 条再合并：输出 limit 只裁最终列表，否则算不出真实 total/hasMore
    const fetchLimit = Number(limit) === 0 ? 200 : Math.max(20, Math.min(200, Number(limit) || 20));
    const results = [];
    let cursor = 0;
    let timedOut = false;
    // 聚合搜索默认等全部源，但老 TVBox/前端扛不住 18 秒：调用方可以传 deadlineMs 做快首包，
    // 结果里的 partial 会如实标出来，不会把「只搜了一部分」伪装成完整结果。
    const requested = Number(deadlineMs);
    const budget = Number.isFinite(requested) && requested > 0 ? requested : Number(this.config.searchDeadlineMs) || 18_000;
    const deadline = Date.now() + Math.max(2_000, Math.min(60_000, budget));

    const worker = async () => {
      while (cursor < candidates.length) {
        if (Date.now() >= deadline) {
          results.push({ id: '__deadline__', name: '搜索时限', ok: false, skipped: true, error: '搜索达到时限，已返回部分结果', ms: 0, items: [] });
          break;
        }
        const entry = candidates[cursor++];
        const started = Date.now();
        try {
          const rt = await this.runtime(entry.id);
          if (!rt.adapter.capabilities().search) {
            results.push({ id: entry.id, name: entry.name, ok: false, skipped: true, error: '不支持搜索', ms: 0, items: [] });
            continue;
          }
          const remain = Math.max(1_000, deadline - Date.now());
          const data = await Promise.race([
            rt.call('search', { keyword: wd, page, sourceId: entry.id }),
            new Promise((_, reject) => {
              const t = setTimeout(() => reject(new Error(`搜索超时（${remain}ms）`)), remain);
              t.unref?.();
            })
          ]);
          const raw = data.items || [];
          // 一批上游根本不认 wd：传什么词都回整页热门（搜「庆余年」给你英超赛程）。
          // 这种结果混进聚合列表里比返回空还糟，按标题相关性筛一遍，筛空就当它没搜到。
          const hits = raw.filter((x) => matchKeyword(x.title || x.name, wd));
          results.push({
            id: entry.id,
            name: entry.name,
            ok: true,
            ms: Date.now() - started,
            items: hits.slice(0, fetchLimit),
            dropped: raw.length - hits.length,
            // 上游原件多大：0 条时靠它分清「空页」和「解析不出来」
            rawLen: Number(data.rawLen) || 0
          });
        } catch (err) {
          results.push({ id: entry.id, name: entry.name, ok: false, ms: Date.now() - started, error: err.message, items: [] });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(max, Math.max(1, candidates.length)) }, worker));
    const partial = timedOut || results.some((r) => r.id === '__deadline__');
    for (let i = results.length - 1; i >= 0; i--) if (results[i].id === '__deadline__') results.splice(i, 1);
    results.sort((a, b) => Number(b.ok) - Number(a.ok) || b.items.length - a.items.length || a.ms - b.ms);

    const kw = wd.toLowerCase();
    const rankTitle = (title, author) => {
      const t = String(title || '').toLowerCase();
      if (!t) return 0;
      let score = t === kw ? 100 : t.startsWith(kw) ? 80 : t.includes(kw) ? 60 : 40;
      const a = String(author || '').toLowerCase();
      if (a && kw && a.includes(kw)) score += 15;
      return score;
    };

    // 同一部作品在多个源出现时合成一条，保留最佳源作为播放/详情入口，其余进 sources。
    const merged = new Map();
    let collapsed = 0;
    for (const r of results) {
      for (const item of r.items) {
        const type = item.type || item.kind || mediaType || '';
        const key = `${dedupeKey(item.title || item.name)}|${type}`;
        if (key.length > 2 && merged.has(key)) {
          const old = merged.get(key);
          // 同一个源内部重复标题只算一次，避免 sourceCount 虚高
          if (!old.sources.some((s) => s.id === r.id)) {
            old.sourceCount += 1;
            old.sources.push({ id: r.id, name: r.name, itemId: item.id || item.url || '' });
            old.rank += 8;
            collapsed += 1;
          }
          continue;
        }
        const rank = rankTitle(item.title || item.name, item.author) + (r.ok ? 10 : 0) + Math.min(6, r.items.length);
        const row = {
          ...item,
          sourceId: r.id,
          sourceName: r.name,
          sourceCount: 1,
          sources: [{ id: r.id, name: r.name, itemId: item.id || item.url || '' }],
          rank
        };
        if (key.length > 2) merged.set(key, row);
        else merged.set(`${r.id}|${merged.size}`, row);
      }
    }
    const sorted = [...merged.values()].sort(
      (a, b) => b.rank - a.rank || b.sourceCount - a.sourceCount || String(a.title || '').localeCompare(String(b.title || ''), 'zh')
    );
    for (const item of sorted) delete item.rank;
    // limit=0 表示不截断；默认按请求量返回，避免一次把 200 多条推给前端。
    const cap = Number(limit) === 0 ? 0 : Math.max(1, Math.min(200, Number(limit) || 20));
    const items = cap ? sorted.slice(0, cap) : sorted;
    return {
      keyword: wd,
      page: Number(page) || 1,
      total: sorted.length,
      count: items.length,
      hasMore: items.length < sorted.length,
      collapsed,
      partial,
      items,
      sources: results.map(({ items: _items, ...rest }, i) => ({ ...rest, rank: i + 1, count: _items.length }))
    };
  }

  health() {
    const list = [...this.runtimes.values()].map((rt) => rt.health());
    return {
      ok: list.every((s) => s.available),
      sources: list,
      uptime: Math.round(process.uptime()),
      memory: Math.round(process.memoryUsage().rss / 1024 / 1024)
    };
  }
}

function stableKey(params) {
  const keys = Object.keys(params || {})
    .filter((k) => k !== 'sourceId')
    .sort();
  return keys.map((k) => `${k}=${typeof params[k] === 'object' ? JSON.stringify(params[k]) : params[k]}`).join('&');
}

export function withTimeout(promise, ms, message = '操作超时') {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new AppError(ErrorCode.UPSTREAM_TIMEOUT, message, 504)), ms);
      timer.unref?.();
    })
  ]);
}

export { toErrorPayload };
export { proxyUrl, sanitizeProxyHeaders } from './proxy-policy.js';

// 发现页选源：先按口碑名挑，挑不满再用同类型源补齐。
// 阅读/漫画/听书各占几格，避免首页被 100 多个小说源刷成单一书城。
const DISCOVER_PICKS = [
  { type: 'novel', want: 4, names: ['觅涯', '山海', '笔趣阁', '红袖招', '九怀', '爱书', '盐选'] },
  { type: 'comic', want: 2, names: ['动漫屋', '豆包漫画', '松子漫画', '免耽漫画', '爱奇艺漫画'] },
  { type: 'audio', want: 2, names: ['哔哩哔哩听书', '275听书', '随身评书', '第一故事', '蜻蜓FM'] }
];

/** 把完整发现页数据切成前端需要的一页；featured 只在第一页展示，避免翻页重复。 */
function pageDiscover(data, page, size) {
  const n = Math.max(1, Number(page) || 1);
  const per = Math.max(1, Number(size) || 14);
  const start = (n - 1) * per;
  const all = Array.isArray(data.sections) ? data.sections : [];
  const sections = all.map((s) => ({
    ...s,
    items: (s.items || []).slice(start, start + per),
    total: (s.items || []).length
  })).filter((s) => s.items.length);
  const hasMore = all.some((s) => (s.items || []).length > n * per);
  return {
    ...data,
    page: n,
    pageSize: per,
    sections,
    featured: n === 1 ? data.featured : null,
    hasMore,
    total: all.reduce((sum, s) => sum + (s.items || []).length, 0),
    stats: { ...(data.stats || {}), page: n }
  };
}

// 首屏主推：优先有封面、标题像小说/漫画、不是散文诗论的条目。
// 觅涯这类站首屏混着散文和评论，直接取第一条会把「试论……」推上 C 位。
/** 小说书架的排序：有封面、有连载更新、标题像故事的优先，散文/评论沉底。 */
function shelfRank(it) {
  const title = String((it && it.title) || '');
  let score = 0;
  if (it.cover) score += 4;
  if (it.lastChapter) score += 2;
  if (it.author) score += 1;
  if (title.length > 22) score -= 4;
  if (/散文|诗歌|随笔|杂文|评论|试论|读后感|纪实|访谈|序言|跋|——读《|读《/.test(title)) score -= 20;
  return score;
}

function pickFeatured(items) {
  const scored = items
    .filter((it) => it && it.title)
    .map((it) => {
      const title = String(it.title);
      let score = 0;
      if (it.cover) score += 5;
      if (it.author) score += 1;
      if (it.lastChapter) score += 1;
      if (title.length >= 2 && title.length <= 14) score += 3;
      else if (title.length > 26) score -= 4;
      if (/散文|诗歌|随笔|杂文|评论|试论|读后感|纪实|访谈|序言|跋/.test(title)) score -= 9;
      if (it.mediaType === 'novel') score += 1;
      return { it, score };
    })
    .sort((a, b) => b.score - a.score);
  return scored.length ? scored[0].it : null;
}

function pickDiscoverSources(entries) {  const out = [];
  const used = new Set();
  for (const group of DISCOVER_PICKS) {
    const pool = entries.filter((e) => e.mediaType === group.type && !used.has(e.id));
    for (const name of group.names) {
      if (out.filter((e) => e.mediaType === group.type).length >= group.want) break;
      const hit = pool.find((e) => !used.has(e.id) && String(e.name || '').includes(name));
      if (hit) {
        used.add(hit.id);
        out.push(hit);
      }
    }
    for (const e of pool) {
      if (out.filter((x) => x.mediaType === group.type).length >= group.want) break;
      if (used.has(e.id)) continue;
      used.add(e.id);
      out.push(e);
    }
  }
  return out;
}


/**
 * 搜索结果与关键词是否沾边：先看整串包含，再看关键词里有几个字出现在标题里（≥60% 算命中）。
 * 中文标题常带前缀（「【高清】庆余年 第二季」），整串匹配已经能过，这个兜底只挡纯噪声。
 */
export function matchKeyword(title, keyword) {
  const t = String(title || '').toLowerCase();
  const k = String(keyword || '').toLowerCase().trim();
  if (!k) return true;
  if (!t) return false;
  if (t.includes(k)) return true;
  const chars = [...k].filter((c) => /[\u4e00-\u9fa5a-z0-9]/i.test(c));
  if (!chars.length) return true;
  const hit = chars.filter((c) => t.includes(c)).length;
  return hit / chars.length >= 0.6;
}
