/**
 * JX 解析规则运行时。
 *
 * drpy-node 的 `jx/*.js` 约定是：顶层声明 `const jx = {type, ext, header, url?}`，
 * 再导出一个 `async function lazy(input, params)`。它不像普通 drpy 源那样有
 * home/category/detail，只做一件事——把「需要解析的播放页」换成「能播的地址」。
 *
 * 这里不复制 drpy-node 的整套 libs，而是提供同一组最小全局能力：
 *   $.require('./_lib.request.js') / requestJson / request / req / pjfh / pdfh
 *   jx / lazy / log / MOBILE_UA / PC_UA / batchExecute / getParsesDict
 * 规则文件可以原样放进来；规则返回字符串、redirect://、对象都按 drpy-node 语义处理。
 *
 * 安全边界：脚本本身是用户配置的代码，和导入 drpy 源同级；网络默认拒绝内网地址，
 * 只有显式打开 allowPrivate 才允许访问局域网（自建解析服务会用到）。
 */
import vm from 'node:vm';
import { JSONPath } from 'jsonpath-plus';
import { HttpClient } from '../core/http.js';
import { assertPublicUrl } from '../core/http.js';
import { resolveUrl } from '../core/text.js';
import { pdfh, pdfa, jsonQuery, MOBILE_UA, PC_UA } from '../adapters/drpy/compat.js';
import { makeCryptoJs, md5, base64Encode, base64Decode } from '../core/crypto-shim.js';

const INIT_TIMEOUT = 5_000;
const DEFAULT_PARSE_TIMEOUT = 12_000;

export class JxRuntime {
  constructor({ logger = null, allowPrivate = false, timeout = DEFAULT_PARSE_TIMEOUT, parseList = () => [] } = {}) {
    this.logger = logger;
    this.allowPrivate = Boolean(allowPrivate);
    this.timeout = Math.max(1_000, Number(timeout) || DEFAULT_PARSE_TIMEOUT);
    this.parseList = parseList;
    this.client = new HttpClient({
      logger,
      sourceId: 'jx',
      timeout: Math.min(this.timeout, 15_000),
      retry: 0,
      maxBytes: 4 * 1024 * 1024
    });
  }

  /**
   * 载入并初始化一段 JX 代码。
   * @returns {{meta: object, lazy: Function|null, context: object}}
   */
  inspect(code, name = 'jx') {
    const ctx = this.#createContext(name);
    const source = String(code || '');
    // 顶层 const/let 不会挂到 vm context 上；用一层函数包住，显式把 jx / lazy 暴露出来。
    const wrapped = [
      '(function () {',
      source,
      '\n;globalThis.__jx = typeof jx !== "undefined" ? jx : null;',
      'globalThis.__lazy = typeof lazy !== "undefined" ? lazy : null;',
      '})();'
    ].join('\n');
    const script = new vm.Script(wrapped, { filename: `jx:${name}.js` });
    script.runInContext(ctx, { timeout: INIT_TIMEOUT });
    // 兼容 `.cjs`：module.exports = { jx, lazy } / module.exports = lazy
    const exported = ctx.module?.exports;
    const meta = normalizeMeta(ctx.__jx || exported?.jx || (exported && typeof exported === 'object' && exported.type !== undefined ? exported : null));
    const lazy = typeof ctx.__lazy === 'function'
      ? ctx.__lazy
      : typeof exported?.lazy === 'function'
        ? exported.lazy
        : typeof exported === 'function' ? exported : null;
    return { meta, lazy, context: ctx };
  }

