/**
 * drpy 脚本沙箱。
 *
 * 目标：同一套沙箱同时跑 drpy3（export default {meta,rule,home...}）
 * 与 drpy2（var rule={一级,二级,...} + $js.toString 钩子）。
 *
 * 关键兼容点：
 *  - drpy2 的 `request()` 是同步阻塞的，这里用 curl 子进程实现，返回值是字符串；
 *  - drpy3 的 `ctx.lib.net.request` 是异步的，走统一 HttpClient（带 Cookie/限速）；
 *  - `$js.toString(fn)` 把箭头函数还原成 `js:` 规则，执行时以 `input` 为入参上下文；
 *  - `pdfh/pdfa/pd/jsp`、`CryptoJS/md5/base64`、`dayjs` 等常用全局一并提供。
 */
import vm from 'node:vm';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as cheerio from 'cheerio';
import lodash from 'lodash';
import { pdfh, pdfa, jsonQuery, loadHtml, uaOf, MOBILE_UA, PC_UA } from './compat.js';
import { makeCryptoJs, md5, base64Encode, base64Decode } from '../../core/crypto-shim.js';
import { decodeBuffer } from '../../core/http.js';
import { resolveUrl } from '../../core/text.js';
import { AppError, ErrorCode } from '../../core/errors.js';

const DEFAULT_TIMEOUT = 15_000;

