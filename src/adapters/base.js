import { AppError, ErrorCode } from '../core/errors.js';
import { HttpClient, CookieJar } from '../core/http.js';
import { mergeHeaders } from '../core/headers.js';

/**
 * 适配器基类。
 * 子类按能力实现 home/category/search/detail/toc/content/play 中的若干方法。
 */
export class BaseAdapter {
  constructor(source, ctx = {}) {
    this.source = source;
    this.ctx = ctx;
    this.logger = ctx.logger || null;
    this.config = ctx.config || {};
    this.http = null;
    this.ready = false;
    // 源文件里的 header 与凭证补丁（entry.headers）合成一份：
    // 凭证后写，同名覆盖；Drpy / Python 这类只读 source.headers 的引擎也能拿到。
    this.source.headers = mergeHeaders(source.raw?.header, source.headers);
  }

  get id() {
    return this.source.id;
  }

  get name() {
    return this.source.name || this.source.id;
  }

  capabilities() {
    return {
      home: false,
      category: false,
      search: false,
      detail: false,
      toc: false,
      content: false,
      play: false
    };
  }

  descriptor() {
    return {
      id: this.id,
      name: this.name,
      engine: this.source.engine,
      mediaType: this.source.mediaType,
      group: this.source.group || '',
      enabled: this.source.enabled !== false,
      capabilities: this.capabilities(),
      raw: {
        comment: this.source.comment || '',
        version: this.source.version || '',
        home: this.source.home || ''
      }
    };
  }

  createClient(opts = {}) {
    const jar = this.cookieJar || (this.cookieJar = new CookieJar());
    // allowPrivate 有两个入口：verifySource 直接传 ctx.allowPrivate，
    // 探活/运行态则把开关放在 ctx.config.allowPrivate。取到任意一个 false 都必须生效。
    const allowPrivate = this.ctx.allowPrivate !== undefined ? this.ctx.allowPrivate : this.config.allowPrivate;
    this.http = new HttpClient({
      headers: opts.headers || this.source.headers || {},
      timeout: opts.timeout || this.source.timeout || 15_000,
      cookieJar: opts.cookieJar || jar,
      concurrentRate: this.source.concurrentRate || '',
      logger: this.logger,
      sourceId: this.id,
      allowPrivate: allowPrivate !== false
    });
    return this.http;
  }

  async init() {
    this.ready = true;
  }

  /** 供代理层复用：返回访问某 URL 时应带的请求头。 */
  requestHeaders(url) {
    return { ...(this.source.headers || {}) };
  }

  unsupported(action) {
    return new AppError(ErrorCode.UNSUPPORTED, `源 ${this.id} 不支持 ${action}`, 400);
  }

  async home() {
    throw this.unsupported('home');
  }

  async category() {
    throw this.unsupported('category');
  }

  async search() {
    throw this.unsupported('search');
  }

  async detail() {
    throw this.unsupported('detail');
  }

  async toc() {
    throw this.unsupported('toc');
  }

  async content() {
    throw this.unsupported('content');
  }

  async play() {
    throw this.unsupported('play');
  }
}