  async parse(rule, input, params = {}) {
    const target = String(input || '').trim();
    if (!target) throw new Error('缺少 url');
    if (!/^https?:\/\//i.test(target)) throw new Error('url 只支持 http/https');
    if (!this.allowPrivate) await assertPublicUrl(target);

    // 纯 JSON 规则：type 0 = 跳网页解析，type 1 = 请求 JSON 接口，type 3 = 多接口顺序试。
    if (rule.kind === 'json') return this.#parseJsonRule(rule, target, params);

    if (!rule.lazy) {
      // 兼容只写了 jx.url 的规则：直接按 web 解析拼跳转地址。
      if (rule.meta?.url) return { redirect: appendTarget(rule.meta.url, target), url: appendTarget(rule.meta.url, target) };
      throw new Error(`解析规则 ${rule.name} 没有 lazy()`);
    }

    const result = await withTimeout(
      Promise.resolve(rule.lazy(target, { ...params, url: target })),
      this.timeout,
      `解析规则 ${rule.name} 超时`
    );
    return normalizeResult(result, target);
  }

  async #parseJsonRule(rule, target, params) {
    if (Number(rule.meta?.type) === 0) {
      const base = String(rule.meta.url || '');
      if (!base) throw new Error(`解析规则 ${rule.name} 没有 url`);
      const url = appendTarget(base, target);
      return { code: 200, url, redirect: url };
    }
    const urls = [rule.meta?.url, ...(Array.isArray(rule.meta?.urls) ? rule.meta.urls : [])].filter(Boolean);
    if (!urls.length) throw new Error(`解析规则 ${rule.name} 没有 url`);
    const errors = [];
    for (const base of urls) {
      try {
        const endpoint = appendTarget(base, target);
        const res = await this.client.get(endpoint, {
          headers: rule.meta?.header || {},
          timeout: this.timeout,
          allowPrivate: this.allowPrivate
        });
        const json = parseJsonLoose(res.text);
        const picked = readJsonPath(json, rule.meta?.jsonPath || '$.url');
        const url = String(picked || json?.url || '').trim();
        if (!url || url === target) throw new Error('接口没有返回有效 url');
        return normalizeResult({ url, data: json }, target);
      } catch (err) {
        errors.push(err?.message || String(err));
      }
    }
    throw new Error(`解析失败：${errors.join('；')}`);
  }

  #createContext(name) {
    const runtime = this;
    const request = async (input, opts = {}) => {
      const url = typeof input === 'object' && input ? input.url : input;
      const merged = typeof input === 'object' && input ? { ...input, ...opts } : opts || {};
      const headers = { ...(merged.headers || {}) };
      for (const [k, v] of Object.entries(headers)) headers[k] = /^MOBILE_UA$/i.test(v) ? MOBILE_UA : /^PC_UA$/i.test(v) ? PC_UA : v;
      const method = String(merged.method || (merged.body !== undefined ? 'POST' : 'GET')).toUpperCase();
      const res = await runtime.client.request(resolveUrl(String(merged.baseUrl || ''), url), {
        method,
        headers,
        body: merged.body ?? merged.data,
        timeout: Number(merged.timeout) || runtime.timeout,
        responseType: 'text',
        allowPrivate: runtime.allowPrivate
      });
      return {
        status: res.status,
        statusCode: res.status,
        ok: res.ok,
        headers: res.headers,
        url: res.url,
        content: res.text,
        text: res.text,
        data: res.text,
        json: () => parseJsonLoose(res.text),
        toString: () => res.text
      };
    };
    const requestText = async (input, opts) => (await request(input, opts)).text;
    const requestJson = async (input, opts) => parseJsonLoose((await request(input, opts)).text);
    const responseData = (res) => {
      try {
        return parseJsonLoose(res.text);
      } catch {
        return res.text;
      }
    };
    const withBody = (body) => {
      if (body === undefined || body === null || typeof body === 'string' || Buffer.isBuffer(body)) return body;
      return JSON.stringify(body);
    };
    // drpy 规则里常见的 `_lib.request.js` 导出（虾米.js 用 getHtml）。
    const getHtml = async (input, opts = {}) => {
      const merged = { ...(opts || {}) };
      if (merged.method === undefined && merged.data !== undefined) merged.method = 'POST';
      const res = await request(input, { ...merged, body: withBody(merged.body ?? merged.data) });
      return { ...res, data: responseData(res) };
    };
    const getJson = async (input, opts = {}) => responseData(await getHtml(input, opts));
    // axios 兼容：爱奇艺.cjs 直接 axios.post(url, postData, {headers})。
    const axiosRequest = async (config = {}) => {
      const { data, body, ...rest } = config;
      const res = await request(config.url, { ...rest, method: config.method || (data !== undefined ? 'POST' : 'GET'), body: withBody(body ?? data) });
      return {
        data: responseData(res),
        status: res.status,
        statusText: '',
        headers: res.headers,
        config
      };
    };
    const axios = {
      request: axiosRequest,
      get: (url, config = {}) => axiosRequest({ ...config, url, method: 'GET' }),
      post: (url, data, config = {}) => axiosRequest({ ...config, url, method: 'POST', data }),
      put: (url, data, config = {}) => axiosRequest({ ...config, url, method: 'PUT', data })
    };
    // qs 兼容：只覆盖 JX 规则常见的扁平对象 / URLSearchParams 场景。
    const qs = {
      stringify: (obj = {}) => {
        const sp = new URLSearchParams();
        for (const [k, v] of Object.entries(obj || {})) {
          if (v === undefined || v === null) continue;
          if (Array.isArray(v)) for (const x of v) sp.append(k, String(x));
          else sp.append(k, String(v));
        }
        return sp.toString();
      },
      parse: (text = '') => {
        const out = {};
        for (const [k, v] of new URLSearchParams(String(text))) out[k] = v;
        return out;
      }
    };
    const randomUa = {
      generateUa: () => MOBILE_UA,
      random: () => MOBILE_UA
    };

