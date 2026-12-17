/**
 * Legado 订阅源（rssSource）适配器。
 *
 * 语义映射：
 *   订阅源本体  → Media（一条“书”，id 即 rssSourceUrl）
 *   文章列表    → Chapter（ruleArticles 解析出的条目）
 *   文章正文    → Content（ruleContent，可能是图文）
 *   站内搜索    → ruleSearchUrl + ruleSearchList，命中项也按 Media 返回
 *
 * 这样壳子不需要区分“书/文章”，阅读器按 chapters + content 就能渲染订阅。
 */
import { BaseAdapter } from '../base.js';
import { RuleEngine, refText } from './engine.js';
import { loadHtml } from './selector.js';
import { parseHeader } from './source.js';
import { makeMedia, makeList, makeDetail, makeContent, makeChapter } from '../../core/model.js';
import { detectMediaUrl, extractImages, resolveUrl, sanitizeHtml, stripTags } from '../../core/text.js';
import { AppError, ErrorCode } from '../../core/errors.js';

export class LegadoRssAdapter extends BaseAdapter {
  async init() {
    const raw = this.source.raw;
    if (!raw || typeof raw !== 'object') {
      throw new AppError(ErrorCode.BAD_REQUEST, `订阅源 ${this.id} 缺少 JSON 内容`, 400);
    }
    this.src = normalizeRssSource(raw);
    this.source.headers = { ...this.src.header, ...(this.source.headers || {}) };
    this.client = this.createClient({ headers: this.src.header, timeout: this.src.timeout });
    this.engine = new RuleEngine({
      source: { ...this.src, bookSourceUrl: this.src.rssSourceUrl },
      client: this.client,
      logger: this.logger,
      scriptTimeout: Number(this.config?.scriptTimeout) || 20_000
    });
    this.ready = true;
  }

  capabilities() {
    return {
      home: true,
      category: Boolean(this.src.sortUrl),
      search: Boolean(this.src.ruleSearchUrl),
      detail: true,
      toc: true,
      content: true,
      play: false
    };
  }

