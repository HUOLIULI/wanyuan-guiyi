/** drpy 沙箱公共能力：网络、选择器、编码、CryptoJS。 */
import * as cheerio from 'cheerio';
import { JSONPath } from 'jsonpath-plus';
import { makeCryptoJs, md5, base64Encode, base64Decode } from '../../core/crypto-shim.js';
import { resolveUrl } from '../../core/text.js';

export const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';
export const PC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

export function uaOf(value, fallback = MOBILE_UA) {
  if (!value) return fallback;
  if (/^MOBILE_UA$/i.test(value)) return MOBILE_UA;
  if (/^PC_UA$/i.test(value)) return PC_UA;
  return String(value);
}

export function loadHtml(html) {
  return cheerio.load(String(html || ''), { decodeEntities: false }, false);
}

/** pdfh(html, 'selector&&attr') / pdfh(html, 'selector Text') */
export function pdfh(html, rule = '') {
  const arr = pdfa(html, rule);
  return arr.length ? arr[0] : '';
}

export function pdfa(html, rule = '') {
  const $ = loadHtml(html);
  const seg = String(rule).split('&&');
  const selector = seg[0].trim();
  const attr = (seg[1] || '').trim();
  let nodes = [];
  try {
    nodes = $(selector).toArray();
  } catch {
    nodes = [];
  }
  // drpy 的 pdfa 在不写 && 属性时返回“节点本身”的 HTML，脚本才能继续
  // 用正则抠 href/title（夸克影院、大量老 drpy 源都这么写）。只回文本会让
  // 这些源明明抓到 20 个 li，却解析出 0 条。
  return nodes.map((n) => (attr ? nodeValue($, n, attr) : $.html(n) || ''));
}

export function nodeValue($, node, attr = '') {
  const a = String(attr || '').trim();
  if (!a || /^(Text|text|TextNode)$/.test(a)) return $(node).text().trim();
  if (/^(Html|html|innerHtml)$/.test(a)) return $(node).html() || '';
  if (/^(outerHtml|OuterHtml)$/.test(a)) return $.html(node) || '';
  if (node?.name === 'img' && (a === 'src' || a === 'data-src')) {
    return ($(node).attr('data-src') || $(node).attr('data-original') || $(node).attr('src') || '').trim();
  }
  return ($(node).attr(a) || '').trim();
}

export function jsonQuery(data, path) {
  let json = data;
  if (typeof json === 'string') {
    try {
      json = JSON.parse(json);
    } catch {
      return [];
    }
  }
  try {
    return JSONPath({ path: path.startsWith('$') ? path : '$.' + path, json, wrap: true });
  } catch {
    return [];
  }
}

/** 生成 drpy3 的 ctx 对象。 */
export function createDrpy3Context({ adapter, page = 1, key = '', filter = {}, rule = {} }) {
  const client = adapter.client;
  const sourceHeaders = adapter.source.headers || {};
  const fetchParams = { headers: { ...sourceHeaders } };

  const request = async (url, opts = {}) => {
    const headers = { ...fetchParams.headers, ...(opts.headers || {}) };
    const clean = {};
    for (const [k, v] of Object.entries(headers)) clean[k] = uaOf(v);
    const method = (opts.method || 'GET').toUpperCase();
    const res = await client.request(resolveUrl(adapter.src?.host || '', url), {
      method,
      headers: clean,
      body: opts.body ?? opts.data,
      timeout: opts.timeout || adapter.source.timeout || 12_000
    });
    const out = {
      content: res.text,
      text: res.text,
      statusCode: res.status,
      status: res.status,
      headers: res.headers,
      url: res.url,
      toString: () => res.text
    };
    return out;
  };

  const cache = new Map();
  const store = new Map();
  const ctx = {
    req: request,
    request,
    get: (url, opts) => request(url, { ...opts, method: 'GET' }),
    post: (url, body, opts) => request(url, { ...opts, method: 'POST', body }),
    pdfh,
    pdfa,
    pd: (html, ruleStr) => {
      const out = { list: [] };
      const fields = String(ruleStr).split(';').filter(Boolean);
      fields.forEach((f, i) => {
        out[i] = pdfh(html, f);
      });
      return out;
    },
    md: md5,
    md5,
    jp: (data, path) => jsonQuery(data, path),
    jsonpath: (data, path) => jsonQuery(data, path),
    base64: { encode: base64Encode, decode: base64Decode },
    aesX: (text, key) => makeCryptoJs().AES.encrypt(text, key).toString(),
    headers: { ...sourceHeaders },
    fetchParams,
    rule,
    pg: page,
    filter,
    log: (...args) => adapter.logger?.info('drpy', { source: adapter.id, msg: args.map(String).join(' ') }),
    cache: {
      get: (k) => cache.get(k),
      set: (k, v) => cache.set(k, v),
      delete: (k) => cache.delete(k)
    },
    store: {
      get: (k) => store.get(k),
      set: (k, v) => store.set(k, v)
    },
    capabilities: () => ({ proxy: true, wasm: false, download: false }),
    getProxyUrl: () => '',
    batchFetch: async (urls) => Promise.all(urls.map((u) => request(u))),
    batch: async (urls) => Promise.all(urls.map((u) => request(u))),
    all: (promises) => Promise.all(promises),
    download: async () => {
      throw new Error('drpy 沙箱不支持 download');
    },
    lib: {
      net: { request, req: request, get: ctxGet, post: ctxPost },
      html: { parse: loadHtml, pdfh, pdfa },
      wasm: {
        load: async () => {
          throw new Error('drpy 沙箱不支持 wasm');
        }
      }
    }
  };
  function ctxGet(url, opts) {
    return request(url, { ...opts, method: 'GET' });
  }
  function ctxPost(url, body, opts) {
    return request(url, { ...opts, method: 'POST', body });
  }
  return { ctx, fetchParams };
}

/** drpy 脚本可用的全局对象。 */
export function drpyGlobals({ adapter, ctx }) {
  const jsp = { pdfh, pdfa, pd: ctx.pd };
  return {
    pdfh,
    pdfa,
    pd: ctx.pd,
    jsp,
    request: (url, opts) => ctx.req(url, opts),
    http: (url, opts) => ctx.req(url, opts),
    fetch: (url, opts) => ctx.req(url, opts),
    md5,
    base64Encode,
    base64Decode,
    CryptoJS: makeCryptoJs(),
    MOBILE_UA,
    PC_UA,
    HOST: adapter.src?.host || '',
    fetch_params: ctx.fetchParams,
    console: {
      log: (...a) => adapter.logger?.debug('drpy', { source: adapter.id, msg: a.map(String).join(' ') }),
      error: (...a) => adapter.logger?.warn('drpy', { source: adapter.id, msg: a.map(String).join(' ') })
    }
  };
}

/** 解析 @header({...}) 注释元信息。 */
export function parseHeaderMeta(code) {
  const m = /@header\s*\(\s*(\{[\s\S]*?\})\s*\)/.exec(String(code || ''));
  if (!m) return {};
  try {
    // 允许单引号/无引号 key 的宽松 JSON
    const jsonish = m[1]
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
      .replace(/'/g, '"');
    return JSON.parse(jsonish);
  } catch {
    return {};
  }
}