    const requireLocal = (spec) => {
      const s = String(spec || '');
      if (/_lib[\\/.]request/i.test(s)) {
        return { request, requestJson, requestText, req: request, get: request, post: request, getHtml, getJson };
      }
      if (/_lib[\\/.]random/i.test(s)) {
        return { getRandomFromList, shuffleArray };
      }
      if (/_lib[\\/.]json/i.test(s)) {
        return { pjfh: jsonPathValue, jsonQuery };
      }
      throw new Error(`JX 沙箱不支持 require('${s}')`);
    };

    const batchExecute = async (tasks = [], listener = {}, concurrency = 3) => {
      const rows = Array.isArray(tasks) ? tasks : [];
      const out = new Array(rows.length);
      let cursor = 0;
      let stopped = false;
      const worker = async () => {
        while (!stopped) {
          const index = cursor++;
          if (index >= rows.length) return;
          const task = rows[index] || {};
          try {
            const result = await task.func?.(task.param);
            out[index] = result;
            const verdict = listener?.func?.(task.param, task.id, null, result);
            if (verdict === 'break' || listener?.param?.stopOnFirst === true && result) stopped = true;
          } catch (err) {
            listener?.func?.(task.param, task.id, err, null);
          }
        }
      };
      const n = Math.max(1, Math.min(rows.length || 1, Number(concurrency) || 1));
      await Promise.all(Array.from({ length: n }, worker));
      return out.filter((v) => v !== undefined);
    };