  #engine() {
    return new RuleEngine({
      source: { ...this.src, bookSourceUrl: this.src.rssSourceUrl },
      client: this.client,
      logger: this.logger,
      scriptTimeout: Number(this.config?.scriptTimeout) || 20_000
    });
  }

  async home() {
    const classes = parseSortUrl(this.src.sortUrl);
    // 没配 sortUrl 的订阅源：给一个「最新」入口，避免壳子首屏没有分类
    if (!classes.length) classes.push({ id: 'latest', name: '最新', url: this.src.rssSourceUrl });
    let items = [];
    // 订阅站点经常慢到 5s 以上，隧道/壳子先超时就是 502。这里自己掐 4.2s 返回已有内容。
    let timer = null;
    try {
      const url = classes[0]?.url || this.src.rssSourceUrl;
      const res = await Promise.race([
        this.client.get(resolveUrl(this.src.rssSourceUrl, url), { retry: 0 }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('订阅首页超时')), 4500);
          timer.unref?.();
        })
      ]);
      items = (await this.#parseArticles(res.text, res.url)).map((a) => this.#toMedia(a, res.url));
    } catch (err) {
      this.logger?.warn('订阅首页解析失败', { source: this.id, err: err.message });
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { classes, items, filters: [] };
  }

  async category({ classId, page = 1 } = {}) {
    if (classId === 'latest') {
      const h = await this.home();
      return makeList({ items: h.items || [], page: Number(page) || 1, pageCount: h.items?.length ? 2 : 1 });
    }
    const classes = parseSortUrl(this.src.sortUrl);
    const picked = classes.find((c) => c.id === classId || c.name === classId || c.url === classId);
    const url = picked?.url || (/^https?:\/\//.test(classId || '') ? classId : '');
    if (!url) throw new AppError(ErrorCode.NOT_FOUND, `未找到订阅分类：${classId}`, 404);

    const pageNo = Math.max(1, Number(page) || 1);
    const pageUrl = await this.#engine()
      .setContext({ page: pageNo })
      .evalTemplate(url, { page: pageNo, key: '' });
    const res = await this.client.get(resolveUrl(this.src.rssSourceUrl, pageUrl));
    const items = (await this.#parseArticles(res.text, res.url)).map((a) => this.#toMedia(a, res.url));
    return makeList({ items, page: pageNo, pageCount: items.length ? pageNo + 1 : pageNo });
  }

  async search({ keyword = '', page = 1 } = {}) {
    if (!this.src.ruleSearchUrl) throw this.unsupported('search');
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);
    const pageNo = Math.max(1, Number(page) || 1);
    const url = await this.#engine()
      .setContext({ page: pageNo, key: wd })
      .evalTemplate(this.src.ruleSearchUrl, { key: encodeURIComponent(wd), keyword: wd, page: pageNo });
    const res = await this.client.get(resolveUrl(this.src.rssSourceUrl, url));
    const engine = this.#engine();

    const listRule = this.src.ruleSearchList || this.src.ruleArticles;
    const refs = await engine.getElements(listRule, res.text, res.url);
    const items = [];
    for (const ref of refs) {
      const title = await engine.getString(this.src.ruleSearchName || this.src.ruleTitle, ref, res.url);
      if (!title) continue;
      const link =
        (await engine.getString(this.src.ruleSearchNoteUrl || this.src.ruleSearchBookUrl || this.src.ruleLink, ref, res.url)) ||
        '';
      const cover = await engine.getString(this.src.ruleSearchCoverUrl || this.src.ruleImage, ref, res.url);
      items.push(
        makeMedia({
          id: resolveUrl(res.url, link) || title,
          sourceId: this.id,
          title,
          author: await engine.getString(this.src.ruleSearchAuthor, ref, res.url),
          kind: await engine.getString(this.src.ruleSearchKind, ref, res.url),
          intro: stripTags(await engine.getString(this.src.ruleSearchIntroduce, ref, res.url)),
          cover: resolveUrl(res.url, cover),
          updatedAt: await engine.getString(this.src.rulePubDate, ref, res.url),
          extra: { article: true, url: resolveUrl(res.url, link) }
        })
      );
    }
    return makeList({ items, page: pageNo, pageCount: items.length ? pageNo + 1 : pageNo });
  }

  async detail({ id } = {}) {
    const target = resolveUrl(this.src.rssSourceUrl, id || this.src.rssSourceUrl);
    if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '缺少订阅地址', 400);

    // 单篇文章（搜索结果点进来）：详情即正文
    if (this.src.singleUrl || (id && id !== this.src.rssSourceUrl && !this.#looksFeed(id))) {
      const article = await this.#parseArticle(target);
      return makeDetail({
        id: target,
        sourceId: this.id,
        title: article.title || this.src.rssSourceName,
        author: article.author,
        intro: stripTags(article.description),
        cover: article.image,
        updatedAt: article.pubDate,
        tocUrl: target,
        chapters: [
          makeChapter({ id: target, title: article.title || '正文', url: target, index: 0 }, 0)
        ],
        extra: { article: true }
      });
    }

    const res = await this.client.get(target);
    const engine = this.#engine();
    const title =
      (await engine.getString(this.src.ruleTitle, res.text, res.url)) || this.src.rssSourceName;
    const description = await engine.getString(this.src.ruleDescription, res.text, res.url);
    const image = await engine.getString(this.src.ruleImage, res.text, res.url);
    const articles = await this.#parseArticles(res.text, res.url);
    return makeDetail({
      id: target,
      sourceId: this.id,
      title: stripTags(title) || this.src.rssSourceName,
      intro: stripTags(description),
      cover: resolveUrl(res.url, image),
      kind: '订阅',
      chapters: articles.map((a, i) =>
        makeChapter({ id: a.link || a.title, title: a.title, url: a.link, updatedAt: a.pubDate, index: i }, i)
      ),
      tocUrl: target,
      extra: { feed: true, articles }
    });
  }

  async toc({ id } = {}) {
    const target = resolveUrl(this.src.rssSourceUrl, id || this.src.rssSourceUrl);
    const res = await this.client.get(target);
    const articles = await this.#parseArticles(res.text, res.url);
    return articles.map((a, i) =>
      makeChapter({ id: a.link || a.title, title: a.title, url: a.link, updatedAt: a.pubDate, index: i }, i)
    );
  }

  async content({ id, chapterUrl, title } = {}) {
    const target = resolveUrl(this.src.rssSourceUrl, chapterUrl || id);
    if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '缺少文章地址', 400);
    const article = await this.#parseArticle(target, title);
    const text = stripTags(article.description || '');
    const html = sanitizeHtml(article.html || article.description || '', target);
    const images = article.images?.length ? article.images : extractImages(html, target);
    // 视频类订阅源（短剧站）的 ruleContent 往往直接吐出播放地址，而不是文章正文。
    // 不认出来就会把 m3u8 当正文塞给壳子，现象是「详情有、点进去转圈」。
    const mediaUrl = detectMediaUrl(article.media && html ? article.media : html);
    if (mediaUrl) {
      return makeContent({
        type: 'video',
        url: mediaUrl,
        text: '',
        html: '',
        headers: this.requestHeaders(target),
        title: article.title || title || ''
      });
    }
    if (images.length && !text) {
      return makeContent({ type: 'image', images, html, headers: this.requestHeaders(target), title: article.title });
    }
    return makeContent({
      type: 'text',
      text,
      html,
      images,
      headers: this.requestHeaders(target),
      title: article.title || title || ''
    });
  }

  requestHeaders(url) {
    return { ...this.src.header, Referer: url || this.src.rssSourceUrl };
  }

  #looksFeed(id) {
    return String(id).replace(/\/+$/, '') === String(this.src.rssSourceUrl).replace(/\/+$/, '');
  }

  async #parseArticle(url, fallbackTitle = '') {
    const res = await this.client.get(url);
    const engine = this.#engine();
    const ruleHtml = await engine.getString(this.src.ruleContent, res.text, res.url, { join: '\n' });
    // 订阅源的规则经常整体失效：标题规则空着，正文规则命中 <body>（把导航、线路、
    // “加载中”全抓进来）。真机上表现成文章标题变成站点名、正文全是菜单字。
    // 这儿按页面本身的语义兜一层：标题取 og:title/h1/<title>，正文取 article/main/段落。
    const readable = readableBody(res.text);
    const title =
      stripTags(await engine.getString(this.src.ruleTitle, res.text, res.url)) ||
      pageTitle(res.text) ||
      fallbackTitle;
    const ruleText = stripTags(ruleHtml);
    // 判断「规则抓到的是整页而不是正文」：正文里不会自带播放器控件文案
    const looksLikeWholePage = /线路[：:]\s*自动连播|自动连播[：:]|正在加载|加载中…|‹›/.test(ruleText);
    const bodyHtml = !ruleText || looksLikeWholePage ? readable || ruleHtml : ruleHtml;
    return {
      title,
      author: await engine.getString(this.src.ruleSearchAuthor, res.text, res.url),
      pubDate: await engine.getString(this.src.rulePubDate, res.text, res.url),
      description: bodyHtml || (await engine.getString(this.src.ruleDescription, res.text, res.url)),
      image: resolveUrl(res.url, await engine.getString(this.src.ruleImage, res.text, res.url)),
      html: bodyHtml,
      media: bodyHtml,
      images: extractImages(bodyHtml, res.url)
    };
  }

  async #parseArticles(html, baseUrl) {
    const engine = this.#engine();
    const rules = this.src;
    const refs = await engine.getElements(rules.ruleArticles, html, baseUrl);
    const out = [];
    for (const ref of refs) {
      const title = stripTags(await engine.getString(rules.ruleTitle, ref, baseUrl)) || refText(ref).slice(0, 80);
      if (!title) continue;
      const link = await engine.getString(rules.ruleLink, ref, baseUrl);
      out.push({
        title,
        link: resolveUrl(baseUrl, link),
        pubDate: await engine.getString(rules.rulePubDate, ref, baseUrl),
        description: await engine.getString(rules.ruleDescription, ref, baseUrl),
        image: resolveUrl(baseUrl, await engine.getString(rules.ruleImage, ref, baseUrl))
      });
    }
    return out;
  }

  #toMedia(article, baseUrl) {
    return makeMedia({
      id: article.link || article.title,
      sourceId: this.id,
      title: article.title,
      cover: article.image,
      intro: stripTags(article.description),
      updatedAt: article.pubDate,
      kind: '文章',
      extra: { article: true, url: article.link, baseUrl }
    });
  }
}

