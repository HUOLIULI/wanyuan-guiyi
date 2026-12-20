/**
 * 「影视采集规则 JSON」（海阔视界 / 香雅情一脉）适配器。
 *
 * 这是第三类影视源：既不是 TVBox 的 vod_* 接口，也不是 drpy 的 JS 规则，
 * 而是一份带「数组 / 标题 / 链接 / 播放列表」的切片规则。源文件常见为
 * `采集规则json/*.json`，里面可能带 // 注释和尾逗号，注册表会先做宽松解析。
 */
import { BaseAdapter } from '../base.js';
import { makeMedia, makeList, makeHome, makeDetail, makePlay } from '../../core/model.js';
import { mergeHeaders } from '../../core/headers.js';
import { decodeBuffer } from '../../core/http.js';
import { resolvePlayPage } from '../../core/playpage.js';
import { sniffPlayable } from '../tvbox/sniff.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import {
  isJsonRule,
  ruleTitle,
  normalizeRule,
  selectNodes,
  selectOne,
  parseJsonRuleText,
  parseClasses,
  parseFilters,
  extractAll,
  extractFirstVariant,
  extractOne,
  extractField,
  cleanText,
  parseHeaders,
  buildCategoryUrl,
  buildSearchUrl,
  fillTemplate,
  resolveUrl
} from './rules.js';