    const sandbox = {
      $: { require: requireLocal },
      require: requireLocal,
      request,
      requestJson,
      requestText,
      req: request,
      fetch: request,
      get: request,
      post: request,
      getHtml,
      getJson,
      axios,
      qs,
      randomUa,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Number(ms) || 0)),
      urljoin: (base, target) => resolveUrl(String(base || ''), String(target || '')),
      pjfh: jsonPathValue,
      jsonQuery,
      jsonpath: jsonQuery,
      pdfh,
      pdfa,
      pd: (html, rule) => pdfh(html, rule),
      batchExecute,
      getParsesDict: () => runtime.parseList().map((x) => ({ ...x })),
      getRandomFromList,
      shuffleArray,
      log: (...args) => runtime.logger?.debug?.('jx', { rule: name, msg: args.map(stringify).join(' ') }),
      print: (...args) => runtime.logger?.debug?.('jx', { rule: name, msg: args.map(stringify).join(' ') }),
      console: {
        log: (...args) => runtime.logger?.debug?.('jx', { rule: name, msg: args.map(stringify).join(' ') }),
        warn: (...args) => runtime.logger?.warn?.('jx', { rule: name, msg: args.map(stringify).join(' ') }),
        error: (...args) => runtime.logger?.warn?.('jx', { rule: name, msg: args.map(stringify).join(' ') })
      },
      MOBILE_UA,
      PC_UA,
      CryptoJS: makeCryptoJs(),
      md5,
      base64Encode,
      base64Decode,
      base64: { encode: base64Encode, decode: base64Decode },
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
      module: { exports: {} },
      exports: {},
      process: { env: {}, platform: process.platform },
      __jx: null,
      __lazy: null
    };
    sandbox.globalThis = sandbox;
    return vm.createContext(sandbox, { name: `jx:${name}` });
  }
}

function normalizeMeta(raw) {
  const meta = raw && typeof raw === 'object' ? { ...raw } : {};
  return {
    ...meta,
    type: Number.isFinite(Number(meta.type)) ? Number(meta.type) : 1,
    url: typeof meta.url === 'string' ? meta.url : '',
    urls: Array.isArray(meta.urls) ? meta.urls.filter((x) => typeof x === 'string') : [],
    ext: meta.ext && typeof meta.ext === 'object' ? meta.ext : {},
    header: meta.header && typeof meta.header === 'object' ? meta.header : {}
  };
}

function normalizeResult(result, input) {
  if (typeof result === 'string') {
    if (result.startsWith('redirect://')) {
      return { code: 200, url: result.slice('redirect://'.length), redirect: result.slice('redirect://'.length) };
    }
    return { code: result && result !== input ? 200 : 404, url: result };
  }
  if (!result || typeof result !== 'object') {
    return { code: 404, url: '', msg: '解析没有返回结果' };
  }
  const out = { ...result };
  if (typeof out.url === 'string' && out.url.startsWith('redirect://')) {
    out.redirect = out.url.slice('redirect://'.length);
    out.url = out.redirect;
  }
  if (!out.code) out.code = out.url && out.url !== input ? 200 : 404;
  return out;
}

function appendTarget(base, target) {
  const b = String(base || '');
  const t = String(target || '');
  if (b.includes('{url}')) return b.replaceAll('{url}', encodeURIComponent(t));
  if (b.includes('{{url}}')) return b.replaceAll('{{url}}', encodeURIComponent(t));
  if (/[?&]url=$/.test(b) || /[?&]url=[^&]*$/.test(b)) return b + encodeURIComponent(t);
  if (/[?&=]$/.test(b)) return b + encodeURIComponent(t);
  if (/[?&]/.test(b)) return `${b}${b.endsWith('&') ? '' : '&'}url=${encodeURIComponent(t)}`;
  return b + encodeURIComponent(t);
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    const jsonp = /^[^(]*\(([\s\S]*)\)\s*;?$/.exec(raw);
    if (jsonp) return JSON.parse(jsonp[1]);
    throw new Error('接口返回的不是 JSON');
  }
}

function readJsonPath(data, path) {
  if (!path) return data;
  try {
    const rows = JSONPath({ path: String(path).startsWith('$') ? String(path) : '$.' + path, json: data, wrap: true });
    return rows[0];
  } catch {
    return '';
  }
}

function jsonPathValue(data, path) {
  return readJsonPath(data, path);
}

function getRandomFromList(list = []) {
  const rows = Array.isArray(list) ? list : [];
  return rows.length ? rows[Math.floor(Math.random() * rows.length)] : undefined;
}

function shuffleArray(list = []) {
  const rows = Array.isArray(list) ? [...list] : [];
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return rows;
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), Math.max(1, Number(ms) || 1));
    })
  ]);
}

function stringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
