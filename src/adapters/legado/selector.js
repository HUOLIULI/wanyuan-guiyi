/**
 * 选择器层：Legado 默认语法、CSS（cheerio）、JSONPath、XPath（xmldom）。
 * 统一返回 ElementRef，交给规则引擎取值。
 *
 * Legado 默认语法示例：
 *   class.odd.0@tag.a@text    → 第 1 个 class 含 odd 的元素内，第一个 a 的文本
 *   id.content@html           → #content 的 innerHTML
 *   tag.div.2@children        → 第 3 个 div 的直接子元素
 *   @css:table.grid tr        → 显式 CSS
 */
import * as cheerio from 'cheerio';
import { JSONPath } from 'jsonpath-plus';
import { DOMParser } from '@xmldom/xmldom';
import xpath from 'xpath';
import { resolveUrl } from '../../core/text.js';

const ATTR_STEPS = /^(text|ownText|html|outerHtml|href|src|content|value|title|alt|data-[\w-]+)$/i;

export function loadHtml(html) {
  return cheerio.load(String(html || ''), { decodeEntities: false }, false);
}

/** 是否是 Legado 默认语法（非 CSS）。 */
export function isLegadoRule(rule) {
  return /^(class|id|tag|text|children)(\.|$)/.test(String(rule || '').trim());
}

/**
 * Legado 默认语法 → { selector, attr }。
 * 逐步转换，保留 legado 的“先取集合再取第 N 个”的语义。
 */
export function convertLegadoRule(rule) {
  const parts = String(rule || '')
    .split('@')
    .map((s) => s.trim())
    .filter(Boolean);
  let selector = '';
  let attr = '';
  parts.forEach((part, i) => {
    if (i === parts.length - 1 && ATTR_STEPS.test(part)) {
      attr = part;
      return;
    }
    if (/^children$/i.test(part)) {
      selector += ' > *';
      return;
    }
    let m;
    if ((m = /^class\.(.+?)(?:\.(-?\d+))?$/.exec(part))) {
      selector += ` .${cssEscape(m[1])}${indexSuffix(m[2])}`;
      return;
    }
    if ((m = /^id\.(.+?)(?:\.(-?\d+))?$/.exec(part))) {
      selector += ` #${cssEscape(m[1])}${indexSuffix(m[2])}`;
      return;
    }
    if ((m = /^tag\.(.+?)(?:\.(-?\d+))?$/.exec(part))) {
      selector += ` ${m[1]}${indexSuffix(m[2])}`;
      return;
    }
    if (/^text\./.test(part)) {
      // text.xxx：按文本过滤（cheerio 支持 :contains）
      selector += ` :contains("${part.slice(5)}")`;
      return;
    }
    // 无法识别时按 CSS 片段拼接，尽量不中断解析
    selector += ` ${part}`;
  });
  return { selector: selector.trim() || '*', attr };
}

function indexSuffix(idx) {
  if (idx === undefined) return '';
  const n = Number(idx);
  if (!Number.isFinite(n)) return '';
  return `:eq(${n < 0 ? n : n})`;
}

function cssEscape(v) {
  return String(v).replace(/[^\w\u4e00-\u9fa5-]/g, (c) => '\\' + c);
}

/** 拆分 CSS 规则末尾的 @attr / @text / @html 后缀。 */
export function splitAttr(rule) {
  const text = String(rule || '').trim();
  const m = /^(.*?)@(text|ownText|html|outerHtml|href|src|data-[\w-]+|[a-zA-Z_][\w-]*)$/.exec(text);
  if (m && m[1]) return { selector: m[1].trim(), attr: m[2] };
  return { selector: text, attr: '' };
}

export function queryCss($, rule, baseUrl = '') {
  const legado = isLegadoRule(rule);
  const parsed = legado ? convertLegadoRule(rule) : splitAttr(rule);
  const { selector, attr } = parsed;
  let nodes = [];
  try {
    nodes = $(selector).toArray();
  } catch {
    nodes = [];
  }
  return nodes.map((node) => ({ type: 'dom', node, $, attr, baseUrl }));
}