export function normalizeRssSource(raw = {}) {
  const url = String(raw.rssSourceUrl || raw.rssUrl || raw.sourceUrl || raw.url || '').trim();
  return {
    ...raw,
    rssSourceUrl: url,
    rssSourceName: String(raw.rssSourceName || raw.sourceName || raw.name || url),
    rssSourceGroup: String(raw.rssSourceGroup || raw.sourceGroup || ''),
    rssSourceType: Number(raw.rssSourceType ?? raw.sourceType ?? 0),
    header: parseHeader(raw.header),
    timeout: Number(raw.timeout) || 15_000,
    singleUrl: Boolean(raw.singleUrl),
    sortUrl: String(raw.sortUrl || ''),
    ruleArticles: raw.ruleArticles || '',
    ruleNextPage: raw.ruleNextPage || '',
    ruleTitle: raw.ruleTitle || '',
    rulePubDate: raw.rulePubDate || '',
    ruleDescription: raw.ruleDescription || raw.ruleContent || '',
    ruleLink: raw.ruleLink || '',
    ruleImage: raw.ruleImage || '',
    ruleContent: raw.ruleContent || '',
    ruleSearchUrl: raw.ruleSearchUrl || '',
    ruleSearchList: raw.ruleSearchList || '',
    ruleSearchName: raw.ruleSearchName || '',
    ruleSearchAuthor: raw.ruleSearchAuthor || '',
    ruleSearchKind: raw.ruleSearchKind || '',
    ruleSearchIntroduce: raw.ruleSearchIntroduce || '',
    ruleSearchCoverUrl: raw.ruleSearchCoverUrl || '',
    ruleSearchNoteUrl: raw.ruleSearchNoteUrl || raw.ruleSearchBookUrl || ''
  };
}

