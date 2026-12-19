/** drpy 声明式规则解析：支持 `json:`、`js:`、CSS 选择器链三种形态。 */
import * as cheerio from 'cheerio';
import { jsonQuery, pdfh, pdfa } from './compat.js';
import { resolveUrl } from '../../core/text.js';

const TEXT_ATTRS = new Set(['Text', 'text', 'TextNode', 'textNode', 'innerText']);
const HTML_ATTRS = new Set(['Html', 'html', 'innerHtml']);

/** 判断规则形态。 */
export function ruleKind(rule) {
  if (typeof rule === 'function') return 'js';
  const s = String(rule ?? '').trim();
  if (!s) return 'empty';
  if (/^js:/i.test(s)) return 'js';
  if (/^json:/i.test(s)) return 'json';
  return 'css';
}

/**
 * 解析列表规则。
 * 例：`'.module-item;a&&Text;img&&data-src;.remark&&Text;a&&href'`
 * 返回 [{ title, cover, remark, url, extra }]
 */
export async function extractList({ html, rule, baseUrl = '', sandbox = null, input = '' }) {
  const kind = ruleKind(rule);
  if (kind === 'empty') return [];

  if (kind === 'js') {
    // drpy 的 `一级`/`搜索` 是脚本规则：input 是请求地址，不是已经抓到的 HTML。
    // 以前把 HTML 当 input，脚本里的 fetch(input) 会把整段 HTML 当 URL 再请求一次，
    // 结果 VODS 永远是空数组（电影港、腾腾、芒果等一批老 drpy 源都受影响）。
    const out = await sandbox.runHook(rule, input || baseUrl || html, { baseUrl });
    return normalizeJsList(out);
  }
  if (kind === 'json') {
    const parts = String(rule).replace(/^json:/i, '').split(';');
    const data = typeof html === 'string' ? safeJson(html) : html;
    const nodes = jsonQuery(data, parts[0] || '');
    const rows = Array.isArray(nodes) ? nodes.flat() : nodes ? [nodes] : [];
    return rows.map((row) => {
      const vals = parts.slice(1).map((p) => (typeof row === 'object' && row ? pickJson(row, p) : ''));
      return toListItem(vals, baseUrl);
    });
  }

  const parts = String(rule).split(';');
  const scope = (parts[0] || '').trim();
  const $ = cheerio.load(String(html || ''), { decodeEntities: false }, false);
  let nodes = [];
  if (!scope || scope === '*' || scope === 'body' || scope === 'html') nodes = [$('body').get(0) || $.root().get(0)];
  else {
    try {
      nodes = $(scope).toArray();
    } catch {
      nodes = [];
    }
  }
  if (!nodes.length) return [];

  return nodes.map((node) => {
    const vals = parts.slice(1).map((field) => pickNode($, node, field, baseUrl));
    return toListItem(vals, baseUrl, node);
  });
}

function toListItem(vals, baseUrl) {
  const [title = '', cover = '', remark = '', url = ''] = vals;
  return {
    title: clean(title),
    cover: normalizeUrl(cover, baseUrl),
    remark: clean(remark),
    url: normalizeUrl(url, baseUrl),
    // 只保留抽取到的字段值：DOM 节点带 parent/children 循环引用，不能进入统一模型
    extra: { values: vals }
  };
}

/** 解析二级（详情）规则为对象；字段按 drpy 约定顺序尽力映射。 */
export async function extractDetail({ html, rule, baseUrl = '', sandbox = null, input = '' }) {
  const kind = ruleKind(rule);
  if (kind === 'empty') return {};
  if (kind === 'js') {
    // 二级脚本的 input 通常是列表里的 `id@名称@图片@备注`，不是详情页 HTML。
    const out = await sandbox.runHook(rule, input || baseUrl || html, { baseUrl });
    return normalizeDetailObject(out);
  }
  if (kind === 'json') {
    const parts = String(rule).replace(/^json:/i, '').split(';');
    const data = typeof html === 'string' ? safeJson(html) : html;
    const node = jsonQuery(data, parts[0] || '')[0] ?? data;
    const out = {};
    parts.slice(1).forEach((p, i) => (out[FIELD_ORDER[i] || `f${i}`] = pickJson(node, p)));
    return normalizeDetailObject(out);
  }

  const parts = String(rule).split(';');
  const scope = (parts[0] || '').trim();
  const $ = cheerio.load(String(html || ''), { decodeEntities: false }, false);
  let root = $.root().get(0);
  if (scope && scope !== '*' && scope !== 'body') {
    try {
      root = $(scope).get(0) || root;
    } catch {
      /* 忽略非法选择器 */
    }
  }
  const out = {};
  parts.slice(1).forEach((field, i) => {
    const named = /^([A-Za-z_][\w]*)\s*:(?!\/\/)/.exec(String(field).trim());
    if (named) {
      out[named[1]] = pickNode($, root, String(field).slice(named[0].length), baseUrl);
    } else {
      out[FIELD_ORDER[i] || `f${i}`] = pickNode($, root, field, baseUrl);
    }
  });
  return normalizeDetailObject(out);
}