export function queryJson(data, path) {
  let json = data;
  if (typeof json === 'string') {
    const text = json.trim();
    try {
      json = JSON.parse(text);
    } catch {
      return [];
    }
  }
  let values = [];
  const p = String(path).trim();
  try {
    if (p.startsWith('$')) values = JSONPath({ path: p, json, wrap: true });
    else values = JSONPath({ path: '$.' + p.replace(/^\./, ''), json, wrap: true });
  } catch {
    values = [];
  }
  const out = [];
  for (const value of values) {
    if (value === undefined || value === null) continue;
    // 列表规则常写成 `$.data.list`：JSONPath 命中一个“对象数组”，
    // Legado 的语义是把它展开成多条记录，而不是一条“值是数组”的记录。
    if (Array.isArray(value) && value.length && value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
      for (const item of value) out.push({ type: 'json', value: item });
      continue;
    }
    out.push({ type: 'json', value });
  }
  return out;
}

/**
 * HTML → XML DOM。
 * 直接按 text/xml 解析真实网页十有八九失败（<meta>、<br> 这类空标签没闭合），
 * 先用 HTML 解析器容错，再序列化成 XHTML 交给 XPath，成功率才够用。
 */
export function parseXml(html) {
  const text = String(html || '');
  if (!text.trim()) return null;
  const parser = new DOMParser({ onError: () => {} });

  if (/^\s*<\?xml/i.test(text)) {
    try {
      return parser.parseFromString(text, 'text/xml');
    } catch {
      return null;
    }
  }

  try {
    // 文档模式解析（loadHtml 用的是片段模式，序列化不出完整 XHTML）
    const $ = cheerio.load(text);
    const normalized = $.xml();
    if (normalized && normalized.trim()) return parser.parseFromString(normalized, 'text/xml');
  } catch {
    /* 落到下面的兜底 */
  }
  try {
    return parser.parseFromString(text, 'text/xml');
  } catch {
    return null;
  }
}

export function queryXPath(doc, path, baseUrl = '') {
  const p = String(path || '').trim();
  if (!doc?.nodeType) return [];
  const out = [];
  const paths = p.split('||').map((s) => s.trim()).filter(Boolean);
  for (const one of paths) {
    try {
      const res = xpath.select(one, doc);
      const list = Array.isArray(res) ? res : [res];
      for (const node of list) out.push({ type: 'xpath', node, baseUrl });
    } catch {
      /* 单条 XPath 失败不影响其它备选 */
    }
  }
  return out;
}

export function refText(ref) {
  if (!ref) return '';
  if (ref.type === 'json') {
    const v = ref.value;
    if (v === null || v === undefined) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
  }
  if (ref.type === 'dom') {
    const $node = ref.$(ref.node);
    if (ref.attr === 'text') return $node.text().trim();
    if (ref.attr === 'ownText') return $node.clone().children().remove().end().text().trim();
    if (ref.attr === 'html') return $node.html() || '';
    if (ref.attr === 'outerHtml') return ref.$.html(ref.node) || '';
    if (ref.attr) {
      const raw = ($node.attr(ref.attr) || '').trim();
      return /^(href|src)$/i.test(ref.attr) ? resolveUrl(ref.baseUrl || '', raw) : raw;
    }
    return $node.text().trim();
  }
  if (ref.type === 'xpath') {
    const n = ref.node;
    if (typeof n === 'string' || typeof n === 'number' || typeof n === 'boolean') return String(n);
    if (n.nodeType === 2) return n.value || '';
    if (n.nodeType === 3 || n.nodeType === 4) return n.data || '';
    return (n.textContent || '').trim();
  }
  return String(ref.value ?? '');
}

export function refHtml(ref, baseUrl = '') {
  if (!ref) return '';
  if (ref.type === 'json') return typeof ref.value === 'string' ? ref.value : JSON.stringify(ref.value);
  if (ref.type === 'dom') {
    if (ref.attr === 'html') return ref.$(ref.node).html() || '';
    return ref.$.html(ref.node) || '';
  }
  if (ref.type === 'xpath') return ref.node?.toString?.() || refText(ref);
  return String(ref.value ?? '');
}

export function refAttr(ref, name, baseUrl = '') {
  if (!ref) return '';
  if (ref.type === 'dom') {
    const v = (ref.$(ref.node).attr(name) || '').trim();
    return /^(href|src)$/i.test(name) ? resolveUrl(baseUrl || ref.baseUrl || '', v) : v;
  }
  return refText({ ...ref, attr: name });
}

export function refKey(ref) {
  if (!ref) return '';
  if (ref.type === 'json') return typeof ref.value === 'object' ? JSON.stringify(ref.value) : String(ref.value);
  return refText(ref) + '|' + refHtml(ref);
}
