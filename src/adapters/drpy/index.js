/**
 * drpy 影视源适配器（drpy2 传统 rule / drpy3 模块化）。
 * 同一沙箱执行脚本，声明式规则由 parse.js 解析，函数钩子直接调用。
 */
import crypto from 'node:crypto';
import { BaseAdapter } from '../base.js';
import { createSandbox } from './sandbox.js';
import { extractList, extractDetail } from './parse.js';
import { parseHeaderMeta, uaOf } from './compat.js';
import { makeMedia, makeList, makeHome, makeDetail, makePlay, makeContent } from '../../core/model.js';
import { parsePlayStrings, pickVod } from '../../core/vod.js';
import { resolveUrl, stripTags } from '../../core/text.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { unpackScript } from '../../core/packed-script.js';
import { playScheme } from '../../core/play-url.js';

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
    // 不是 drpy 的 home/category 导出。以前只记了一个 spiderHooks 标记却从没调用，
    // 这类源（爱看机器人、布布、灯泡网盘等一大批）会永远空首页。
    // 先取回钩子集合，再统一走下面的 init。
    if (typeof this.exports?.__jsEvalReturn === 'function') {
      const hooks = await this.exports.__jsEvalReturn();
      if (hooks && typeof hooks === 'object') {
        this.exports = { ...this.exports, ...hooks };
        this.spiderHooks = true;
      }
    }
    this.rule = rule || {};
    // 很多 drpy3 脚本把站点写在模块内的 `let host = 'https://...'`，既不在
    // meta 也不在 rule 里。以前这里只能拿到空 host，接下来凡是相对地址、
    // Referer、图片补全都会退回「源文件路径」这种非法 URL。把脚本里明确的
    // host/baseUrl 变量兜底读出来，别让适配层比源本身还瞎。
    this.host = normalizeHost(
      this.meta.host || this.rule.host || this.exports?.meta?.host || inferHost(code) || ''
    );
    if (this.host) this.source.host = this.host;

    // drpy2 的模板源（APPV2 一类）把真实站点放在 hostJs 里，由 rule.params
    // 在运行时拆出来；不执行 hostJs 就永远没有 host，后续分类/搜索全是非法 URL。
    // 这里只取 host，不跑 预处理（避免首屏请求在 init 阶段重复/产生副作用）。
    if (this.rule?.hostJs) {
      try {
        const hostValue = await this.sandbox.runHook(this.rule.hostJs, this.source, { rule: this.rule });
        const next = normalizeHost(hostValue || this.sandbox.ctx?.HOST || this.sandbox.ctx?.HOST_URL || '');
        if (next) {
          this.host = next;
          this.source.host = next;
        }
      } catch {
        // hostJs 失败不阻断加载：保留 meta/脚本推断出的 host，让体检给出真实错误。
      }
    }

    // 规则里的 headers 支持 MOBILE_UA / PC_UA 占位
    const headers = { ...(this.rule.headers || {}), ...(this.source.headers || {}) };
    for (const [k, v] of Object.entries(headers)) this.client.headers[k] = uaOf(v);
    this.source.headers = headers;

    // 脚本自己的 init(cfg) 必须真的跑：TVBox JS spider 的 HOST、请求头、
    // cookie 基本都在这里设置；不跑就等于拿一个没配置的源去请求。
    if (typeof this.exports?.init === 'function') {
      const ext = parseExt(this.source.extend ?? this.source.ext ?? this.source.raw?.site?.ext ?? {});
      await this.exports.init({ ...this.source, ext, cfg: { ext } });
    }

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
      content: Boolean(this.rule['正文'] || this.rule.content),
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
      // TVBox JS spider 的签名是 home(filter)，drpy 的签名是 home(ctx)。
      // 之前统一按 drpy 传 ctx，TVBox 源会把 ctx 当成 filter，虽然多数源不用参数，
      // 但像布布/火云这种把 filter 传进 URL 的源会直接出错。
      // TVBox spider: home(filter)；drpy3 模块: home()/home(filter)；drpy2: home(ctx)。
      const args = this.spiderHooks || this.kind === 'drpy3' ? [{}] : [ctx, {}];
      const result = parseMaybeJson(
        (await this.#exclusive(() => this.exports.home(...args))) ?? (this.spiderHooks ? null : ctx.__result)
      );
      const home = normalizeHome(result);
      // drpy3 常见拆法：home() 只回分类，homeVod() 才回首屏内容。
      // 只调 home 会把「有分类、有内容」的源判成空源，体检直接红。
      if (!home.items.length && this.#has('homeVod')) {
        const vodCtx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
        const vod = parseMaybeJson(
          (await this.#exclusive(() =>
            this.exports.homeVod(...(this.spiderHooks || this.kind === 'drpy3' ? [] : [vodCtx]))
          )) ??
            (this.spiderHooks ? null : vodCtx.__result)
        );
        home.items = normalizeHome(vod).items;
      }
      return makeHome({ ...home, items: home.items.map((it) => this.#toMedia(it)) });
    }
    const classes = await this.#scriptClasses();
    const filters = parseFilters(this.rule.filter);
    return makeHome({ classes, filters, items: [] });
  }

  async category({ classId = '', page = 1, extend } = {}) {
    const tid = String(classId ?? '');
    const pg = Math.max(1, Number(page) || 1);
    const filter = toObject(extend);

    if (this.#has('category')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: pg, filter, extend: filter, classId: tid });
      const result = parseMaybeJson(
        (await this.#exclusive(() =>
          this.spiderHooks || this.kind === 'drpy3'
            ? this.exports.category(tid, pg, filter, filter)
            : this.exports.category(ctx, tid, pg, filter, filter)
        )) ?? (this.spiderHooks ? null : ctx.__result)
      );
      return toList(result, pg, this.id, this.host);
    }

    const url = this.#categoryUrl(tid, pg, filter);
    if (!url) throw new AppError(ErrorCode.BAD_REQUEST, `源 ${this.id} 缺少分类地址规则`, 400);
    const html = await this.#fetch(url);
    const listRule = this.rule.一级 || this.rule.推荐;
    Object.assign(this.sandbox.ctx, {
      KEY: '', key: '', MY_CATE: tid, MY_PAGE: pg, page: pg, classId: tid
    });
    const rows = await extractList({
      html, rule: listRule, baseUrl: url, sandbox: this.sandbox, input: url
    });
    return makeList({ items: rows.map((r) => this.#toMedia(r)), page: pg, pageCount: rows.length ? pg + 1 : pg });
  }

  async search({ keyword = '', page = 1, quick = false } = {}) {
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);
    const pg = Math.max(1, Number(page) || 1);

    if (this.#has('search')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: pg, key: wd });
      const result = parseMaybeJson(
        (await this.#exclusive(() =>
          this.spiderHooks || this.kind === 'drpy3'
            ? this.exports.search(wd, quick ? 1 : 0, pg)
            : this.exports.search(ctx, wd, quick ? 1 : 0, pg)
        )) ?? (this.spiderHooks ? null : ctx.__result)
      );
      return toList(result, pg, this.id, this.host);
    }

    if (!this.rule.searchUrl) throw this.unsupported('search');
    const url = this.#searchUrl(wd, pg);
    const html = await this.#fetch(url);
    const listRule = this.rule.搜索 || this.rule.一级;
    Object.assign(this.sandbox.ctx, {
      KEY: wd, key: wd, MY_CATE: '', MY_PAGE: pg, page: pg
    });
    const rows = await extractList({
      html, rule: listRule, baseUrl: url, sandbox: this.sandbox, input: url
    });
    return makeList({ items: rows.map((r) => this.#toMedia(r)), page: pg, pageCount: rows.length ? pg + 1 : pg });
  }

  async detail({ id } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少影片 id', 400);
    const rawId = String(id);

    if (this.#has('detail')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
      const result = parseMaybeJson(
        (await this.#exclusive(() =>
          this.spiderHooks || this.kind === 'drpy3'
            ? this.exports.detail(rawId)
            : this.exports.detail(ctx, rawId)
        )) ?? (this.spiderHooks ? null : ctx.__result)
      );
      return this.#toDetail(pickDetailObject(result), rawId);
    }

    const url = this.#detailUrl(rawId);
    if (!url) {
      // 没有详情页规则时，把列表项当作完整信息
      return this.#toDetail({ vod_id: rawId, vod_name: rawId }, rawId);
    }
    const html = await this.#fetch(url);
    let obj = {};
    if (this.rule.二级) {
      obj = await extractDetail({
        // drpy 的 `二级` 脚本通常直接 `request(input)`；input 必须是详情 URL，
        // 不是列表里的裸 id。传 rawId 会让奇奇/爱奇艺这类 API 源把 id 当 URL 请求。
        html, rule: this.rule.二级, baseUrl: url, sandbox: this.sandbox, input: url
      });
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

  /**
   * 正文 / 看图 / 音轨钩子。
   *
   * drpy 传统是影视源，但一批 JSON API（番茄小说、漫画 API）本身就用 drpy 的
   * `搜索/一级/二级` 三件套描述目录，只缺「取一章内容」这一跳。没有这个入口时，
   * 即使源写对了目录，T4 播放阶段也会落到 `unsupported(content)`，壳子里表现为
   * 「目录能打开、点章节空白」。这里只接显式声明了 `正文` / `content` 的源，
   * 不改变纯影视源的既有行为。
   */
  async content({ id, chapterUrl } = {}) {
    const hook = this.rule?.正文 || this.rule?.content;
    if (!hook) throw this.unsupported('content');
    const target = String(chapterUrl || id || '');
    if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '缺少章节 id', 400);

    const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
    const result = await this.#exclusive(() => this.sandbox.runHook(hook, target, { rule: this.rule }));
    const raw = result ?? ctx.__result;
    if (Array.isArray(raw)) {
      return makeContent({ type: 'image', images: raw, id: target });
    }
    if (raw && typeof raw === 'object') {
      const images = Array.isArray(raw.images) ? raw.images : [];
      return makeContent({
        ...raw,
        id: target,
        type: raw.type || (images.length ? 'image' : 'text'),
        images,
        text: raw.text ?? raw.content ?? ''
      });
    }
    return makeContent({ type: 'text', text: String(raw ?? ''), id: target });
  }

  async play({ id, flag, flags, vipFlags } = {}) {
    const epId = String(id || '');
    if (!epId) throw new AppError(ErrorCode.BAD_REQUEST, '缺少播放 id', 400);

    if (this.#has('play')) {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
      const result = parseMaybeJson(
        (await this.#exclusive(() =>
          this.spiderHooks || this.kind === 'drpy3'
            ? this.exports.play(flag || '', epId, flags || [], vipFlags || [])
            : this.exports.play(ctx, flag || '', epId, flags || [], vipFlags || [])
        )) ?? (this.spiderHooks ? null : ctx.__result)
      );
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

    // magnet/ed2k 是完整 URI，不能按相对路径拼到站点根上。
    const url = playScheme(epId) !== 'http' ? epId : (/^https?:\/\//i.test(epId) ? epId : resolveUrl(this.host, epId));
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

  /** drpy2 的 class_parse 是脚本分类：`rule.classes = [...]; input = rule.classes`。 */
  async #scriptClasses() {
    const run = async (code) => {
      const ctx = this.sandbox.buildCtx({ rule: this.rule, page: 1 });
      const result = await this.#exclusive(() =>
        this.sandbox.runHook(code, null, { rule: this.rule })
      );
      const raw = result || this.rule.classes || this.sandbox.ctx?.rule?.classes || ctx.__result;
      return normalizeHome(Array.isArray(raw) ? { classes: raw } : raw).classes;
    };

    for (const code of [this.rule?.class_parse, this.rule?.['预处理']]) {
      if (!code) continue;
      try {
        const classes = await run(code);
        if (classes.length) return classes;
      } catch {
        // 继续尝试下一个入口；最后回落到静态 class_name
      }
    }
    return parseClasses(this.rule);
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
      .replace(/\{cateId\}/g, encodeURIComponent(classId))
      .replace(/\{catePg\}/g, String(page))
      .replace(/\{\{fl\.(\w+)\}\}/g, (_, k) => encodeURIComponent(extend[k] ?? ''));
    tpl = fillPage(tpl, page);
    return absolutize(tpl, this.host);
  }

  #searchUrl(wd, page) {
    let tpl = String(this.rule.searchUrl || '');
    if (!tpl) return '';
    tpl = fillPage(
      tpl
        .replace(/\*\*/g, encodeURIComponent(wd))
        .replace(/\{wd\}/g, encodeURIComponent(wd)),
      page
    ).replace(/\{pg\}/g, String(page));
    return absolutize(tpl, this.host);
  }

  #detailUrl(id) {
    const tpl0 = String(this.rule.detailUrl || '');
    if (!tpl0) return /^https?:\/\//i.test(id) ? id : this.host ? absolutize(id, this.host) : '';
    const raw = id.includes('$') ? id.split('$').filter(Boolean).pop() : id;
    // 详情模板里的 fyid 是占位符，但 `subkey=fyid` 是接口固定参数，不能一起替换。
    // 只替换 `{id}` 和 `fyid=fyid` 这种真正的占位；没有占位时按 FY 接口补 tvid。
    let tpl = tpl0.replace(/\{id\}/g, raw).replace(/([?&])fyid=fyid(?=&|$)/g, `$1fyid=${raw}`);
    // 没写占位符的模板保持原样（不少源详情 URL 本身就是固定接口）。
    if (/pcw-api\.iqiyi\.com\/video\/video\/videoinfowithuser\/fyid/.test(tpl) && !/[?&]tvid=/.test(tpl)) {
      const num = String(raw).match(/(?:^|[\/=&])(\d{5,})$/)?.[1] || raw;
      tpl += `&tvid=${encodeURIComponent(num)}`;
    }
    tpl = fillPage(tpl, 1);
    return absolutize(tpl, this.host);
  }
}

/** drpy3 home 结果 → 统一 Home。 */
export function normalizeHome(input = {}) {
  const out = { classes: [], items: [], filters: [] };
  input = parseMaybeJson(input);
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
  result = parseMaybeJson(result);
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
  result = parseMaybeJson(result);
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
  // `{{fl.sort or 75}}` 这种不带引号的默认值在 drpy 源里非常常见；
  // 之前只认 `or "75"`，模板原样发给站点，分类页必然 404/空。
  const filled = String(filterUrl)
    .replace(
      /\{\{\s*fl\.(\w+)\s*(?:or\s*["']([^"']*)["'])?\s*\}\}/g,
      (_, key, fallback) => encodeURIComponent(extend[key] ?? fallback ?? '')
    )
    .replace(
      /\{\{\s*fl\.(\w+)\s*or\s*([\w.-]+)\s*\}\}/g,
      (_, key, fallback) => encodeURIComponent(extend[key] ?? fallback)
    );
  if (!filled) return tpl;
  const body = filled.replace(/^[?&]/, '');
  // drpy 的 filter_url 不是追加参数：`url` 里的 `fyfilter` 就是它的占位符。
  // 以前直接拼成 `?fyfilter&classid=...`，站点拿到一个字面量 fyfilter，分类页永远空。
  if (/fyfilter/.test(tpl)) return tpl.replace(/fyfilter/g, body);
  return tpl + (tpl.includes('?') ? '&' : '?') + body;
}

/** drpy 的 fypage 允许算术，如 `(fypage-1)*21`；不能把表达式原样发给站点。 */
function fillPage(tpl, page) {
  const pg = Math.max(1, Number(page) || 1);
  let out = String(tpl);
  out = out.replace(/\(?\s*fypage\s*-\s*1\s*\)?\s*\*\s*(\d+)/gi, (_, n) => String((pg - 1) * Number(n)));
  out = out.replace(/\(?\s*fypage\s*\+\s*(\d+)\s*\)?/gi, (_, n) => String(pg + Number(n)));
  out = out.replace(/\(?\s*fypage\s*-\s*1\s*\)?/gi, String(pg - 1));
  out = out.replace(/fypage\s*\*\s*(\d+)/gi, (_, n) => String(pg * Number(n)));
  out = out.replace(/fypage/gi, String(pg));
  // `offset=((fypage-1)*21)` 替换后是 `(0)`，部分站点不接受带括号的数值。
  out = out.replace(/\((\d+)\)/g, '$1');
  return out;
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

/**
 * drpy3 的钩子大量返回 `JSON.stringify({...})`，不是对象。
 * 以前直接把字符串丢给 normalizeHome / toList，读 `.list` 永远是空，
 * 结果就是「脚本明明返回了 20 条，体检却记 0 条」。这里只解析“看起来像
 * JSON 的字符串”，普通播放地址、HTML 片段原样返回，避免误伤。
 */
/** TVBox 的 ext 可能是对象，也可能是 JSON 字符串；别把字符串直接丢给 cfg.ext.host。 */
function parseExt(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  const text = value.trim();
  if (!text.startsWith('{')) return { ext: text };
  try {
    return JSON.parse(text);
  } catch {
    return { ext: text };
  }
}

function parseMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text || !/^[[{]/.test(text)) return value;
  try {
    return JSON.parse(text);
  } catch {
    return value;
  }
}

/** 从不带 meta 的脚本里兜底找站点根，优先 host/baseUrl 变量，其次首个绝对地址。 */
function inferHost(code) {
  const text = String(code || '');
  const named = /(?:^|\n)\s*(?:let|var|const)?\s*(?:host|HOST|baseUrl|BASE_URL|siteUrl|SITE_URL)\s*=\s*['"](https?:\/\/[^'"]+)['"]/i.exec(
    text
  );
  if (named) return named[1];
  const first = /['"](https?:\/\/[^'"\s]+)['"]/i.exec(text);
  return first ? first[1] : '';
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