export class JsonRuleAdapter extends BaseAdapter {
  async init() {
    let raw = this.source.raw;
    if (typeof raw === 'string') raw = parseJsonRuleText(raw);
    if (!isJsonRule(raw)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `采集规则 JSON 结构不完整：${this.id}`, 400);
    }
    raw = normalizeRule(raw);
    this.rule = raw;
    this.title = ruleTitle(raw) || this.name;
    this.base = String(raw['主页url'] || '').trim();
    if (!/^https?:\/\//i.test(this.base)) {
      const category = String(raw['分类url'] || '');
      const absolute = /^https?:\/\//i.test(category) ? category : '';
      if (absolute) this.base = new URL(absolute).origin;
    }
    this.encoding = String(raw['编码'] || '').trim();
    const headers = mergeHeaders(parseHeaders(raw['请求头']), this.source.headers);
    this.client = this.createClient({ headers, timeout: this.source.timeout });
    this.headers = headers;
    this.ready = true;
  }

  capabilities() {
    return {
      home: true,
      category: Boolean(this.rule['分类url']),
      search: Boolean(this.rule['搜索url']),
      detail: true,
      toc: false,
      content: false,
      play: true
    };
  }

  requestHeaders(url) {
    return { ...this.headers, ...(url ? { Referer: url } : {}) };
  }

  async #fetch(url, { headers = {}, method = 'GET', body } = {}) {
    const res = await this.client.request(url, {
      method,
      body,
      headers: mergeHeaders(this.headers, headers)
    });
    let text = res.text || '';
    if (this.encoding && !/^utf-?8$/i.test(this.encoding) && res.buffer) {
      text = decodeBuffer(res.buffer, `charset=${this.encoding}`);
    }
    return { text, url: res.url || url };
  }

  #slice(html, rule) {
    if (!rule) return html;
    const parts = extractOne(html, rule);
    return parts || html;
  }

  #joinLink(prefix, link, suffix) {
    const raw = String(link || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return `${prefix || ''}${raw}${suffix || ''}`;
  }

  #itemsJsoup(html, { mode = 'list' } = {}) {
    const search = mode === 'search';
    const home = mode === 'home';
    let pre = this.#slice(html, search ? this.rule['搜索二次截取'] : this.rule['二次截取']);
    let arrayRule = (search && this.rule['搜索数组']) || this.rule['数组'];
    if (home && this.rule['首页数组']) {
      const containers = selectNodes(pre, this.rule['首页容器'] || '');
      if (containers.length) pre = containers[0];
      arrayRule = this.rule['首页数组'];
    }
    if (!arrayRule) return [];
    const chunks = selectNodes(pre, arrayRule);
    const out = [];
    for (const chunk of chunks) {
      const titleRule = search
        ? this.rule['搜索标题']
        : home
          ? this.rule['首页标题'] || 'a&&title'
          : this.rule['标题'];
      const linkRule = search
        ? this.rule['搜索链接']
        : home
          ? this.rule['首页链接'] || 'a&&href'
          : this.rule['链接'];
      const title = selectOne(chunk, titleRule || '');
      const link = selectOne(chunk, linkRule || '');
      if (!title || !link) continue;
      const prefix = (search && this.rule['搜索前缀']) || this.rule['链接前缀'] || '';
      const suffix = (search && this.rule['搜索后缀']) || this.rule['链接后缀'] || '';
      const href = resolveUrl(this.base, this.#joinLink(prefix, link, suffix));
      if (!href) continue;
      const coverRule = search ? this.rule['搜索图片'] : home ? this.rule['首页图片'] : this.rule['图片'];
      const cover =
        selectOne(chunk, coverRule || '') ||
        (home ? selectOne(chunk, 'img&&data-original') || selectOne(chunk, 'img&&src') : '');
      const remarks = selectOne(chunk, (search && this.rule['搜索副标题']) || this.rule['副标题']);
      out.push(
        makeMedia({
          id: href,
          sourceId: this.id,
          title: cleanText(title),
          cover: resolveUrl(this.base, this.#joinLink(prefix, cover, '')),
          remarks: cleanText(remarks),
          lastChapter: cleanText(remarks),
          extra: { page: href }
        })
      );
    }
    return out;
  }

  #items(html, { mode = 'list' } = {}) {
    if (this.rule._jsoup) return this.#itemsJsoup(html, { mode });
    const search = mode === 'search';
    const pre = this.#slice(html, search ? this.rule['搜索二次截取'] : this.rule['二次截取']);
    const arrayRule = (search && this.rule['搜索数组']) || this.rule['数组'];
    if (!arrayRule) return [];
    const chunks = extractFirstVariant(pre, arrayRule);
    const out = [];
    for (const chunk of chunks) {
      const title = extractField(
        chunk,
        search ? this.rule['搜索标题'] : this.rule['标题'],
        this.rule['标题']
      );
      const link = extractField(
        chunk,
        search ? this.rule['搜索链接'] : this.rule['链接'],
        this.rule['链接']
      );
      if (!title || !link) continue;
      const href = resolveUrl(this.base, link);
      if (!href) continue;
      const cover = extractField(
        chunk,
        search ? this.rule['搜索图片'] : this.rule['图片'],
        this.rule['图片']
      );
      const remarks = extractField(
        chunk,
        search ? this.rule['搜索副标题'] : this.rule['副标题'],
        this.rule['副标题']
      );
      out.push(
        makeMedia({
          id: href,
          sourceId: this.id,
          title,
          cover: resolveUrl(this.base, cover),
          remarks,
          lastChapter: remarks,
          extra: { page: href }
        })
      );
    }
    return out;
  }

  async home() {
    if (!this.base) throw new AppError(ErrorCode.BAD_REQUEST, `采集规则缺少主页url：${this.id}`, 400);
    const classes = parseClasses(this.rule);
    if (String(this.rule['首页'] ?? '1') === '0') {
      return makeHome({ classes, items: [], filters: parseFilters(this.rule) });
    }
    const { text } = await this.#fetch(this.base);
    let items = this.#items(text, { mode: 'home' });
    // 有些规则的主页只是门户页（列表在内页），首页抓不到卡片时退回第一个分类。
    if (!items.length && this.rule['分类url'] && classes[0]?.id) {
      const url = buildCategoryUrl(this.rule, { id: classes[0].id, page: 1 });
      if (url) {
        const { text: firstPage } = await this.#fetch(resolveUrl(this.base, url));
        items = this.#items(firstPage);
      }
    }
    return makeHome({ classes, items, filters: parseFilters(this.rule) });
  }

  async category({ id = '', page = 1, filters = {} } = {}) {
    const url = buildCategoryUrl(this.rule, { id, page, filters });
    if (!url) throw this.unsupported('category');
    const { text } = await this.#fetch(resolveUrl(this.base, url));
    return makeList({ items: this.#items(text), page: Number(page) || 1, pageCount: Number(page) || 1 });
  }

  async search({ keyword = '', page = 1 } = {}) {
    if (!this.rule['搜索url']) throw this.unsupported('search');
    let url = resolveUrl(this.base, buildSearchUrl(this.rule, { keyword, page }));
    if (!url) throw this.unsupported('search');
    // 海阔规则用 `;post` 标 POST；这不是 URL 的一部分，拼进请求会 404。
    const postMark = /;post\s*$/i.test(url);
    if (postMark) url = url.replace(/;post\s*$/i, '');
    const mode = String(this.rule['搜索模式'] || '1');
    const headers = parseHeaders(this.rule['搜索请求头']);
    let body;
    if (postMark || mode === '2') {
      const template = String(this.rule['搜索请求体'] || '');
      body = template
        ? fillTemplate(template, { wd: keyword, word: keyword, key: keyword, pg: page, page })
        : new URLSearchParams({ wd: keyword, searchword: keyword, page: String(page), pg: String(page) }).toString();
    }
    const { text } = await this.#fetch(url, { method: postMark || mode === '2' ? 'POST' : 'GET', body, headers });
    return makeList({
      items: this.#items(text, { mode: 'search' }),
      page: Number(page) || 1,
      pageCount: Number(page) || 1
    });
  }

  #episodesJsoup(block, pageUrl, { skipArray = false } = {}) {
    const chunks = skipArray ? [block] : selectNodes(block, this.rule['播放数组'] || '');
    const episodes = [];
    for (const one of chunks.length ? chunks : [block]) {
      const list = selectNodes(one, this.rule['播放列表'] || '');
      for (const chunk of list.length ? list : [one]) {
        const name = selectOne(chunk, this.rule['播放标题'] || 'a&&Text');
        const link = selectOne(chunk, this.rule['播放链接'] || 'a&&href');
        if (!link) continue;
        const url = resolveUrl(pageUrl, this.#joinLink(this.rule['播放前缀'] || '', link, this.rule['播放后缀'] || ''));
        if (!url) continue;
        episodes.push({ name: cleanText(name) || `第${episodes.length + 1}集`, url });
      }
    }
    if (String(this.rule['倒序'] || '') === '1') episodes.reverse();
    return episodes;
  }

  #episodes(block, pageUrl) {
    if (this.rule._jsoup) return this.#episodesJsoup(block, pageUrl);
    const listBlock = this.#slice(block, this.rule['播放二次截取']);
    const blocks = extractFirstVariant(listBlock, this.rule['播放数组'] || '');
    const episodes = [];
    for (const one of blocks.length ? blocks : [listBlock]) {
      // 有的规则 播放数组 是一整个线路，集数在 播放列表 里；也有的没有
      // 播放数组，直接把 播放列表 写在当前块里。两种都试，别只认一种。
      const chunks = extractFirstVariant(one, this.rule['播放列表'] || '');
      for (const chunk of chunks.length ? chunks : [one]) {
        const name = extractField(chunk, this.rule['播放标题'], '>&&<');
        const link = extractField(chunk, this.rule['播放链接'], this.rule['链接']);
        if (!link) continue;
        const url = resolveUrl(pageUrl, link);
        if (!url) continue;
        episodes.push({ name: name || `第${episodes.length + 1}集`, url });
      }
    }
    if (String(this.rule['倒序'] || '') === '1') episodes.reverse();
    return episodes;
  }

  #fallbackEpisodes(html, pageUrl) {
    const out = [];
    const seen = new Set();
    const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = re.exec(html))) {
      const attrs = m[1] || '';
      const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] || '';
      if (!href || /^javascript:/i.test(href)) continue;
      const title = /\btitle\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] || cleanText(m[2]);
      const text = `${href} ${title}`;
      if (!/(?:play|vod-play|num-|\.m3u8|\.mp4|集)/i.test(text)) continue;
      const url = resolveUrl(pageUrl, href);
      if (!url || seen.has(url)) continue;
      seen.add(url);
      out.push({ name: cleanText(title) || `第${out.length + 1}集`, url });
    }
    return out;
  }

  async detail({ url = '' } = {}) {
    if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少详情地址', 400);
    const { text, url: pageUrl } = await this.#fetch(url);
    const lineHtml = this.#slice(text, this.rule['线路二次截取']);
    const lineChunks = this.rule._jsoup
      ? selectNodes(lineHtml, this.rule['线路数组'] || '')
      : extractFirstVariant(lineHtml, this.rule['线路数组'] || '');
    // 海阔 jsoup 的「线路」和「播放列表」是同一页里的两组平级节点，按序号配对；
    // 不能把单个 tab 当整页再去找播放列表，否则会掉到页脚推荐链接上。
    const playBlocks = this.rule._jsoup ? selectNodes(lineHtml, this.rule['播放数组'] || '') : [];
    const lines = [];
    const count = Math.max(lineChunks.length, playBlocks.length);
    for (let index = 0; index < count; index += 1) {
      const chunk = lineChunks[index] || lineHtml;
      const name = (this.rule._jsoup
        ? selectOne(chunk, this.rule['线路标题'] || '')
        : extractField(chunk, this.rule['线路标题'])) || `线路${index + 1}`;
      const episodes = this.rule._jsoup
        ? this.#episodesJsoup(playBlocks[index] || lineHtml, pageUrl, { skipArray: true })
        : this.#episodes(chunk, pageUrl);
      if (episodes.length) lines.push({ name, episodes });
    }
    if (!lines.length) {
      // 老规则的线路截取是按桌面版 HTML 写的，移动版/改版后经常整段提不到。
      // 这时再从整页兜一层「播放链接」，比直接判死更接近用户的预期。
      const episodes = this.#fallbackEpisodes(text, pageUrl);
      if (episodes.length) lines.push({ name: '默认线路', episodes });
    }
    if (!lines.length) {
      throw new AppError(ErrorCode.PARSE_ERROR, `采集规则没有解析出播放线路：${this.title}`, 502);
    }
    const rawTitle =
      extractField(text, 'property="og:title" content="&&"', 'name="title" content="&&"') ||
      extractField(text, '<title>&&</title>') ||
      this.title;
    const title =
      cleanText(String(rawTitle).split(/[_|｜]|详情介绍|在线观看/)[0]) || this.title;
    const cover =
      extractField(text, 'property="og:image" content="&&"', 'name="og:image" content="&&"') ||
      (this.rule._jsoup ? selectOne(text, '#dede_content img&&src') : '');
    const intro = extractField(text, this.rule['简介'], 'class="desc">&&</');
    return makeDetail({
      id: pageUrl,
      sourceId: this.id,
      title,
      cover: resolveUrl(pageUrl, cover),
      intro: cleanText(intro),
      lines
    });
  }

  async play({ id, flag } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少播放地址', 400);
    const pageUrl = resolveUrl(this.base, id);
    if (!pageUrl) throw new AppError(ErrorCode.BAD_REQUEST, '播放地址不合法', 400);

    if (this.rule['跳转播放链接']) {
      const { text } = await this.#fetch(pageUrl);
      const direct = extractField(text, this.rule['跳转播放链接']);
      if (direct && /^https?:\/\//i.test(direct)) {
        return makePlay({ url: direct, parse: 0, headers: this.requestHeaders(pageUrl), format: flag || '' });
      }
    }

    const kind = await sniffPlayable(pageUrl);
    if (kind === 'page' || kind === 'unknown') {
      const direct = await resolvePlayPage(pageUrl, { client: this.client });
      if (direct && direct !== pageUrl) {
        return makePlay({ url: direct, parse: 0, headers: this.requestHeaders(pageUrl), format: flag || '' });
      }
    }
    const parseUrl = String(this.rule['解析'] || '').trim();
    if (parseUrl && kind !== 'direct') {
      return makePlay({
        url: /^https?:\/\//i.test(parseUrl) ? parseUrl + pageUrl : pageUrl,
        parse: 1,
        headers: this.requestHeaders(pageUrl),
        format: flag || ''
      });
    }
    return makePlay({
      url: pageUrl,
      parse: kind === 'page' || kind === 'unknown' ? 1 : 0,
      headers: this.requestHeaders(pageUrl),
      format: flag || ''
    });
  }
}

export { isJsonRule, parseJsonRuleText, parseClasses, extractAll };
