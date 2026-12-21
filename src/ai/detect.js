/**
 * 站点结构识别：不依赖大模型，纯结构启发式地从 HTML 猜出可用规则。
 *
 * 这是「造源 / 修源」的底座：
 *   analyzeList    找重复列表结构（搜索结果、分类页、目录页）
 *   analyzeDetail  找书名 / 作者 / 简介 / 封面
 *   analyzeContent 找正文容器
 *   detectSearchForm 找站内搜索表单
 *   guessSearchUrls  常见搜索路径兜底
 */
import * as cheerio from 'cheerio';
import { resolveUrl, stripTags } from '../core/text.js';

const TEXT_NOISE = /\s+/g;

// ---------------- 通用工具 ----------------

function classesOf($, el) {
  return ($(el).attr('class') || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .join('.');
}

/** 生成尽量短的定位选择器：优先 id，其次 class，再逐层上溯（最多 3 层）。 */
export function cssPath($, el, maxDepth = 3) {
  const parts = [];
  let cur = el;
  for (let depth = 0; depth < maxDepth && cur && cur.type === 'tag'; depth += 1) {
    const id = $(cur).attr('id');
    if (id && /^[\w-]+$/.test(id)) {
      parts.unshift(`#${id}`);
      break;
    }
    const tag = cur.name;
    const cls = classesOf($, cur);
    parts.unshift(cls ? `${tag}.${cls}` : tag);
    if (cls) break;
    const parent = cur.parent;
    if (!parent || parent.type !== 'tag') break;
    cur = parent;
  }
  return parts.join(' ');
}

function textOf($, el) {
  return stripTags($(el).text()).replace(TEXT_NOISE, ' ').trim();
}

/**
 * 挑「这一条的主链接」：优先有文字、位置靠前、地址短的锚点。
 * 不能只按文字最长——列表项里常带「第 N 章」链接，文字反而更长，会把详情地址指到章节页。
 */
const PSEUDO_HREF = /^\s*(?:javascript:|#|void\(|about:)/i;

function isRealHref(href) {
  return Boolean(href) && !PSEUDO_HREF.test(String(href).trim());
}

function bestAnchor($, item) {
  const anchors = $(item)
    .find('a[href]')
    .toArray()
    .filter((el) => isRealHref($(el).attr('href')));
  if (!anchors.length) return null;
  const scored = anchors.map((el, index) => {
    const text = textOf($, el);
    const href = $(el).attr('href') || '';
    const score =
      (text.length >= 2 ? 10 : 0) +
      (index === 0 ? 4 : index === 1 ? 2 : 0) +
      Math.max(0, 5 - Math.min(href.length, 100) / 20);
    return { el, index, text, href, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0];
}

function metaMap($) {
  const map = {};
  $('meta').each((_, el) => {
    const key = $(el).attr('property') || $(el).attr('name') || $(el).attr('itemprop');
    const content = $(el).attr('content');
    if (key && content) map[String(key).toLowerCase()] = String(content).trim();
  });
  return map;
}

// ---------------- 列表结构 ----------------

/**
 * 找出页面里「重复出现的同类元素块」，也就是列表。
 * @returns {Array<{containerSelector,itemSelector,listSelector,nameSelector,urlSelector,coverSelector,remarkSelector,count,score,sample}>}
 */
export function analyzeList(html, pageUrl = '') {
  const $ = cheerio.load(String(html || ''));
  const groups = [];

  $('*').each((_, el) => {
    const children = $(el).children().toArray();
    if (children.length < 2 || children.length > 400) return;

    const buckets = new Map();
    for (const child of children) {
      if (!child || child.type !== 'tag') continue;
      const sig = `${child.name}|${classesOf($, child)}`;
      if (!buckets.has(sig)) buckets.set(sig, []);
      buckets.get(sig).push(child);
    }

    for (const [sig, items] of buckets) {
      if (items.length < 2) continue;
      const withLinks = items.filter((c) => $(c).find('a[href]').toArray().some((a) => isRealHref($(a).attr('href'))));
      if (withLinks.length < 2) continue;
      if (withLinks.length / items.length < 0.5) continue;

      // tbody 是解析器自动补的，写进规则在 Jsoup 侧会失配，去掉
      const containerSelector = cssPath($, el).replace(/\s*tbody\b/, '').trim();
      const [tag, cls] = sig.split('|');
      const itemSelector = cls ? `${tag}.${cls}` : tag;
      if (!containerSelector) continue;

      const anchors = items.map((it) => bestAnchor($, it)).filter(Boolean);
      if (anchors.length < 2) continue;

      // 链接同构度：同一路径前缀占比越高，越像列表
      const prefixes = anchors.map((a) => hrefPrefix(a.href));
      const top = mode(prefixes);
      const similarity = prefixes.filter((p) => p === top).length / prefixes.length;
      const avgText = anchors.reduce((sum, a) => sum + Math.min(a.text.length, 40), 0) / anchors.length;
      const textQuality = anchors.filter((a) => a.text.length >= 2 && a.text.length <= 80).length / anchors.length;

      groups.push({
        containerSelector,
        itemSelector,
        listSelector: `${containerSelector} ${itemSelector}`,
        nameSelector: anchors[0].index > 0 ? `a:eq(${anchors[0].index})` : 'a',
        urlSelector: anchors[0].index > 0 ? `a:eq(${anchors[0].index})` : 'a',
        coverSelector: $(items[0]).find('img').length ? 'img' : '',
        remarkSelector: guessRemarkSelector($, items[0]),
        count: items.length,
        score: items.length * 1.5 + similarity * 25 + textQuality * 15 + Math.min(avgText, 30) / 3,
        sample: {
          title: anchors[0].text,
          url: pageUrl ? resolveUrl(pageUrl, anchors[0].href) : anchors[0].href
        }
      });
    }
  });

  // 去掉被更大分组完全覆盖的子分组
  const sorted = groups.sort((a, b) => b.score - a.score);
  const out = [];
  for (const g of sorted) {
    const dup = out.some(
      (o) => o.listSelector === g.listSelector || o.containerSelector === g.containerSelector
    );
    if (!dup) out.push(g);
    if (out.length >= 5) break;
  }
  return out;
}

function guessRemarkSelector($, item) {
  const el = $(item)
    .find('[class*="remark"],[class*="status"],[class*="update"],[class*="date"],[class*="time"],[class*="note"]')
    .first();
  if (!el.length) return '';
  return cssPath($, el.get(0));
}

function hrefPrefix(href) {
  try {
    const u = new URL(href, 'http://x/');
    const parts = u.pathname.split('/').filter(Boolean);
    return `/${parts.slice(0, 2).join('/')}`;
  } catch {
    return '';
  }
}

function mode(list) {
  const map = new Map();
  for (const v of list) map.set(v, (map.get(v) || 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

// ---------------- 详情页 ----------------

export function analyzeDetail(html, pageUrl = '') {
  const $ = cheerio.load(String(html || ''));
  const metas = metaMap($);

  const nameNode = $('h1').first().length ? $('h1').first() : $('title').first();
  const name =
    metas['og:novel:book_name'] ||
    metas['og:title'] ||
    metas['book:title'] ||
    textOf($, $('h1').first()) ||
    stripTags($('title').first().text()).replace(/\s*[-_|].*$/, '').trim();

  const authorNode = $('[class*="author"],[id*="author"]').first();
  const author =
    (metas['og:novel:author'] || '').trim() ||
    (metas['book:author'] || '').trim() ||
    textOf($, authorNode) ||
    extractByLabel($, /作\s*者[:：]\s*([^\s<]{1,20})/);

  const introNode = $('#intro,.intro,.book-intro,.description,.desc,.book-desc').first();
  const intro =
    (metas['og:novel:description'] || '').trim() ||
    (metas['description'] || '').trim() ||
    textOf($, introNode) ||
    '';

  const coverNode = $('.cover img,.book-img img,#fmimg img,.book-cover img').first();
  const coverRaw = metas['og:image'] || coverNode.attr('src') || '';
  const cover = coverRaw && pageUrl ? resolveUrl(pageUrl, coverRaw) : coverRaw;

  const kind = (metas['og:novel:category'] || '').trim();

  // 没有 og meta 的站点，用 CSS 定位兜底，别把字段留空
  const selectors = {
    name: !metas['og:novel:book_name'] && !metas['og:title'] && nameNode.length ? cssPath($, nameNode[0] || nameNode) : '',
    author: !metas['og:novel:author'] && !metas['book:author'] && authorNode.length ? cssPath($, authorNode[0] || authorNode) : '',
    intro:
      !metas['og:novel:description'] && !metas['description'] && introNode.length ? cssPath($, introNode[0] || introNode) : '',
    cover: !metas['og:image'] && coverNode.length ? cssPath($, coverNode[0] || coverNode) : ''
  };

  return { name, author, intro, cover, kind, selectors, toc: analyzeToc($, pageUrl), metas };
}

/** 目录：优先挑「链接数量最多、且 href 前缀一致」的分组。 */
export function analyzeToc($, pageUrl = '') {
  const groups = analyzeList($.html ? $.html() : '', pageUrl);
  const pick = groups
    .filter((g) => g.count >= 2)
    .sort((a, b) => b.count - a.count || b.score - a.score)[0];
  if (!pick) return null;
  return {
    listSelector: pick.listSelector,
    nameSelector: `${pick.nameSelector}@text`,
    urlSelector: `${pick.urlSelector}@href`,
    count: pick.count,
    sample: pick.sample
  };
}

// ---------------- 正文 ----------------

export function analyzeContent(html) {
  const $ = cheerio.load(String(html || ''));
  const prefer = [
    '#content',
    '#chaptercontent',
    '#booktxt',
    '#chapterContent',
    '.content',
    '.chapter-content',
    '.read-content',
    '.txt',
    'article'
  ];
  for (const sel of prefer) {
    const el = $(sel).first();
    if (!el.length) continue;
    const text = textOf($, el);
    if (text.length >= 20) return { selector: sel, text, textLength: text.length, images: el.find('img').length };
  }

  // 兜底：文本最长、链接密度最低的容器
  let best = null;
  $('div,article,section,td').each((_, el) => {
    const text = textOf($, el);
    if (text.length < 60) return;
    const linkText = $(el).find('a').text().length;
    const density = linkText / Math.max(text.length, 1);
    const score = text.length * (1 - Math.min(density, 0.9));
    if (!best || score > best.score) best = { el, score, text, textLength: text.length };
  });
  if (!best) return null;
  return {
    selector: cssPath($, best.el),
    text: best.text,
    textLength: best.textLength,
    images: $(best.el).find('img').length
  };
}

// ---------------- 搜索入口 ----------------

export function detectSearchForm(html, pageUrl = '') {
  const $ = cheerio.load(String(html || ''));
  let best = null;
  $('form').each((_, form) => {
    const input = $(form)
      .find('input[name]')
      .filter((__, el) => /^(text|search|)$/i.test(String($(el).attr('type') || 'text')))
      .first();
    const param = input.attr('name');
    if (!param) return;
    const action = $(form).attr('action') || pageUrl;
    const method = String($(form).attr('method') || 'get').toUpperCase();
    if (!best) {
      best = { method, action: resolveUrl(pageUrl, action), param };
    }
  });
  if (!best) return null;

  const template =
    best.method === 'POST'
      ? best.action
      : `${best.action}${best.action.includes('?') ? '&' : '?'}${best.param}={{key}}`;
  return { ...best, template };
}

/** 没有表单时，试着拼几个最常见的搜索路径（由调用方验证命中率）。 */
export function guessSearchUrls(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return [];
  return [
    `${base}/search?q={{key}}`,
    `${base}/search?keyword={{key}}`,
    `${base}/search.php?q={{key}}`,
    `${base}/search.php?keyword={{key}}`,
    `${base}/index.php?m=search&keyword={{key}}`,
    `${base}/?s={{key}}`,
    `${base}/search/{{key}}`
  ];
}

function extractByLabel($, regex) {
  const text = $.root().text().replace(TEXT_NOISE, ' ');
  const m = regex.exec(text);
  return m ? m[1].trim() : '';
}
