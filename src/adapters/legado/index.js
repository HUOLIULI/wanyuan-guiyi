/**
 * Legado 书源 / 漫画源 / 听书源适配器。
 * 输出统一 Media / Chapter / Content 结构。
 */
import * as cheerio from 'cheerio';
import { BaseAdapter } from '../base.js';
import { RuleEngine, refText, refAttr, refHtml } from './engine.js';
import {
  normalizeBookSource,
  parseExploreUrl,
  syntheticClasses,
  isSyntheticClassId,
  syntheticKeywordOf
} from './source.js';
import { makeMedia, makeList, makeDetail, makeContent, MediaType } from '../../core/model.js';
import { cleanTitle, extractImages, stripTags, sanitizeHtml } from '../../core/text.js';
import { resolveUrl as baseResolveUrl } from '../../core/text.js';
import { parseSearchRequest, fillSearchRequest, encodeSearchKeyword } from './search-request.js';

/** 预热用的分类词：跳过「全部 / 最新 / 完本」这种搜不出东西的泛词。 */
const GENERIC_CLASS = /^(全部|最新|最近更新|完本|完结|全本|排行|推荐)$/;

export function pickRecKeyword(classes = []) {
  const hit = (classes || []).find((c) => c?.name && !GENERIC_CLASS.test(String(c.name).trim()));
  return hit?.name || '';
}

/**
 * Legado 的链接可以带调用参数：`https://x/1.html,{"webView":true}`（也见到 URL 编码成 `,%7B...%7D`）。
 * 这些参数是给壳子用的，请求时必须剥掉，否则会把整个尾巴当成路径。
 */
const AUTH_WALL = /登录信息已失效|账号信息异常|免登录访问次数已达上限|请登录后(?:刷新|阅读)|请重新登录/;

/** 源站把「请登录」当正文返回时，不能当成功章节交给阅读器。 */
export function isLoginWallText(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.length < 400 && AUTH_WALL.test(t);
}

/**
 * 聚合类书源（大灰狼 / 阅读神评一类）把「书、章」压进 data URL：
 * `data:;base64,<payload>,{"type":"qingtian"}`。这不是可 GET 的地址，
 * 而是把状态直接交给规则里的脚本；再去 HTTP 只会挂到超时。
 */
export function parseDataState(url) {
  const m = /^data:;base64,([A-Za-z0-9+/=]+)/.exec(String(url || '').trim());
  if (!m) return null;
  try {
    const text = Buffer.from(m[1], 'base64').toString('utf8');
    return { payload: m[1], text, state: JSON.parse(text) };
  } catch {
    return null;
  }
}