const FIELD_ORDER = [
  'vod_name',
  'vod_pic',
  'vod_content',
  'vod_actor',
  'vod_director',
  'type_name',
  'vod_year',
  'vod_area',
  'vod_score',
  'vod_remarks',
  'vod_play_url'
];

function pickNode($, node, field, baseUrl) {
  const f = String(field || '').trim();
  if (!f) return '';
  const [selectorRaw, ...attrParts] = f.split('&&');
  const selector = selectorRaw.trim();
  const attr = attrParts.join('&&').trim();
  let target = null;
  if (!selector || selector === '*' || selector === 'body' || selector === 'html') {
    target = node;
  } else {
    try {
      const local = $(node).find(selector);
      target = local.length ? local.get(0) : $(selector).get(0);
    } catch {
      target = null;
    }
  }
  if (!target) return '';
  if (!attr || TEXT_ATTRS.has(attr)) return $(target).text().trim();
  if (HTML_ATTRS.has(attr)) return $(target).html() || '';
  if (attr === 'outerHtml') return $.html(target) || '';
  if (target.name === 'img' && /^(src|data-src|data-original|data-lazy-src|poster)$/i.test(attr)) {
    // drpy 源常写 `img&&data-src`，但站点可能只给 src：按懒加载链依次兜底
    return (
      $(target).attr('data-src') ||
      $(target).attr('data-original') ||
      $(target).attr('data-lazy-src') ||
      $(target).attr('src') ||
      ''
    );
  }
  const value = $(target).attr(attr) || '';
  return /^(href|src|data-\w+|poster)$/i.test(attr) ? normalizeUrl(value, baseUrl) : value;
}

function normalizeJsList(out) {
  if (!out) return [];
  if (Array.isArray(out)) {
    return out
      .map((item) => {
        if (typeof item === 'string') return { title: clean(item), cover: '', remark: '', url: '', extra: {} };
        const o = item || {};
        return {
          title: clean(o.vod_name ?? o.name ?? o.title ?? ''),
          cover: String(o.vod_pic ?? o.pic ?? o.cover ?? ''),
          remark: clean(o.vod_remarks ?? o.note ?? o.remark ?? o.desc ?? ''),
          url: String(o.vod_id ?? o.id ?? o.url ?? o.href ?? ''),
          extra: { raw: o }
        };
      })
      .filter((x) => x.title || x.url);
  }
  if (typeof out === 'object' && out.list) return normalizeJsList(out.list);
  return [];
}

export function normalizeDetailObject(input) {
  if (!input) return {};
  if (Array.isArray(input)) {
    const obj = {};
    FIELD_ORDER.forEach((k, i) => {
      if (input[i] !== undefined) obj[k] = input[i];
    });
    return obj;
  }
  const out = { ...input };
  // drpy2 的 VOD 全局对象 / 二级返回值可能把地址放在 vod_play_url，也可能放 d 数组
  if (!out.vod_play_url && Array.isArray(out.d) && out.d.length) out.vod_play_url = out.d.join('#');
  return out;
}

export function pickJson(row, pathStr) {
  const p = String(pathStr || '').trim();
  if (!p) return '';
  const direct = p.split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), row);
  if (direct !== undefined && direct !== null && typeof direct !== 'object') return direct;
  const found = jsonQuery(row, p);
  const first = Array.isArray(found) ? found[0] : found;
  if (first && typeof first === 'object') return JSON.stringify(first);
  return first ?? '';
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function normalizeUrl(value, baseUrl) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (/^(https?:)?\/\//i.test(s) || /^(data:|magnet:|ed2k:|thunder:)/i.test(s)) return s;
  // 搜索接口常把纯数字/短 token 当影片 id，不是相对路径。
  // 以前把 `7803970720192301` 解析成 `https://search.../780...`，详情必然 404。
  if (/^\d+$/.test(s) || /^[A-Za-z0-9_-]{1,64}$/.test(s)) return s;
  return baseUrl ? resolveUrl(baseUrl, s) : s;
}

function clean(s) {
  return String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export { pdfh, pdfa, cheerio };
