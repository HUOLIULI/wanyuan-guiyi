/**
 * drpy 影视源适配器（drpy2 传统 rule / drpy3 模块化）。
 * 同一沙箱执行脚本，声明式规则由 parse.js 解析，函数钩子直接调用。
 */
import crypto from 'node:crypto';
import { BaseAdapter } from '../base.js';
import { createSandbox } from './sandbox.js';
import { extractList, extractDetail } from './parse.js';
import { parseHeaderMeta, uaOf } from './compat.js';
import { makeMedia, makeList, makeHome, makeDetail, makePlay } from '../../core/model.js';
import { parsePlayStrings, pickVod } from '../../core/vod.js';
import { resolveUrl, stripTags } from '../../core/text.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { unpackScript } from '../../core/packed-script.js';

export class DrpyAdapter extends BaseAdapter {
  async init() {
    const raw = this.source.raw;
    const text = typeof raw === 'string' ? raw : raw?.code;
    if (!text || typeof text !== 'string') {
      throw new AppError(ErrorCode.BAD_REQUEST, `drpy 源 ${this.id} 缺少脚本内容`, 400);
    }
    // 少数源是 base64(gzip(js))，直接进沙箱会在第一行语法报错。
    const packed = unpackScript(text);
    if (!packed.code) {
      throw new AppError(
        ErrorCode.UNSUPPORTED,
        `drpy 源 ${this.id} 的脚本无法执行：${packed.reason || packed.kind}`,
        400
      );
    }
    const code = packed.code;
    this.packing = packed.kind;
    this.code = code;
    // vendor 里有一批标成 drpy2 的源，实际是 ESM（顶层 import/export）。
    // 只认 export default 会把它们丢进 CommonJS 沙箱，报
    // 「Cannot use import statement outside a module」。
    const esm = /^\s*(?:import|export)\s/m.test(code) || /export\s+default|@header\s*\(/.test(code);
    this.kind = this.source.engine === 'drpy3' || esm ? 'drpy3' : 'drpy2';

    this.meta = parseHeaderMeta(code);
    this.client = this.createClient({ headers: this.source.headers });

    this.sandbox = createSandbox({ code, kind: this.kind, adapter: this });
    const { exports, rule } = this.sandbox.init();
    this.exports = exports || {};
    // TVBox 的 JS spider 用 `export function __jsEvalReturn(){ return {home, category...} }`，
    // 不是 drpy 的 home/category 导出；能识别，但需要 cfg.ext 才能初始化。
    this.spiderHooks = typeof this.exports?.__jsEvalReturn === 'function';
    this.rule = rule || {};
    this.host = normalizeHost(this.meta.host || this.rule.host || this.exports?.meta?.host || '');
    if (this.host) this.source.host = this.host;

    // 规则里的 headers 支持 MOBILE_UA / PC_UA 占位
    const headers = { ...(this.rule.headers || {}), ...(this.source.headers || {}) };
    for (const [k, v] of Object.entries(headers)) this.client.headers[k] = uaOf(v);
    this.source.headers = headers;

    // 脚本顶层可能异步初始化（少数源用 top-level await 的变体），这里交给钩子首调
    this.title = this.meta.title || this.rule.title || this.source.name || this.id;
    this.ready = true;
  }

  capabilities() {
    const has = (n) => typeof this.exports?.[n] === 'function';
    return {
      home: has('home') || Boolean(this.rule.class_name || this.rule.推荐),
      category: has('category') || Boolean(this.rule.url || this.rule.class_name),
      search: has('search') || Boolean(this.rule.searchUrl),
      detail: has('detail') || Boolean(this.rule.detailUrl || this.rule.二级),
      toc: false,
      content: false,
      // 即使源没有 play 钩子，也能把选集地址原样交给壳子（或走 lazy 解析）
      play: true
    };
  }

  descriptor() {
    const base = super.descriptor();
    return { ...base, version: this.meta.version || base.version || '', kind: this.kind };
  }

  async home() {
    if (this.#has('home')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
      const result = await this.#exclusive(() => this.exports.home(ctx, {}));
      const home = normalizeHome(result ?? ctx.__result);
      return makeHome({ ...home, items: home.items.map((it) => this.#toMedia(it)) });
    }
    const classes = parseClasses(this.rule);
    const filters = parseFilters(this.rule.filter);
    return makeHome({ classes, filters, items: [] });
  }

  async category({ classId = '', page = 1, extend } = {}) {
    const tid = String(classId ?? '');
    const pg = Math.max(1, Number(page) || 1);
    const filter = toObject(extend);

    if (this.#has('category')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: pg, filter, extend: filter, classId: tid });
      const result = await this.#exclusive(() => this.exports.category(ctx, tid, pg, filter, filter));
      return toList(result ?? ctx.__result, pg, this.id, this.host);
    }

    const url = this.#categoryUrl(tid, pg, filter);
    if (!url) throw new AppError(ErrorCode.BAD_REQUEST, `源 ${this.id} 缺少分类地址规则`, 400);
    const html = await this.#fetch(url);
    const listRule = this.rule.一级 || this.rule.推荐;
    const rows = await extractList({ html, rule: listRule, baseUrl: url, sandbox: this.sandbox });
    return makeList({ items: rows.map((r) => this.#toMedia(r)), page: pg, pageCount: rows.length ? pg + 1 : pg });
  }

  async search({ keyword = '', page = 1, quick = false } = {}) {
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);
    const pg = Math.max(1, Number(page) || 1);

    if (this.#has('search')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: pg, key: wd });
      const result = await this.#exclusive(() => this.exports.search(ctx, wd, quick ? 1 : 0, pg));
      return toList(result ?? ctx.__result, pg, this.id, this.host);
    }

    if (!this.rule.searchUrl) throw this.unsupported('search');
    const url = this.#searchUrl(wd, pg);
    const html = await this.#fetch(url);
    const listRule = this.rule.搜索 || this.rule.一级;
    const rows = await extractList({ html, rule: listRule, baseUrl: url, sandbox: this.sandbox });
    return makeList({ items: rows.map((r) => this.#toMedia(r)), page: pg, pageCount: rows.length ? pg + 1 : pg });
  }

  async detail({ id } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少影片 id', 400);
    const rawId = String(id);

    if (this.#has('detail')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
      const result = await this.#exclusive(() => this.exports.detail(ctx, rawId));
      return this.#toDetail(pickDetailObject(result ?? ctx.__result), rawId);
    }

    const url = this.#detailUrl(rawId);
    if (!url) {
      // 没有详情页规则时，把列表项当作完整信息
      return this.#toDetail({ vod_id: rawId, vod_name: rawId }, rawId);
    }
    const html = await this.#fetch(url);
    let obj = {};
    if (this.rule.二级) {
      obj = await extractDetail({ html, rule: this.rule.二级, baseUrl: url, sandbox: this.sandbox });
    } else {
      obj = guessDetail(html, url);
    }
    if (!obj.vod_name) obj.vod_name = this.rule.title || rawId;
    if (!obj.vod_play_url) {
      // 部分源在详情页直接给出播放页链接
      const play = extractPlayLink(html, url);
      if (play) obj.vod_play_url = `正片$${play}`;
    }
    return this.#toDetail(obj, rawId);
  }

  async play({ id, flag, flags, vipFlags } = {}) {
    const epId = String(id || '');
    if (!epId) throw new AppError(ErrorCode.BAD_REQUEST, '缺少播放 id', 400);

    if (this.#has('play')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
      const result = await this.#exclusive(() => this.exports.play(ctx, flag || '', epId, flags || [], vipFlags || []));
      const out = typeof result === 'string' ? { url: result } : result || {};
      const url = out.playUrl || out.url || epId;
      return makePlay({
        url,
        parse: Number(out.parse) || 0,
        headers: { ...this.requestHeaders(url), ...(out.header || out.headers || {}) },
        jx: out.jx,
        danmaku: out.danmaku
      });
    }

    if (this.rule.lazy) {
      const out = await this.#exclusive(() => this.sandbox.runHook(this.rule.lazy, epId, { flag }));
      if (typeof out === 'string' && out) {
        return makePlay({ url: out, parse: 0, headers: this.requestHeaders(out) });
      }
      if (out && typeof out === 'object') {
        const url = out.playUrl || out.url || epId;
        return makePlay({
          url,
          parse: Number(out.parse) || 0,
          headers: { ...this.requestHeaders(url), ...(out.header || out.headers || {}) },
          jx: out.jx,
          danmaku: out.danmaku
        });
      }
    }

    const url = /^https?:\/\//i.test(epId) ? epId : resolveUrl(this.host, epId);
    return makePlay({ url, parse: this.rule.play_parse ? 1 : 0, headers: this.requestHeaders(url) });
  }

  requestHeaders(url) {
    const headers = { ...(this.rule.headers || {}), ...(this.source.headers || {}) };
    for (const [k, v] of Object.entries(headers)) headers[k] = uaOf(v);
    if (this.host) headers.Referer = this.host;
    return headers;
  }

  /** 补全相对地址：影视源大量使用 `/cover/x.jpg` 这类写法。 */
  #abs(url) {
    const s = String(url || '').trim();
    if (!s || /^https?:\/\//i.test(s)) return s;
    return this.host ? resolveUrl(this.host, s) : s;
  }

  #has(name) {
    return typeof this.exports?.[name] === 'function';
  }

  /** 单源串行执行脚本，避免沙箱全局变量（input/VOD/fetch_params）互相污染。 */
  async #exclusive(fn) {
    if (!this.queue) this.queue = Promise.resolve();
    const prev = this.queue;
    let done;
    this.queue = new Promise((r) => (done = r));
    await prev;
    try {
      return await fn();
    } finally {
      done();
    }
  }

  async #fetch(url) {
    const res = await this.client.get(url);
    return res.text;
  }

  #toMedia(row = {}) {
    // 只有“纯对象”才当作 vod_* 原始数据；DOM 节点/函数等一律忽略
    const raw = row.extra?.raw && isPlainObject(row.extra.raw) ? row.extra.raw : null;
    if (raw) {
      const v = pickVod(raw);
      if (v.title) return makeMedia({ ...v, id: v.id || row.url, sourceId: this.id, extra: { ...raw, url: row.url } });
    }
    const v = pickVod(row);
    return makeMedia({
      ...v,
      id: row.url || v.id || row.title,
      sourceId: this.id,
      title: row.title || v.title,
      cover: this.#abs(row.cover || v.cover),
      remarks: row.remark || v.remarks,
      lastChapter: row.remark || '',
      extra: { url: row.url }
    });
  }

  #toDetail(obj = {}, id = '') {
    const v = pickVod(obj);
    let lines = parsePlayStrings(obj.vod_play_from, obj.vod_play_url);
    if (!lines.length && typeof obj.vod_play_url === 'string' && obj.vod_play_url) {
      lines = parsePlayStrings('', obj.vod_play_url);
    }
    if (!lines.length && Array.isArray(obj.vod_play_url)) {
      lines = [{ name: '默认', episodes: obj.vod_play_url.map((u, i) => ({ id: String(u), name: `第${i + 1}集`, url: String(u) })) }];
    }
    return makeDetail({
      ...v,
      id: v.id || id,
      sourceId: this.id,
      cover: this.#abs(v.cover),
      title: v.title || id,
      chapters: [],
      lines,
      playFrom: lines.map((l) => l.name).join(','),
      extra: { raw: obj, detailUrl: this.#detailUrl(id) }
    });
  }

  #categoryUrl(classId, page, extend) {
    let tpl = String(this.rule.url || this.rule.homeUrl || '');
    if (!tpl) tpl = this.host;
    if (!tpl) return '';
    tpl = applyFilterUrl(tpl, this.rule.filter_url, extend);
    tpl = tpl
      .replace(/fyclass/g, encodeURIComponent(classId))
      .replace(/fypage/g, String(page))
      .replace(/\{cateId\}/g, encodeURIComponent(classId))
      .replace(/\{catePg\}/g, String(page))
      .replace(/\{\{fl\.(\w+)\}\}/g, (_, k) => encodeURIComponent(extend[k] ?? ''));
    return absolutize(tpl, this.host);
  }

  #searchUrl(wd, page) {
    let tpl = String(this.rule.searchUrl || '');
    if (!tpl) return '';
    tpl = tpl
      .replace(/\*\*/g, encodeURIComponent(wd))
      .replace(/\{wd\}/g, encodeURIComponent(wd))
      .replace(/fypage/g, String(page))
      .replace(/\{pg\}/g, String(page));
    return absolutize(tpl, this.host);
  }

  #detailUrl(id) {
    const tpl0 = String(this.rule.detailUrl || '');
    if (!tpl0) return /^https?:\/\//i.test(id) ? id : this.host ? absolutize(id, this.host) : '';
    const fyid = id.includes('$') ? id.split('$').filter(Boolean).pop() : id;
    const tpl = tpl0
      .replace(/fyid/g, fyid)
      .replace(/\{id\}/g, fyid)
      .replace(/fypage/g, '1');
    return absolutize(tpl, this.host);
  }
}

/** drpy3 home 结果 → 统一 Home。 */
export function normalizeHome(input = {}) {
  const out = { classes: [], items: [], filters: [] };
  if (!input || typeof input !== 'object') return out;

  const classes = input.class || input.classes || input.categories || [];
  if (Array.isArray(classes)) {
    out.classes = classes
      .map((c) => {
        if (Array.isArray(c)) return { id: String(c[0] ?? ''), name: String(c[1] ?? c[0] ?? '') };
        if (typeof c === 'string') return { id: c, name: c };
        return { id: String(c.type_id ?? c.id ?? c.name ?? ''), name: String(c.type_name ?? c.name ?? c.id ?? '') };
      })
      .filter((c) => c.id && c.name);
  } else if (classes && typeof classes === 'object') {
    out.classes = Object.entries(classes).map(([id, name]) => ({ id, name: String(name) }));
  }

  out.filters = normalizeFilters(input.filters);
  const list = input.list || input.items || [];
  if (Array.isArray(list)) out.items = list;
  return out;
}

function normalizeFilters(input) {
  if (!input) return [];
  const arr = Array.isArray(input)
    ? input
    : typeof input === 'object'
      ? Object.entries(input).map(([key, v]) => ({ key, ...(typeof v === 'object' ? v : { name: String(v) }) }))
      : [];
  return arr
    .map((f) => {
      if (!f) return null;
      const id = String(f.key ?? f.id ?? f.name ?? '');
      const name = String(f.name ?? f.key ?? id);
      const values = (f.value || f.values || []).map((v) =>
        typeof v === 'object'
          ? { id: String(v.v ?? v.id ?? v.n ?? ''), name: String(v.n ?? v.name ?? v.v ?? '') }
          : { id: String(v), name: String(v) }
      );
      return { id, name, values };
    })
    .filter((f) => f && f.id);
}

export function parseClasses(rule = {}) {
  const names = String(rule.class_name || '').split('&');
  const ids = String(rule.class_url || '').split('&');
  const out = [];
  names.forEach((name, i) => {
    const n = name.trim();
    const id = (ids[i] || n).trim();
    if (n && id) out.push({ id, name: n });
  });
  return out;
}

/** drpy2 的 filter 是 base64(JSON)，元素形如 {key,name,value:[{n,v}]}。 */
export function parseFilters(input) {
  if (!input) return [];
  let json = input;
  if (typeof input === 'string') {
    const text = input.trim();
    if (!text) return [];
    try {
      json = JSON.parse(text);
    } catch {
      try {
        json = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
      } catch {
        return [];
      }
    }
  }
  return normalizeFilters(json);
}

function toList(result, page, sourceId = '', base = '') {
  const items = normalizeListItems(result, sourceId, base);
  return makeList({
    items,
    page: Number(result?.page) || page,
    pageCount: Number(result?.pagecount) || Number(result?.pageCount) || page,
    limit: Number(result?.limit) || items.length,
    total: Number(result?.total) || 0
  });
}

function normalizeListItems(result, sourceId = '', base = '') {
  const list = Array.isArray(result) ? result : result?.list || result?.items || [];
  return list
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const v = pickVod(item);
      return makeMedia({
        ...v,
        sourceId,
        id: v.id || v.title,
        title: v.title || '未命名',
        cover: base && v.cover && !/^https?:\/\//i.test(v.cover) ? resolveUrl(base, v.cover) : v.cover,
        extra: { raw: isPlainObject(item) ? item : {} }
      });
    });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function pickDetailObject(result) {
  if (!result) return {};
  if (Array.isArray(result)) return result[0] || {};
  if (Array.isArray(result.list)) return result.list[0] || {};
  return result;
}

function toObject(extend) {
  if (!extend) return {};
  if (typeof extend === 'string') {
    try {
      return JSON.parse(extend);
    } catch {
      return {};
    }
  }
  return typeof extend === 'object' ? extend : {};
}

function applyFilterUrl(tpl, filterUrl, extend) {
  if (!filterUrl) return tpl;
  const filled = String(filterUrl).replace(
    /\{\{\s*fl\.(\w+)\s*(?:or\s*["']([^"']*)["'])?\s*\}\}/g,
    (_, key, fallback) => encodeURIComponent(extend[key] ?? fallback ?? '')
  );
  if (!filled) return tpl;
  return tpl + (tpl.includes('?') ? '&' : '?') + filled.replace(/^[?&]/, '');
}

function absolutize(url, host) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (!host) return s;
  return resolveUrl(host.endsWith('/') ? host : host + '/', s.replace(/^\//, ''));
}

function normalizeHost(host) {
  let h = String(host || '').trim();
  if (!h) return '';
  if (/%[0-9a-f]{2}/i.test(h)) {
    try {
      h = decodeURIComponent(h);
    } catch {
      /* 保留原值 */
    }
  }
  if (!/^https?:\/\//i.test(h)) h = 'https://' + h;
  return h.replace(/\/+$/, '');
}

function guessDetail(html = '', url = '') {
  const title = /<title>([^<]+)<\/title>/i.exec(html)?.[1] || '';
  const img = /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i.exec(html)?.[1] || '';
  const desc = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)/i.exec(html)?.[1] || '';
  return {
    vod_name: stripTags(title),
    vod_pic: img ? resolveUrl(url, img) : '',
    vod_content: stripTags(desc)
  };
}

function extractPlayLink(html, baseUrl) {
  const m = /(?:play|player)[^"']*\?[^"']+/i.exec(html);
  return m ? resolveUrl(baseUrl, m[0]) : '';
}

export default DrpyAdapter;