/** sortUrl 多行：`分类名::https://...`，也允许纯 URL 行。 */
export function parseSortUrl(input = '') {
  const out = [];
  for (const line of String(input || '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#') || text.startsWith('//')) continue;
    const idx = text.indexOf('::');
    if (idx > 0) {
      const name = text.slice(0, idx).trim();
      const url = text.slice(idx + 2).trim();
      if (name && url) out.push({ id: name, name, url });
    } else if (/^https?:\/\//.test(text)) {
      out.push({ id: text, name: text, url: text });
    }
  }
  return out;
}

export default LegadoRssAdapter;

/** 页面标题：og:title 最可靠，其次 h1，最后 <title>（去掉 - 站点名 尾巴） */
function pageTitle(html) {
  try {
    const $ = loadHtml(html);
    const og = $('meta[property="og:title"]').attr('content') || $('meta[name="og:title"]').attr('content');
    if (og && og.trim()) return og.trim();
    const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim();
    if (h1) return h1;
    return ($('title').first().text() || '').replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

/** 正文兜底：article / main / 常见正文容器，都没有就拼长度像样的段落 */
function readableBody(html) {
  try {
    const $ = loadHtml(html);
    for (const sel of ['article', 'main', '[itemprop="articleBody"]', '.article-content', '.post-content', '#content', '.content']) {
      const el = $(sel).first();
      if (!el.length) continue;
      const text = el.text().replace(/\s+/g, ' ').trim();
      if (text.length >= 80) return text;
    }
    const ps = $('p')
      .toArray()
      .map((n) => $(n).text().replace(/\s+/g, ' ').trim())
      .filter((t) => t.length >= 20);
    return ps.join('\n');
  } catch {
    return '';
  }
}