const PSEUDO_HREF = /^\s*(?:javascript:|#|void\(|about:)/i;

/** 目录里的导航项常写成 javascript:history.go(-1)，不能当章节地址交给壳子。 */
export function isPseudoHref(href) {
  return PSEUDO_HREF.test(String(href || ''));
}

export function stripUrlOptions(href) {
  if (!href) return '';
  let text = String(href).trim();
  const raw = text.search(/,\s*\{/);
  if (raw > 0) return text.slice(0, raw).trim();
  const enc = text.search(/,\s*%7B/i);
  if (enc > 0) return text.slice(0, enc).trim();
  // 整段被编码的情况：https://x/1.html%2C%7B%22webView%22%3Atrue%7D
  const full = /%2C%7B.*$/i.exec(text);
  if (full) return text.slice(0, full.index).trim();
  return text;
}

/**
 * 从听书源的章节页里挑出真正的音频地址。听书源给地址的方式比书源野得多：
 *
 *  1. 章节地址本身就是音频（电台合集这类源 ruleContent 直接空着，章节 url 就是 mp3）
 *  2. ruleContent 是一段 JS，返回的整串就是一个直链（B 站 DASH 音轨没有后缀）
 *  3. 页面里放 `<audio src>` / `<source src>`，或者正文里夹着 m3u8 / m4s
 *
 * 任一条命中就返回；都没有返回空串，交给上层按普通正文处理。
 */
export function pickAudioUrl({ text = '', html = '', pageUrl = '', hasRule = false } = {}) {
  const MEDIA_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|wma|ape|m3u8|m4s|mp4)(?:[?#]|$)/i;

  // ① 章节地址即音频：没有正文规则时尤其常见，这时候连页面都不用解析
  if (!hasRule && pageUrl && MEDIA_EXT.test(pageUrl)) return pageUrl;

  const flat = String(text || '').trim();

  // ② 整串只有一个地址：规则已经算好了，别再拿正则去猜
  if (flat && !/\s/.test(flat)) {
    const head = flat.startsWith('//') ? `https:${flat}` : flat;
    if (/^https?:\/\/[^\s]+$/i.test(head)) return head;
  }

  // ③ 正文 / HTML 里的媒体直链（挑第一段像样的）
  const scan = `${flat} ${html}`;
  const direct = /(https?:\/\/[^\s"'<>]+?\.(?:mp3|m4a|aac|ogg|oga|opus|flac|wav|wma|ape|m3u8|m4s)(?:\?[^\s"'<>]*)?)/i.exec(scan);
  if (direct) return direct[1];

  // ④ HTML 播放器标签
  const tag = /<(?:audio|source)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(String(html || ''));
  if (tag) return tag[1];

  return '';
}

function resolveUrl(base, href) {
  return baseResolveUrl(base, stripUrlOptions(href));
}

/**
 * Legado 的「URL 模板」：`https://api.x.com/pagelist?bvid={$.data.bvid}`。
 * 花括号里是规则（多数是 JSONPath），要在**当前这一页**求值后替换进去。
 * 单花括号是 URL 模板，双花括号 `{{page}}` 是搜索占位符，不能一起吃掉。
 * 求值失败就删掉该段——留着一个字面 `{$.x}` 拼出来的地址必然是 404。
 */
/**
 * 只有「URL 模板」才该走 fillUrlTemplate。
 * `@js:` / `<js>` 里的 `{}` 是代码，不是占位符；当成模板会把整段 JS 截断。
 */
export function shouldFillUrlTemplate(text) {
  const raw = String(text || '').trim();
  if (!raw.includes('{')) return false;
  return !/^(?:@js\s*[:：]|<js>)/i.test(raw);
}

async function fillUrlTemplate(engine, text, content, baseUrl) {
  let s = String(text || '');
  if (!s.includes('{')) return s;
  const hits = [];
  const re = /(?<!\{)\{([^{}]*[$.@][^{}]*)\}(?!\})/g;
  let m;
  while ((m = re.exec(s))) hits.push([m[0], m[1]]);
  for (const [whole, rule] of hits) {
    let v = '';
    try {
      v = await engine.getString(rule.trim(), content, baseUrl);
    } catch {
      v = '';
    }
    s = s.split(whole).join(String(v ?? '').trim());
  }
  return s;
}
import { AppError, ErrorCode } from '../../core/errors.js';
import { VarsStore } from '../../core/vars.js';
import { CredentialStore } from '../../core/credentials.js';
import { hasLoginCookie, headerWithCookie, headerWithCustom, passwordLogin, stableDeviceId, tokenLogin } from './login.js';

const FIELD_RULES = ['name', 'author', 'kind', 'wordCount', 'lastChapter', 'intro', 'coverUrl', 'bookUrl'];

/**
 * 把 URL 路径末尾的数字段换成页码：`/shuku/a-1-8-a-a-a-a-click-1/` → `...-2/`。
 * 认不出来就返回空串，让调用方保留原地址（宁可重复第一页，也别拼出坏地址）。
 */
/**
 * 把分类页地址改到第 N 页。模板里没写 `{{page}}` 的源全靠这个函数，
 * 所以顺序要按「可信度」来，改错了会把用户丢进另一个分类：
 *   1. query 里的页码参数（`?page=1` / `?pageno=1` / `?pg=1`）——最明确
 *   2. 路径里的 `_1` / `-1` 前缀数字（`index_1.html`、`click-1/`）——很常见
 *   3. 其余一律不动，交给调用方用 `?page=N` 试探（纯数字路径段可能是分类 id，
 *      直接替换会把「玄幻第 2 页」变成「都市第 1 页」）
 */
export function withPageSegment(rawUrl, pageNo) {
  try {
    const u = new URL(rawUrl);
    for (const key of ['page', 'pageno', 'pageNo', 'pageNum', 'pg', 'p']) {
      if (u.searchParams.has(key)) {
        u.searchParams.set(key, String(pageNo));
        return u.toString();
      }
    }
    const m = u.pathname.match(/^(.*?)([_-])(\d+)(\/?)(\.s?html?)?$/);
    if (m) {
      u.pathname = `${m[1]}${m[2]}${pageNo}${m[4]}${m[5] || ''}`;
      return u.toString();
    }
    return '';
  } catch {
    return '';
  }
}

/** 完全看不出页码写在哪时，按最通行的 `?page=N` 猜一次。 */
export function guessPageUrl(rawUrl, pageNo) {
  try {
    const u = new URL(rawUrl);
    u.searchParams.set('page', String(pageNo));
    return u.toString();
  } catch {
    return '';
  }
}

import { applyPaging, diffNthNum, PAGING_IDS, describePaging } from './paging.js';

export class LegadoAdapter extends BaseAdapter {
  async init() {
    const raw = this.source.raw;
    if (!raw || typeof raw !== 'object') {
      throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `书源 ${this.id} 缺少 JSON 内容`, 400);
    }
    this.src = normalizeBookSource(raw);
    this.source.mediaType = this.source.mediaType || this.src.mediaType;
    this.source.headers = { ...this.src.header, ...(this.source.headers || {}) };
    this.sourceId = this.source.id || this.src.bookSourceUrl;
    await this.#ensureLogin();
    this.client = this.createClient({ headers: this.src.header, timeout: this.src.timeout });
    this.varsStore = VarsStore.for(this.config?.configDir);
    const saved = this.varsStore.get(this.sourceId);
    this.engine = new RuleEngine({
      source: this.src,
      client: this.client,
      logger: this.logger,
      scriptTimeout: Number(this.config?.scriptTimeout) || 20_000,
      vars: new Map(Object.entries(saved)),
      varsSink: (vars) => this.varsStore.set(this.sourceId, vars)
    });
    await this.#applyHeaderScript();
    this.ready = true;
  }

  /**
   * 需要登录的源：如果源头里还没有 qttoken，就用凭证库里的 token / 邮箱密码换一次。
   * 登录失败不影响源加载，正文阶段会按登录墙报错，管理台仍能正常展示这条源。
   */
  async #ensureLogin(force = false) {
    if (!force && hasLoginCookie(this.src.header)) return false;
    const dir = this.config?.configDir;
    if (!dir) return false;
    const store = CredentialStore.for(dir);
    const cred = store.get(this.sourceId);
    if (!cred) return false;
    // 手动 Cookie / Authorization：不猜源站协议，直接按用户给的请求头走。
    if (cred.headers && Object.keys(cred.headers).length) {
      this.src.header = JSON.parse(headerWithCustom(this.src.header, cred.headers));
      if (this.client && this.src.header.Cookie) this.client.headers.Cookie = this.src.header.Cookie;
      return true;
    }
    if (!this.src.loginUrl || (!cred.token && !(cred.email && cred.password))) return false;
    const deviceId = cred.deviceId || stableDeviceId(this.sourceId);
    try {
      let result = null;
      if (cred.token) {
        try {
          result = await tokenLogin(this.src, { key: cred.token, deviceId });
        } catch {
          result = null;
        }
      }
      if (!result && cred.email && cred.password) {
        result = await passwordLogin(this.src, { email: cred.email, password: cred.password, deviceId });
      }
      if (!result?.key) return false;
      this.src.header = JSON.parse(headerWithCookie(this.src.header, result.key, deviceId));
      if (this.client) this.client.headers.Cookie = this.src.header.Cookie;
      store.set(this.sourceId, {
        token: result.key,
        deviceId,
        lastLoginAt: Date.now(),
        lastError: ''
      });
      this.logger?.info?.('源自动登录成功', { source: this.id, host: result.host });
      return true;
    } catch (err) {
      store.set(this.sourceId, { lastError: err.message });
      this.logger?.warn?.('源自动登录失败', { source: this.id, err: err.message });
      return false;
    }
  }

  /**
   * Legado 的 `header` 允许写成 `@js:` 动态头（带 token / 站点变量）。
   * 之前只会 JSON.parse，结果整段当空对象，登录态和 Referer 全丢，正文被站方判机器。
   * 头脚本里通常会 `source.getVariable()`，而 engine 刚建好、vars 已加载，正好能求值。
   */
  async #applyHeaderScript() {
    const raw = this.source.raw?.header;
    if (typeof raw !== 'string' || !/^(?:@js\s*[:：]|<js>)/i.test(raw.trim())) return;
    try {
      const out = await this.engine.getString(raw, '', this.src.bookSourceUrl || '');
      let parsed = out;
      if (typeof out === 'string') {
        try { parsed = JSON.parse(out); } catch { return; }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const headers = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v === undefined || v === null || v === '') continue;
        headers[k] = String(v);
      }
      Object.assign(this.client.headers, headers);
      this.src.header = { ...(this.src.header || {}), ...headers };
      this.source.headers = { ...(this.source.headers || {}), ...headers };
    } catch (err) {
      this.logger?.debug?.('动态 header 求值失败', { source: this.id, err: err.message });
    }
  }

  capabilities() {
    return {
      home: Boolean(this.src?.exploreUrl),
      category: Boolean(this.src?.exploreUrl),
      search: Boolean(this.src?.searchUrl),
      detail: true,
      toc: true,
      content: true,
      play: false
    };
  }

  #newEngine(book = {}) {
    return new RuleEngine({
      source: this.src,
      client: this.client,
      logger: this.logger,
      scriptTimeout: Number(this.config?.scriptTimeout) || 20_000,
      book,
      vars: this.engine.vars,
      varsSink: (vars) => this.varsStore.set(this.sourceId, vars)
    }).setContext({ book, baseUrl: this.src.bookSourceUrl });
  }

  async home() {
    const explored = parseExploreUrl(this.src.exploreUrl).map((c) => ({ id: c.id, name: c.name }));
    // 没有 exploreUrl 的源：合成「分类词 → 搜索」分类，避免壳子首屏空白
    const classes = explored.length ? explored : syntheticClasses(this.source.mediaType);
    // 首屏推荐：exploreUrl 只描述分类、给不出条目，所以有 explore 的源也要预热一次，
    // 否则壳子首页解析出 videos=0（快文学、VIP中文小说网都属于这种）。60s 缓存，最多等 3.5s。
    const items = await this.#recommended(classes);
    return { classes, items, filters: [] };
  }

  /**
   * 首屏推荐：拿第一个分类抓一页。分类页就是站点自己的列表页，比「分类词去搜」稳得多
   * （快文学的搜索对「魔法奇幻」这种分类词一条都搜不到，但分类页 25 条好好的）。
   * 6.5s 硬超时 + 60s 缓存（慢站在 5–6s 才回，卡太紧会让它们首屏永久 0 条）；分类页也失败时再退回搜索。
   */
  async #recommended(classes = []) {
    const now = Date.now();
    // 有货缓存 60s；空结果只缓存 15s，让站点缓过劲后下一次进源就能出图
    const ttl = this._recCache?.items?.length ? 60_000 : 15_000;
    if (this._recCache && now - this._recCache.at < ttl) return this._recCache.items;
    if (!classes.length) return [];

    const classId = classes[0].id ?? classes[0].name;
    const withTimeout = async (task, ms) => {
      let timer = null;
      try {
        return await Promise.race([
          task(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('预热超时')), ms);
            timer.unref?.();
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    let items = [];
    try {
      const res = await withTimeout(() => this.category({ classId, page: 1 }), 6500);
      items = (res.items || []).slice(0, 12);
    } catch (err) {
      this.logger?.debug?.('首页推荐·分类页预热失败', { source: this.id, err: err.message });
    }
    if (!items.length) {
      const keyword = pickRecKeyword(classes);
      if (keyword && this.src.searchUrl) {
        try {
          const res = await withTimeout(() => this.search({ keyword, page: 1 }), 2500);
          items = (res.items || []).slice(0, 12);
        } catch (err) {
          this.logger?.debug?.('首页推荐·搜索预热失败', { source: this.id, err: err.message });
        }
      }
    }
    this._recCache = { at: now, items, classId: classes[0]?.id ?? classes[0]?.name };
    return items;
  }

  async category({ classId, page = 1, extend } = {}) {
    // 合成分类：拿分类词直接走搜索
    if (isSyntheticClassId(classId)) {
      const keyword = syntheticKeywordOf(classId);
      if (!keyword) throw new AppError(ErrorCode.BAD_REQUEST, `分类缺少关键词：${classId}`, 400);
      const result = await this.search({ keyword, page });
      // 首屏预热刚抓过同一个分类词：搜索这次被上游限流打回空时，别让用户看到空白页
      if (!result?.items?.length && page === 1 && this._recCache?.classId === classId && this._recCache.items?.length) {
        return makeList({ items: this._recCache.items, page: 1, pageCount: 2 });
      }
      return result;
    }
    const list = parseExploreUrl(this.src.exploreUrl);
    const picked = list.find((c) => c.id === classId || c.name === classId) || list.find((c) => c.url === classId);
    const urlTpl = picked?.url || (/^https?:\/\//.test(classId || '') ? classId : '');
    if (!urlTpl) {
      // 分类名不在 exploreUrl 里（壳子缓存了旧分类、或用户手拼），别直接 404：
      // 有搜索就把它当关键词搜，和合成分类同一条路，壳子不会记一次错误。
      if (this.src.searchUrl) return await this.search({ keyword: String(classId), page });
      throw new AppError(ErrorCode.NOT_FOUND, `未找到分类：${classId}`, 404);
    }

    const pageNo = Math.max(1, Number(page) || 1);
    this.engine.setContext({ page: pageNo, key: '' });
    let url = await this.engine.evalTemplate(urlTpl, { page: pageNo });
    let guessed = false;
    // 探测出来过的策略优先：这个源第二页到底该怎么写，试通过一次就不再猜
    const paging = this.source.paging;
    const known = paging?.id;
    if (pageNo > 1 && known === 'literal-next' && pageNo === 2 && paging.next) {
      // 只知道第 2 页的真实地址（页面「下一页」带一次性参数的那种），第 3 页没法拼
      url = paging.next;
    } else if (pageNo > 1 && known) {
      const hit = applyPaging(url, pageNo, known, paging);
      if (hit) url = hit;
    } else if (pageNo > 1 && !/\{\{\s*page\s*\}\}/.test(urlTpl)) {
      const swapped = withPageSegment(url, pageNo);
      if (swapped) {
        url = swapped;
      } else {
        // 模板和地址里都看不出页码写在哪：按 `?page=N` 猜一次，
        // 解析出空列表就回退到原地址（宁可重复第一页，也别给个白页）
        const probe = guessPageUrl(url, pageNo);
        if (probe) {
          url = probe;
          guessed = true;
        }
      }
    }
    url = resolveUrl(this.src.bookSourceUrl, url);
    const rules = Object.keys(this.src.ruleExplore || {}).length ? this.src.ruleExplore : this.src.ruleSearch;
    const exploreOpts = rules === this.src.ruleExplore ? { fromExplore: true } : {};
    let res = await this.client.get(url);
    let items = await this.#parseList(res.text, rules, res.url, exploreOpts);
    if (!items.length && guessed) {
      const fallback = resolveUrl(this.src.bookSourceUrl, await this.engine.evalTemplate(urlTpl, { page: pageNo }));
      res = await this.client.get(fallback);
      items = await this.#parseList(res.text, rules, res.url, exploreOpts);
    }
    return makeList({
      items,
      page: pageNo,
      pageCount: items.length ? pageNo + 1 : pageNo,
      url: res.url
    });
  }

  /**
   * 探测这个源的翻页该怎么写：拿第 1 页做基准，逐个策略试第 2 页，
   * 第一个「有内容且不是第 1 页那批」的策略就是答案。
   * 试本来就是猜，所以每个候选都吞异常——某个策略 404 不代表源坏了。
   * @returns {Promise<{strategy: string|null, tried: number, label: string}>}
   */
  async probePaging(classId) {
    const list = parseExploreUrl(this.src.exploreUrl);
    const picked = list.find((c) => c.id === classId || c.name === classId) || list[0];
    const urlTpl = picked?.url;
    if (!urlTpl) return { strategy: null, tried: 0, label: '无分类模板' };

    this.engine.setContext({ page: 1, key: '' });
    const baseUrl = resolveUrl(this.src.bookSourceUrl, await this.engine.evalTemplate(urlTpl, { page: 1 }));
    const rules = Object.keys(this.src.ruleExplore || {}).length ? this.src.ruleExplore : this.src.ruleSearch;

    let baseItems;
    let baseHtml = '';
    try {
      const res = await this.client.get(baseUrl);
      baseHtml = res.text || '';
      baseItems = await this.#parseList(baseHtml, rules, res.url);
    } catch {
      return { strategy: null, tried: 0, label: '第一页取不到' };
    }
    if (!baseItems.length) return { strategy: null, tried: 0, label: '第一页为空' };
    const baseIds = new Set(baseItems.map((x) => String(x.id)));
    if (/\{\{\s*page\s*\}\}/.test(urlTpl)) {
      // 规则里已经写了页码，翻不动就不是策略问题
      return { strategy: null, tried: 0, label: '规则已含 {{page}}' };
    }

    // ① 先看站点自己在页面上怎么写「下一页」——比猜准得多，
    //    拿到真实地址后再推导「第几个数字是页码」，以后任意页都能拼出来
    for (const nextUrl of findNextPageLinks(baseHtml, baseUrl).slice(0, 2)) {
      if (nextUrl === baseUrl) continue;
      try {
        const res = await this.client.get(nextUrl);
        const items = await this.#parseList(res.text, rules, res.url);
        if (!items.length) continue;
        const fresh = items.filter((x) => !baseIds.has(String(x.id))).length;
        if (fresh <= 0) continue;
        const nth = diffNthNum(baseUrl, nextUrl);
        if (nth) return { strategy: 'nth-num', nth, tried: 1, label: `按页面推导（第 ${nth} 个数字）`, nextUrl };
        return { strategy: 'literal-next', nextUrl, tried: 1, label: '按页面「下一页」链接' };
      } catch {
        /* 链接本身可能带一次性 token，试下一个 */
      }
    }

    let tried = 0;
    for (const id of PAGING_IDS) {
      const candidate = applyPaging(baseUrl, 2, id);
      if (!candidate || candidate === baseUrl) continue;
      tried++;
      try {
        const res = await this.client.get(candidate);
        const items = await this.#parseList(res.text, rules, res.url);
        if (!items.length) continue;
        const fresh = items.filter((x) => !baseIds.has(String(x.id))).length;
        if (fresh > 0) return { strategy: id, tried, label: describePaging({ id }) };
      } catch {
        /* 这个策略不通，换下一个 */
      }
    }
    return { strategy: null, tried, label: '全部策略都不通（站点侧）' };
  }

  async search({ keyword = '', page = 1, quick } = {}) {
    if (!this.src.searchUrl) throw this.unsupported('search');
    const pageNo = Math.max(1, Number(page) || 1);
    this.engine.setContext({ page: pageNo, key: keyword });
    // searchUrl 可以是普通 URL，也可以带 Legado 的请求选项：
    //   https://a.com/search,{"method":"POST","body":"s={{key}}","charset":"utf-8"}
    // 先拆选项再求值 URL，否则选项会被当成路径、POST 搜索会被错误地发成 GET。
    let request = parseSearchRequest(this.src.searchUrl);
    if (/^\s*(<js>|@js:)/i.test(String(this.src.searchUrl))) {
      const evaluated = await this.engine.getString(String(this.src.searchUrl), '');
      request = parseSearchRequest(evaluated);
    }
    request.url = await this.engine.evalTemplate(request.url, {
      key: encodeSearchKeyword(keyword, request.charset),
      keyword,
      page: pageNo
    });
    request = fillSearchRequest(request, { keyword, page: pageNo });
    const url = resolveUrl(this.src.bookSourceUrl, request.url);
    const headers = {
      ...(this.src.header || {}),
      ...(request.headers || {})
    };
    // Legado 的 POST 搜索绝大多数是表单；源没写 Content-Type 时补一个默认值。
    if (request.method === 'POST' && request.body && !Object.keys(headers).some((k) => /^content-type$/i.test(k))) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    // 很多站会把旧域名 301 到新域名。HttpClient 按浏览器语义会把
    // 301/302 的 POST 改成 GET，搜索表单于是变成空页（实测猫扑：
    // m.bookmaopu.com 301 到 m.aofengzw.com，POST body 被丢掉，搜索 0 条）。
    // 搜索请求单独按 manual 跟一次：只对 POST 的 301/302/307/308 用原 body 重发。
    const send = async (target) => {
      if (request.method !== 'POST') return this.client.get(target, { headers });
      let res = await this.client.post(target, request.body, { headers, redirect: 'manual' });
      if ([301, 302, 307, 308].includes(res.status) && res.headers?.location) {
        const next = baseResolveUrl(target, res.headers.location);
        if (next && next !== target) {
          res = await this.client.post(next, request.body, { headers });
        }
      }
      return res;
    };
    // 必须是 let：下面空页重试成功时要把 res 换成第二次的响应。
    // 写成 const 会在「重试恰好救回来了」这一刻抛 Assignment to constant variable，
    // 反而是能修好的那批全变成报错进熔断（v0.11.9 埋的雷，v0.11.10 才发现）
    let res = await send(url);
    let items = await this.#parseList(res.text, this.src.ruleSearch, res.url);
    // 反爬会回一张 1KB 左右的空页：同一个站连着搜第二个词就变成 0 条，
    // 换个词再搜还是 0（实测红叶书斋：先搜「斗罗」5 条，紧接着搜「剑来」0 条）。
    // 一次空页不算数——等 800ms、清掉该站 cookie 重发一次，仍空才认
    if (!items.length && String(res.text || '').length < 2500) {
      await new Promise((r) => setTimeout(r, 800));
      this.client?.jar?.clear?.(url);
      const retryUrl = url + (url.includes('?') ? '&' : '?') + '_=' + Date.now();
      const retry = await send(retryUrl).catch(() => null);
      if (retry?.text) {
        const items2 = await this.#parseList(retry.text, this.src.ruleSearch, retry.url);
        if (items2.length) {
          res = retry;
          items = items2;
        }
      }
    }
    const check = this.src.ruleSearch?.checkKeyWord;
    if (check && keyword) {
      const tested = await this.#parseList(res.text, this.src.ruleSearch, res.url, { keyword, checkOnly: check });
      if (tested.length) items = tested;
    }
    return makeList({
      items,
      page: pageNo,
      pageCount: items.length ? pageNo + 1 : pageNo,
      rawLen: String(res.text || '').length
    });
  }

  /** 从列表页解析书籍条目。 */
  async #parseList(html, rules = {}, baseUrl, opts = {}) {
    const listRule = rules.bookList;
    if (!listRule) return [];
    const engine = this.#newEngine();
    const refs = await engine.getElements(listRule, html, baseUrl);
    const items = [];
    for (const ref of refs) {
      const itemEngine = this.#newEngine();
      const itemBase = baseUrl;
      const bookUrlRule = rules.bookUrl;
      let bookUrl = bookUrlRule ? await itemEngine.getString(bookUrlRule, ref, itemBase) : '';
      if (!bookUrl) {
        const anchor = await itemEngine.getString('@css:a@href', ref, itemBase);
        bookUrl = anchor;
      }
      // 两个都没给 → 整页就是「一本书」（听书源的 JSON 电台表、RSS 整页合集常见）。
      // 缺省落到 title 会把书名当地址去请求，详情与目录必然双双为空。
      bookUrl = resolveUrl(itemBase, bookUrl);
      // 「整页就是一本书」：听书电台表这类源整个列表只有一条，且不给 bookUrl——
      // 语义就是把当前页当这本书的目录。回退到页面地址，否则拿书名当地址去请求，
      // 详情和目录必然双空。普通书源列表不走这条，避免把搜索页当成书详情。
      if (!bookUrl && opts.fromExplore && (this.source.mediaType === MediaType.AUDIO || this.source.mediaType === MediaType.RSS)) {
        bookUrl = itemBase;
      }
      const title = await itemEngine.getString(rules.name, ref, itemBase);
      if (!title && !bookUrl) continue;
      if (opts.keyword && opts.checkOnly) {
        const checkRule = opts.checkOnly;
        const value = await itemEngine.getString(checkRule, ref, itemBase);
        if (value && !value.includes(opts.keyword)) continue;
      }
      const media = makeMedia({
        id: bookUrl || title,
        sourceId: this.id,
        title,
        author: await itemEngine.getString(rules.author, ref, itemBase),
        kind: await itemEngine.getString(rules.kind, ref, itemBase),
        wordCount: await itemEngine.getString(rules.wordCount, ref, itemBase),
        lastChapter: await itemEngine.getString(rules.lastChapter, ref, itemBase),
        intro: stripTags(await itemEngine.getString(rules.intro, ref, itemBase)),
        cover: resolveUrl(itemBase, await itemEngine.getString(rules.coverUrl, ref, itemBase)),
        updatedAt: await itemEngine.getString(rules.updateTime, ref, itemBase),
        remarks: await itemEngine.getString(rules.remarks || rules.lastChapter, ref, itemBase),
        extra: { bookUrl: bookUrl || itemBase }
      });
      items.push(media);
    }
    return items;
  }

  async detail({ id } = {}) {
    const bookUrl = resolveUrl(this.src.bookSourceUrl, id);
    if (!bookUrl) throw new AppError(ErrorCode.BAD_REQUEST, '缺少书籍 id/bookUrl', 400);
    const state = parseDataState(bookUrl);
    let html = state ? state.payload : (await this.client.get(bookUrl)).text;
    const info = this.src.ruleBookInfo || {};
    // 没有 init 的状态源，字段规则直接吃 JSON；继续喂 base64 会全部取空。
    if (state && !info.init) html = state.text;
    if (info.init) {
      const initVal = await this.#newEngine({ bookUrl })
        .setContext({ bookUrl, baseUrl: bookUrl })
        .getString(info.init, html, bookUrl);
      if (initVal && /[<>{}]/.test(initVal)) html = initVal;
      else if (initVal) html = initVal;
    }
    const engine = this.#newEngine({ bookUrl, name: '' }).setContext({ bookUrl, baseUrl: bookUrl });
    const get = async (rule, fallback = '') => {
      const v = rule ? await engine.getString(rule, html, bookUrl) : '';
      if (v) return v;
      return fallback ? await engine.getString(fallback, html, bookUrl) : '';
    };
    const searchRules = this.src.ruleSearch || {};
    // 目录地址两种写法：纯规则（`$.data.url`）与 URL 模板（`...pagelist?bvid={$.data.bvid}`）。
    // 模板整串丢给规则引擎只会被当成字面量，请求出去就是 404 → 目录一条都出不来。
    const tocTemplate = String(info.tocUrl || '');
    // `@js:` 的代码里几乎一定有 `{}`（对象字面量、正则、JSON），不能当 URL 模板去填。
    // 之前这里只看有没有 `{`，整段 JS 被截成 `…/books/id/@js:var id…`，目录永远 0 章。
    const tocRaw =
      shouldFillUrlTemplate(tocTemplate)
        ? await fillUrlTemplate(engine, tocTemplate, html, bookUrl)
        : await get(info.tocUrl);
    const detail = makeDetail({
      id: bookUrl,
      sourceId: this.id,
      title: cleanTitle(await get(info.name, searchRules.name)),
      author: await get(info.author, searchRules.author),
      kind: await get(info.kind, searchRules.kind),
      intro: stripTags(await get(info.intro, searchRules.intro)),
      cover: resolveUrl(bookUrl, await get(info.coverUrl, searchRules.coverUrl)),
      lastChapter: await get(info.lastChapter, searchRules.lastChapter),
      wordCount: await get(info.wordCount, searchRules.wordCount),
      updatedAt: await get(info.updateTime, searchRules.updateTime),
      tocUrl: resolveUrl(bookUrl, tocRaw || bookUrl),
      chapters: []
    });
    const tocUrl = detail.tocUrl || bookUrl;
    try {
      const chapters = await this.toc({ id: tocUrl, book: detail });
      detail.chapters = chapters;
    } catch (err) {
      this.logger?.warn('目录解析失败', { source: this.id, err: err.message });
    }
    // 一条章都没有时，体检最想知道的是「站上本来就没有」还是「我们没解析出来」——
    // 前者修不动、不该反复报警，后者才值得进修复队列。用详情页里章节型链接的密度来判。
    if (!detail.chapters.length) detail.tocDiag = this.#tocDiag(html || '');
    return detail;
  }


  /** 数一下页面里的章节型链接：文案像「第N章/节/话」或地址像 /book/1/2.html。 */
  #tocDiag(html) {
    const text = String(html || '');
    const anchors = text.match(/<a\b[^>]*>[\s\S]{0,120}?<\/a>/gi) || [];
    let chapterish = 0;
    for (const a of anchors) {
      const label = a.replace(/<[^>]+>/g, '');
      if (/第\s*[0-9一二三四五六七八九十百千]+\s*[章节话回集卷]/.test(label)) chapterish++;
    }
    const hrefs = new Set((text.match(/href="[^"]*\/\d+\/\d+\.html/gi) || []).map((h) => h.toLowerCase()));
    const links = Math.max(chapterish, hrefs.size);
    return { kind: links >= 3 ? 'rule' : 'site', links, size: text.length };
  }
  /**
   * 详情页里没目录、站内另有一个目录页的源（老门户站常见：/info/123.html 只有简介，
   * 目录在 /book/123/），Legado 靠规则里写死 tocUrl，规则一过时就 0 章。
   * 这里在解析出 0 章时退一步：翻详情页找「目录/章节列表」这类锚文本，跳过去再试一轮。
   */
  async #guessTocUrl(pageUrl, html) {
    if (!html) return '';
    const $ = cheerio.load(String(html), { decodeEntities: false }, false);
    // 只认真正的「目录」字样。「开始阅读 / 点击阅读」指向的是某一章，
    // 拿它当目录入口解析出来必然是 0 条——那是假兜底，宁可判空也不跳。
    const KEYS = ['章节目录', '目录', '全部章节', '章节列表', '查看目录', '最新章节'];
    let best = '';
    $('a').each((_, el) => {
      if (best) return;
      const text = String($(el).text() || '').replace(/\s+/g, '');
      const href = String($(el).attr('href') || '').trim();
      if (!href || /^(javascript:|#)/i.test(href)) return;
      if (!KEYS.some((k) => text.includes(k))) return;
      const abs = resolveUrl(pageUrl, href);
      if (abs && abs !== pageUrl) best = abs;
    });
    return best;
  }

  async toc({ id, book, _retried } = {}) {
    const startUrl = resolveUrl(this.src.bookSourceUrl, id);
    if (!startUrl) throw new AppError(ErrorCode.BAD_REQUEST, '缺少目录地址', 400);
    const rules = this.src.ruleToc || {};
    const chapters = [];
    const seenPages = new Set();
    let firstHtml = '';
    let url = startUrl;
    for (let depth = 0; depth < 12 && url; depth++) {
      if (seenPages.has(url)) break;
      seenPages.add(url);
      const pageState = parseDataState(url);
      const res = pageState ? { text: pageState.payload, url } : await this.client.get(url);
      const engine = this.#newEngine(book || { bookUrl: id }).setContext({ baseUrl: url });
      const refs = await engine.getElements(rules.chapterList, res.text, url);
      for (const ref of refs) {
        // JSON 目录（接口返回 {title,url} 数组）没有 chapterName / chapterUrl 规则，
        // 以前直接 refText 会把整块 JSON 当章节名：书架上全是 {"title":"第1章 …"}。
        const jsonTitle = jsonField(ref, ['title', 'name', 'chapterName', 'text', 'chapter']);
        const jsonHref = jsonField(ref, ['url', 'href', 'chapterUrl', 'link', 'path']);
        const title = (await engine.getString(rules.chapterName, ref, url)) || jsonTitle || refText(ref);
        let href = await engine.getString(rules.chapterUrl, ref, url);
        if (isPseudoHref(href)) href = '';
        if (!href) href = jsonHref;
        if (isPseudoHref(href)) href = '';
        if (!href) href = refAttr(ref, 'href', url);
        if (isPseudoHref(href)) href = '';
        // 有些站把真实地址藏在 data-href / data-url，href 只放一个 JS 导航。
        if (!href) href = refAttr(ref, 'data-href', url) || refAttr(ref, 'data-url', url);
        if (isPseudoHref(href)) href = '';
        // 章节地址也可能是模板：`...api?bvid={$.bvid}&cid={$.cid}`
        if (href && shouldFillUrlTemplate(href)) href = await fillUrlTemplate(engine, href, ref, url);
        const isVolume = rules.isVolume ? Boolean(await engine.getString(rules.isVolume, ref, url)) : false;
        // 目录里常混进「书名 / 最新章节」这类没有地址的条目（卷名除外）。
        // 留着它，壳子里点开落到书页，体检也会拿它去抓正文 → 「有 1000 章但正文 0 字」的假红。
        if (!href && !isVolume) continue;
        if (!title && !href) continue;
        chapters.push({
          id: resolveUrl(url, href) || title,
          title: stripTags(title),
          url: resolveUrl(url, href),
          index: chapters.length,
          isVip: rules.isVip ? Boolean(await engine.getString(rules.isVip, ref, url)) : false,
          isVolume,
          updatedAt: rules.updateTime ? await engine.getString(rules.updateTime, ref, url) : ''
        });
      }
      let next = '';
      if (rules.nextTocUrl) {
        next = await engine.getString(rules.nextTocUrl, res.text, url);
        next = String(next || '')
          .split(/\n+/)
          .map((s) => s.trim())
          .filter(Boolean)[0];
      }
      url = next ? resolveUrl(url, next) : '';
      if (!firstHtml) firstHtml = res.text;
    }
    // 一轮解析下来 0 章：先看是不是「目录在另一个页面」，是就换个入口重试一次（只重试一次，防打转）
    if (!chapters.length && !_retried) {
      const alt = await this.#guessTocUrl(startUrl, firstHtml);
      if (alt && alt !== startUrl) {
        try {
          const again = await this.toc({ id: alt, book, _retried: true });
          if (again.length) {
            this.logger?.info?.('目录改走站点目录页', { source: this.id, from: startUrl, to: alt });
            return again;
          }
        } catch { /* 兜底失败就当没发生，保持原来的 0 章结论 */ }
    }
    }
    return chapters;
  }

  async content(args = {}) {
    try {
      return await this.#contentOnce(args);
    } catch (err) {
      // token 过期时源站不会给 401，而是把登录提示当正文返回。
      // 有保存的凭证就强制重登一次，再把本章重取一遍；只重试一次，避免死循环。
      if (err?.code === ErrorCode.PARSE_ERROR && /登录/.test(err.message || '') && (await this.#ensureLogin(true))) {
        return await this.#contentOnce(args);
      }
      throw err;
    }
  }

  async #contentOnce({ id, chapterUrl, index, title } = {}) {
    // `第1集$https://…` 是 Legado/drpy 的章节口径；地址段才是要去的地方。
    let raw = String(chapterUrl || id || '');
    const sep = raw.indexOf('$');
    if (sep >= 0 && /^https?:\/\//i.test(raw.slice(sep + 1))) raw = raw.slice(sep + 1);
    const pageUrl = resolveUrl(this.src.bookSourceUrl, raw);
    if (!pageUrl) throw new AppError(ErrorCode.BAD_REQUEST, '缺少章节地址', 400);
    const rules = this.src.ruleContent || {};
    const media = this.source.mediaType;
    // 听书：章节地址本身就是音频流时直接交出去，别去 GET 它——
    // 电台/直播流是无限长的，GET 会把这次请求一路挂到超时，壳子侧表现就是「点了没反应」。
    if (media === MediaType.AUDIO) {
      const direct = pickAudioUrl({ pageUrl, hasRule: Boolean(rules.content) });
      if (direct) {
        return makeContent({
          type: 'audio',
          url: direct,
          headers: this.requestHeaders(this.src.bookSourceUrl),
          title: title || ''
        });
      }
    }
    const pageState = parseDataState(pageUrl);
    let res = pageState ? { text: pageState.payload, url: pageUrl } : await this.client.get(pageUrl);

    if (media === MediaType.COMIC) {
      return await this.#comicContent(res, pageUrl, rules, title);
    }

    let text = '';
    let html = '';
    let nextUrl = '';
    const seen = new Set();
    let curUrl = pageUrl;
    let curRes = res;
    for (let i = 0; i < 10; i++) {
      if (seen.has(curUrl)) break;
      seen.add(curUrl);
      const engine = this.#newEngine({ bookUrl: pageUrl, name: title || '' }).setContext({ baseUrl: curUrl });
      const refs = await engine.getElements(rules.content, curRes.text, curUrl);
      if (refs.length) {
        html += refs.map((r) => refHtml(r, curUrl)).join('\n');
        const chunk = await engine.getString(rules.content, curRes.text, curUrl, { join: '\n' });
        text += (text ? '\n' : '') + chunk;
      } else {
        const direct = await engine.getString(rules.content, curRes.text, curUrl, { join: '\n' });
        text += (text ? '\n' : '') + direct;
      }
      if (!rules.nextContentUrl) break;
      nextUrl = await engine.getString(rules.nextContentUrl, curRes.text, curUrl);
      if (!nextUrl) break;
      curUrl = resolveUrl(curUrl, nextUrl);
      const nextState = parseDataState(curUrl);
      if (!nextState) curRes = await this.client.get(curUrl);
      else curRes = { text: nextState.payload, url: curUrl };
    }

    if (rules.replaceRegex) {
      for (const line of String(rules.replaceRegex).split(/\n+/)) {
        const t = line.trim();
        if (!t) continue;
        const parts = t.split('##');
        try {
          text = text.replace(new RegExp(parts[0], 'g'), parts[1] ?? '');
        } catch {
          /* ignore */
        }
      }
    }
    if (rules.sourceRegex) {
      try {
        html = html.replace(new RegExp(rules.sourceRegex, 'g'), '');
      } catch {
        /* ignore */
      }
    }
    text = stripTags(text);
    if (isLoginWallText(text)) {
      throw new AppError(ErrorCode.PARSE_ERROR, '源站要求登录后才能阅读，请先在源站登录或更换线路', 502);
    }

    // 听书：章节本身就是音频（电台合集这类源 ruleContent 是空的，章节地址即媒体地址）
    if (media === MediaType.AUDIO) {
      const audio = pickAudioUrl({ text, html, pageUrl, hasRule: Boolean(rules.content) });
      if (audio) {
        return makeContent({
          type: 'audio',
          url: audio,
          headers: this.requestHeaders(this.src.bookSourceUrl),
          title: title || ''
        });
      }
    }

    return makeContent({
      type: 'text',
      text,
      html: sanitizeHtml(html, pageUrl),
      headers: this.requestHeaders(pageUrl),
      nextUrl: nextUrl ? resolveUrl(curUrl, nextUrl) : '',
      title: title || ''
    });
  }

  async #comicContent(res, pageUrl, rules, title) {
    const engine = this.#newEngine({ bookUrl: pageUrl });
    const refs = await engine.getElements(rules.content, res.text, pageUrl);
    const images = [];
    for (const ref of refs) {
      if (ref.type === 'dom') {
        const node = ref.node;
        if (node?.name === 'img') {
          const src =
            ref.$(node).attr('data-src') || ref.$(node).attr('data-original') || ref.$(node).attr('src') || '';
          if (src) images.push(resolveUrl(pageUrl, src));
        } else {
          images.push(...extractImages(refHtml(ref), pageUrl));
        }
      } else {
        const value = refText(ref);
        if (/^https?:\/\//.test(value)) images.push(value);
        else images.push(...extractImages(value, pageUrl));
      }
    }
    if (!images.length) images.push(...extractImages(res.text, pageUrl));
    return makeContent({
      type: 'image',
      images: [...new Set(images)],
      html: sanitizeHtml(images.map((u) => `<img src="${u}"/>`).join(''), pageUrl),
      headers: this.requestHeaders(pageUrl),
      title: title || ''
    });
  }

  requestHeaders(url) {
    return { ...this.src.header, Referer: url || this.src.bookSourceUrl };
  }
}

export default LegadoAdapter;

/** 从 HTML 里挑出「下一页」链接（文字 / rel=next / 常见箭头都认）。 */
export function findNextPageLinks(html = '', baseUrl = '') {
  const out = [];
  const re = /<a\b([^>]*)>([\s\S]{0,40}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    const text = m[2].replace(/<[^>]+>/g, '').trim();
    const looksNext = /下一页|下页|下一頁|next|›|»|→/.test(text) || /rel\s*=\s*["']next["']/i.test(attrs);
    if (!looksNext) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!href || /^(javascript:|#)/i.test(href)) continue;
    const abs = resolveUrl(baseUrl, href);
    if (abs && !out.includes(abs)) out.push(abs);
  }
  return out;
}

/** 从 JSON 型 ref（对象）里按候选键取值，取不到返回空串。 */
function jsonField(ref, keys) {
  if (!ref || ref.type !== 'json') return '';
  const v = ref.value;
  if (!v || typeof v !== 'object') return '';
  for (const k of keys) {
    const got = v[k];
    if (typeof got === 'string' && got.trim()) return got.trim();
    if (typeof got === 'number') return String(got);
  }
  return '';
}