/** 同步 HTTP：drpy2 的 request() 语义。 */
export function curlSync(url, opts = {}) {
  const target = typeof url === 'object' && url ? url.url || url.href : url;
  if (!target) throw new Error('request: 缺少 URL');
  const o = typeof url === 'object' && url ? { ...url, ...opts } : opts;
  const timeout = Number(o.timeout) || DEFAULT_TIMEOUT;
  const headers = {};
  for (const [k, v] of Object.entries(o.headers || {})) headers[k] = String(v);
  if (!headers['User-Agent'] && !headers['user-agent']) headers['User-Agent'] = uaOf(o.ua, MOBILE_UA);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wanyuan-curl-'));
  const bodyFile = path.join(dir, 'body');
  const headFile = path.join(dir, 'head');
  const dataFile = path.join(dir, 'data');
  const args = ['-sS', '-L', '--compressed', '--max-time', String(Math.max(1, Math.ceil(timeout / 1000))), '-o', bodyFile, '-D', headFile, '-w', '%{http_code}'];
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);

  const method = String(o.method || (o.body !== undefined || o.data !== undefined ? 'POST' : 'GET')).toUpperCase();
  if (method !== 'GET') args.push('-X', method);
  if (o.body !== undefined || o.data !== undefined) {
    const payload = o.body ?? o.data;
    fs.writeFileSync(dataFile, typeof payload === 'string' ? payload : JSON.stringify(payload));
    args.push('--data-binary', `@${dataFile}`);
  }
  // curl 的 URL 必须在最后；之前漏了 target，所有同步 drpy2 请求都会报
  // “curl: no URL specified”，fetch/request 规则整批失效。
  args.push(target);
  try {
    const status = Number(execFileSync('curl', args, { timeout: timeout + 5_000 }).toString().trim().split(/\s+/).pop());
    const rawHead = fs.readFileSync(headFile, 'utf8');
    const blocks = rawHead.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//.test(b.trim()));
    const lastHead = blocks[blocks.length - 1] || '';
    const headerObj = {};
    for (const line of lastHead.split(/\r?\n/).slice(1)) {
      const idx = line.indexOf(':');
      if (idx > 0) headerObj[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    const buffer = fs.readFileSync(bodyFile);
    const text = decodeBuffer(buffer, headerObj['content-type'] || '');
    const result = {
      status,
      statusCode: status,
      ok: status >= 200 && status < 300,
      headers: headerObj,
      url: target,
      content: text,
      text,
      buffer,
      toString: () => text
    };
    if (status >= 400) {
      const err = new Error(`HTTP ${status}: ${target}`);
      err.status = status;
      err.response = result;
      throw err;
    }
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 极简 dayjs 子集：format/add/subtract/unix/valueOf/toDate。 */
export function makeDayjs(now = Date.now) {
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d, tpl) => {
    const map = {
      YYYY: d.getFullYear(),
      MM: pad(d.getMonth() + 1),
      M: d.getMonth() + 1,
      DD: pad(d.getDate()),
      D: d.getDate(),
      HH: pad(d.getHours()),
      H: d.getHours(),
      mm: pad(d.getMinutes()),
      ss: pad(d.getSeconds())
    };
    return String(tpl || 'YYYY-MM-DD HH:mm:ss').replace(/YYYY|MM|DD|HH|mm|ss|M|D|H/g, (k) => map[k]);
  };
  function dayjs(input) {
    const d = input instanceof Date ? new Date(input) : input ? new Date(input) : new Date(now());
    const api = {
      format: (tpl) => fmt(d, tpl),
      add: (n, unit) => {
        const x = new Date(d);
        if (/day/i.test(unit)) x.setDate(x.getDate() + n);
        else if (/month/i.test(unit)) x.setMonth(x.getMonth() + n);
        else if (/year/i.test(unit)) x.setFullYear(x.getFullYear() + n);
        else x.setSeconds(x.getSeconds() + n);
        return dayjs(x);
      },
      subtract: (n, unit) => api.add(-n, unit),
      unix: () => Math.floor(d.getTime() / 1000),
      valueOf: () => d.getTime(),
      toDate: () => d
    };
    return api;
  }
  dayjs.unix = (s) => dayjs(new Date(Number(s) * 1000));
  return dayjs;
}

/**
 * 创建沙箱。
 * @param {object} opts
 * @param {string} opts.code 源脚本
 * @param {'drpy2'|'drpy3'} opts.kind
 * @param {object} opts.adapter 适配器（提供 client / logger / id）
 */
export function createSandbox({ code, kind, adapter }) {
  const logger = adapter.logger;
  const AsyncClient = adapter.client;
  const sourceHeaders = { ...(adapter.source.headers || adapter.rule?.headers || {}) };
  const fetchParams = { headers: { ...sourceHeaders } };
  const store = new Map();

  const logFn = (...args) => logger?.debug('drpy', { source: adapter.id, msg: args.map(stringify).join(' ') });

  /** 异步请求（drpy3 / 宿主内部使用）。 */
  const reqAsync = async (input, opts = {}) => {
    const url = typeof input === 'object' && input ? input.url : input;
    const merged = typeof input === 'object' && input ? { ...input, ...opts } : opts;
    const headers = {};
    for (const [k, v] of Object.entries({ ...fetchParams.headers, ...(merged.headers || {}) })) headers[k] = uaOf(v);
    const method = String(merged.method || (merged.body !== undefined ? 'POST' : 'GET')).toUpperCase();
    const res = await AsyncClient.request(resolveUrl(adapter.host || '', url), {
      method,
      headers,
      body: merged.body ?? merged.data,
      timeout: Number(merged.timeout) || adapter.source.timeout || DEFAULT_TIMEOUT,
      responseType: merged.responseType || 'text'
    });
    return {
      status: res.status,
      statusCode: res.status,
      ok: res.ok,
      headers: res.headers,
      url: res.url,
      content: res.text,
      text: res.text,
      data: res.data,
      json: () => JSON.parse(res.text),
      toString: () => res.text
    };
  };

  /** 同步请求（drpy2 `request` 语义）：返回字符串。 */
  const requestSync = (input, opts, redirect) => {
    const merged = typeof opts === 'object' && opts ? { ...opts } : {};
    const headers = { ...fetchParams.headers, ...(merged.headers || {}) };
    // drpy2 脚本大量直接 `fetch('/dy/xxx.html')`；同步请求也必须按 HOST 补全，
    // 否则 curl 收到相对路径直接报 bad/illegal URL。
    const raw = typeof input === 'object' && input ? (input.url || input.href) : input;
    const target = resolveUrl(adapter.host || '', raw);
    const res = curlSync(target, { ...merged, headers });
    return res.content;
  };

  const evalJs = (jsCode, vars = {}) => {
    const src = String(jsCode).replace(/^\s*js:/, '');
    const ctx = adapter.ctxObject;
    Object.assign(ctx, {
      input: vars.input,
      html: vars.input,
      baseUrl: vars.baseUrl || adapter.host || '',
      MY_URL: vars.baseUrl || adapter.host || '',
      VOD: {},
      ...vars.extra
    });
    const trimmed = src.trim();
    const expr = /^(async\s*)?(\(|function\b)/.test(trimmed) ? `(${trimmed})()` : trimmed;
    const script = new vm.Script(`(function(){\n${wrapStatements(trimmed)}\n})()`, { filename: `${adapter.id}.js` });
    return script.runInContext(ctx, { timeout: 20_000 });
  };

  const helpers = {
    pdfh,
    pdfa,
    pd: (html, ruleStr) => {
      if (String(ruleStr).includes(';')) {
        const out = { list: [] };
        String(ruleStr)
          .split(';')
          .filter(Boolean)
          .forEach((f, i) => (out[i] = pdfh(html, f)));
        return out;
      }
      return pdfh(html, ruleStr);
    },
    jsp: { pdfh, pdfa, pd: (html, ruleStr) => pdfh(html, ruleStr), jsp: jsonQuery },
    jsonQuery,
    request: requestSync,
    http: requestSync,
    get: (u, o) => requestSync(u, { ...o, method: 'GET' }),
    post: (u, b, o) => requestSync(u, { ...o, method: 'POST', body: b }),
    req: reqAsync,
    // drpy2 的 fetch 是同步的：`let html = fetch(input)` 之后立刻 pdfa。
    // 以前映射到 async reqAsync，脚本拿到 Promise，整条规则必然空。
    fetch: (u, o = {}) =>
      requestSync(u, {
        ...o,
        method: o.method || (o.body !== undefined ? 'POST' : 'GET')
      }),
    md5,
    base64Encode,
    base64Decode,
    base64: { encode: base64Encode, decode: base64Decode },
    // TVBox/drpy 源常用 encodeUrl/decodeUrl 处理筛选串与会话。
    // 以前没有注入，优酷这类源一进分类就 `encodeUrl is not defined`。
    encodeUrl: encodeURIComponent,
    decodeUrl: decodeURIComponent,
    urlencode: encodeURIComponent,
    urldecode: decodeURIComponent,
    CryptoJS: makeCryptoJs(),
    // TVBox 的 cat.js 导出名是 Crypto（不是 CryptoJS），脚本会
    // `import {Crypto} from 'assets://js/lib/cat.js'`，import 被去掉后
    // 必须由沙箱补上同名对象。
    Crypto: makeCryptoJs(),
    dayjs: makeDayjs(),
    // TVBox JS spider 常直接拿 lodash 的 `_` 做 map/find/random；
    // 以前没注入，源第一轮就 `_ is not defined`，整条源被判死。
    _: lodash,
    lodash,
    MOBILE_UA,
    PC_UA,
    print: logFn,
    log: logFn,
    cache: {
      get: (k) => store.get(k),
      set: (k, v) => store.set(k, v),
      delete: (k) => store.delete(k)
    },
    // TVBox JS spider 的本地存储：`await local.get('cache', key)` /
    // `await local.set('cache', key, value)`。以前没有这个全局，布布、火云
    // 这类源刚进首页就 `local is not defined`。
    local: {
      async get(ns, key) {
        return store.get(`${ns || 'default'}:${key}`);
      },
      async set(ns, key, value) {
        store.set(`${ns || 'default'}:${key}`, value);
        return true;
      },
      async delete(ns, key) {
        return store.delete(`${ns || 'default'}:${key}`);
      },
      async getItem(key) {
        return store.get(key);
      },
      async setItem(key, value) {
        store.set(key, value);
        return true;
      },
      async removeItem(key) {
        return store.delete(key);
      },
      async clear() {
        store.clear();
      }
    },
    setResult(value) {
      sandbox.__result = value;
    },
    // drpy2 常用全局；缺省时很多老源会在 init/category 直接抛 ReferenceError。
    MY_PAGE: 1,
    MY_CATE: '',
    MY_FL: '',
    KEY: '',
    wd: '',
    // drpy2 的“模板”写法会在脚本顶层直接赋值：muban.vfed.二级.title = ...
    // 以前给的是普通 {}，脚本第一行就 TypeError，整条源还没跑就死了。
    // 这里用自动建层的对象，既保留普通读写，又不用为每个模板名硬编码。
    muban: autoObject(),
    $js: {
      toString(fn) {
        try {
          return 'js:' + fn.toString();
        } catch {
          return 'js:';
        }
      }
    },
    fetch_params: fetchParams,
    _nodeCrypto: crypto,
    console: {
      log: logFn,
      info: logFn,
      warn: logFn,
      error: logFn,
      debug: logFn
    }
  };

  const sandbox = {
    ...helpers,
    HOST: adapter.host || '',
    MY_URL: adapter.host || '',
    module: { exports: {} },
    exports: {},
    Buffer,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    // drpy 壳子里有全局 stringify；Node 沙箱没有，酷酷等源在二级/分类里直接用会 ReferenceError。
    // 只补这个纯函数，不把宿主对象漏进沙箱。
    stringify,
    jsonify: (v) => JSON.parse(JSON.stringify(v)),
    process: { env: {}, platform: process.platform },
    require: (name) => {
      if (name === 'crypto') return crypto;
      if (name === 'url') return { URL, URLSearchParams };
      if (name === 'buffer') return { Buffer };
      throw new Error(`沙箱不支持 require('${name}')`);
    }
  };
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox, { name: `drpy:${adapter.id}` });
  adapter.ctxObject = ctx;

  let exportsObj = {};
  let ruleObj = null;

  function init() {
    if (kind === 'drpy3' || /export\s+default/.test(code)) {
      const transformed = transformEsm(code);
      new vm.Script(transformed, { filename: `${adapter.id}.dr3.js` }).runInContext(ctx, { timeout: 20_000 });
      exportsObj = ctx.module.exports?.default || ctx.module.exports || {};
      ruleObj = exportsObj.rule || ruleObjFromMeta(exportsObj.meta) || {};
    } else {
      new vm.Script(String(code), { filename: `${adapter.id}.dr2.js` }).runInContext(ctx, { timeout: 20_000 });
      ruleObj = ruleObjFromMeta(ctx.meta) || ctx.rule || {};
    }
    return { exports: exportsObj, rule: ruleObj };
  }

  function ruleObjFromMeta(meta) {
    if (!meta || typeof meta !== 'object') return null;
    // dr3 极简形态：meta 里直接放 class_name/class_url 等声明字段
    return meta.rule || (meta.class_name || meta.class_url ? meta : null);
  }

  /** 执行 `js:` 规则或函数型钩子。 */
  async function runHook(fnOrCode, input, extra = {}) {
    if (typeof fnOrCode === 'function') {
      return await fnOrCode(input, extra);
    }
    sandbox.__result = undefined;
    // drpy2 的 `一级/搜索` 常写成 `VODS = ...`，`二级` 写成 `VOD = {...}`，
    // 只有 setResult 的源才用 __result。每轮先清空，避免上一页的结果串到下一页。
    try {
      ctx.__result = undefined;
      ctx.VODS = undefined;
      ctx.VOD = undefined;
    } catch {
      /* vm 上下文异常时照常执行 */
    }
    const src = String(fnOrCode || '').replace(/^\s*js:/, '').trim();
    if (!src) return undefined;
    const arrow = /^(async\s*)?(\(|function\b)/.test(src);
    if (arrow) {
      // 函数源码：注入 input 后调用
      const script = new vm.Script(`(${src})`, { filename: `${adapter.id}.hook.js` });
      const fn = script.runInContext(ctx, { timeout: 20_000 });
      Object.assign(ctx, { input, html: input, ...extra });
      const result = await fn(input, extra);
      return result === undefined ? hookResult() : result;
    }
    // 语句块：提供 input 变量后执行
    const script = new vm.Script(`(function(){\n${wrapStatements(src)}\n})()`, { filename: `${adapter.id}.rule.js` });
    Object.assign(ctx, { input, html: input, ...extra });
    const result = script.runInContext(ctx, { timeout: 20_000 });
    return result === undefined ? hookResult() : result;
  }

  function hookResult() {
    if (sandbox.__result !== undefined) return sandbox.__result;
    if (ctx.__result !== undefined) return ctx.__result;
    if (ctx.VODS !== undefined) return ctx.VODS;
    if (ctx.VOD !== undefined) return ctx.VOD;
    return undefined;
  }

  function buildCtx({ rule, page = 1, filter = {}, extend = {}, key = '', classId = '' } = {}) {
    // 同步更新 vm 全局，兼容直接引用 MY_CATE / MY_PAGE / KEY 的老 drpy2 源。
    ctx.MY_CATE = classId;
    ctx.MY_PAGE = page;
    ctx.KEY = key;
    ctx.wd = key;
    const ctxObj = {
      rule,
      pg: page,
      page,
      key,
      wd: key,
      filter,
      extend,
      HOST: adapter.host,
      MY_URL: adapter.host,
      MY_CATE: classId,
      MY_PAGE: page,
      req: reqAsync,
      request: reqAsync,
      get: (u, o) => reqAsync(u, { ...o, method: 'GET' }),
      post: (u, b, o) => reqAsync(u, { ...o, method: 'POST', body: b }),
      pdfh,
      pdfa,
      pd: helpers.pd,
      jsp: helpers.jsp,
      md5,
      base64: helpers.base64,
      encodeUrl: helpers.encodeUrl,
      decodeUrl: helpers.decodeUrl,
      urlencode: helpers.urlencode,
      urldecode: helpers.urldecode,
      CryptoJS: helpers.CryptoJS,
      dayjs: helpers.dayjs,
      fetchParams,
      headers: fetchParams.headers,
      log: logFn,
      print: logFn,
      cache: helpers.cache,
      store: helpers.cache,
      all: (list) => Promise.all(list),
      batch: (list) => Promise.all(list),
      lib: {
        net: { request: reqAsync, req: reqAsync, get: (u, o) => reqAsync(u, { ...o }), post: (u, b, o) => reqAsync(u, { ...o, method: 'POST', body: b }) },
        html: { parse: loadHtml, pdfh, pdfa },
        wasm: { load: async () => { throw new Error('沙箱不支持 wasm'); } }
      },
      getProxyUrl: (u) => u,
      capabilities: () => ({ proxy: true, wasm: false })
    };
    // drpy2 常用 setResult 回传结果；适配层统一从 __result 取回。
    ctxObj.__result = undefined;
    ctxObj.setResult = (value) => { ctxObj.__result = value; };
    return ctxObj;
  }

  return {
    ctx,
    sandbox,
    init,
    evalJs,
    runHook,
    buildCtx,
    get rule() {
      return ruleObj;
    },
    get exports() {
      return exportsObj;
    },
    fetchParams
  };
}

function wrapStatements(src) {
  // 纯表达式（常见于 js: 一行式规则）自动 return
  if (/^[\w$.\[\]'"]+\s*(\(|\[|\.)/.test(src) && !/;|\n/.test(src)) return `return (${src});`;
  return src;
}

/** ESM → 可在 vm 里跑的脚本：支持 default 导出、命名导出和 export {} 列表。 */
export function transformEsm(code) {
  let out = String(code);
  const named = new Map();
  out = out.replace(/^\s*import\s+[^;]+;?\s*$/gm, '');
  out = out.replace(/export\s+default\s+/g, 'module.exports.default = ');
  out = out.replace(
    /export\s+(async\s+function|function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g,
    (_, kind, name) => {
      named.set(name, name);
      return `${kind} ${name}`;
    }
  );
  out = out.replace(/export\s*\{([^}]*)\}\s*;?/g, (_, body) => {
    for (const part of String(body).split(',')) {
      const [local, exported] = part.trim().split(/\s+as\s+/);
      if (!local) continue;
      named.set(exported || local, local);
    }
    return '';
  });
  if (named.size) {
    const assigns = [...named].map(([exp, local]) => `module.exports[${JSON.stringify(exp)}] = ${local};`);
    out += `\n${assigns.join('\n')}\n`;
  }
  return out;
}

/** 自动建层的普通对象：只给 drpy2 的 muban 模板用。 */
function autoObject() {
  const target = {};
  return new Proxy(target, {
    get(obj, key) {
      if (key === 'then' || key === 'toJSON' || key === Symbol.toPrimitive || key === Symbol.iterator) return undefined;
      if (!(key in obj)) obj[key] = autoObject();
      return obj[key];
    },
    set(obj, key, value) {
      obj[key] = value;
      return true;
    }
  });
}

function stringify(v) {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** 供适配器兜底：把 URL 里常见的 `$$` 占位替换掉。 */
export function fillUrl(tpl, vars = {}) {
  let out = String(tpl || '');
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{${k}}`, String(v ?? '')).replaceAll(`{{${k}}}`, String(v ?? ''));
  }
  return out;
}

export { cheerio, AppError, ErrorCode };
