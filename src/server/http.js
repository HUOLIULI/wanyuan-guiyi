/**
 * 极简 HTTP 工具：路由、JSON 响应、请求体、CORS、鉴权。
 * 不引第三方框架，减少部署面（Node 20+ 原生 http 足够）。
 */
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';


export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const { regex, keys } = compile(pattern);
    this.routes.push({ method: method.toUpperCase(), pattern, handler, keys, regex });
    return this;
  }

  get(pattern, handler) {
    return this.add('GET', pattern, handler);
  }

  post(pattern, handler) {
    return this.add('POST', pattern, handler);
  }

  put(pattern, handler) {
    return this.add('PUT', pattern, handler);
  }

  delete(pattern, handler) {
    return this.add('DELETE', pattern, handler);
  }

  patch(pattern, handler) {
    return this.add('PATCH', pattern, handler);
  }

  match(method, pathname) {
    for (const route of this.routes) {
      if (route.method !== method.toUpperCase()) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params = {};
      route.keys.forEach((key, i) => (params[key] = decodeURIComponent(m[i + 1] || '')));
      return { route, params };
    }
    return null;
  }
}

function compile(pattern) {
  const keys = [];
  const source = pattern
    .replace(/\/+$/, '')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:([a-zA-Z_]\w*)/g, (_, key) => {
      keys.push(key);
      return '([^/]+)';
    });
  return { regex: new RegExp(`^${source || '/'}/?$`), keys };
}

// 壳子会先用 HEAD 探一下端点存不存在（DSPlayer 对 /t4/<key> 就发 HEAD），
// 只回 body 不带语义没问题，但 HEAD 按规范不能有响应体，这里统一掐掉。
function isHead(res) {
  return res.req && res.req.method === 'HEAD';
}

/** 给可复制地址追加 token：已带 query 的地址用 &，避免拼出两个 ?。 */
export function withToken(rawUrl, token) {
  if (!token) return rawUrl;
  return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  return sendBody(res, status, body, 'application/json; charset=utf-8', { 'Cache-Control': 'no-store', ...extraHeaders });
}

/** 路由返回值上的稳定响应标记：携带已缓存的 {code,msg,data} 信封。 */
export const STABLE_RESPONSE = Symbol.for('wanyuan.stableResponse');

/** 把 {code,msg,data} 信封挂成不可枚举属性：JSON 和 deepEqual 都当它不存在。 */
export function attachStable(data) {
  if (!data || typeof data !== 'object' || data[STABLE_RESPONSE]) return data;
  Object.defineProperty(data, STABLE_RESPONSE, {
    value: { code: 0, msg: 'ok', data },
    enumerable: false,
    configurable: true
  });
  return data;
}

/**
 * 稳定 JSON 响应：按对象身份缓存序列化结果与 gzip 结果。
 *
 * 只给「同一份对象会被反复发」的场景用（T4 出口配置）。普通接口每次都是新对象，
 * 用不到也不会误用；调用方必须保证 payload 发出后不再修改。
 * 这样 77KB 的 `/t4.json` 不必每个请求重新 JSON.stringify + gzipSync。
 */
const STABLE_JSON = new WeakMap();

export function sendJsonStable(res, status, payload, extraHeaders = {}) {
  let prep = STABLE_JSON.get(payload);
  if (!prep) {
    const text = JSON.stringify(payload);
    // 同一份 payload 的字节不会变，ETag 跟着预先算一次；壳子带 If-None-Match 时直接 304。
    const etag = `"${createHash('sha1').update(text).digest('hex').slice(0, 16)}"`;
    prep = { buf: Buffer.from(text, 'utf8'), gzip: null, etag };
    STABLE_JSON.set(payload, prep);
  }
  const inm = String(res.req?.headers?.['if-none-match'] || '');
  if (prep.etag && inm.split(',').some((t) => t.trim() === prep.etag || t.trim() === '*')) {
    res.writeHead(304, {
      ETag: prep.etag,
      'Cache-Control': 'no-store',
      ...corsHeaders(),
      ...extraHeaders
    });
    res.end();
    return;
  }
  const accept = String(res.req?.headers?.['accept-encoding'] || '');
  const useGzip = /\bgzip\b/i.test(accept) && !extraHeaders['Content-Encoding'];
  const out = useGzip ? (prep.gzip ||= zlib.gzipSync(prep.buf, { level: 6 })) : prep.buf;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': out.length,
    'Cache-Control': 'no-store',
    ...(prep.etag ? { ETag: prep.etag } : {}),
    ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
    ...corsHeaders(res),
    ...extraHeaders
  };
  res.writeHead(status, headers);
  res.end(isHead(res) ? undefined : out);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  return sendBody(res, status, text, contentType, extraHeaders);
}

/**
 * 统一出口：大响应按 Accept-Encoding 压一下。
 *
 * 管理台首页 146KB（全部前端脚本内联在一起），公网隧道/手机流量下要等一分多钟，
 * 压完 30KB 出头。只压超过 1KB 的文本类响应，图片/视频（走代理那条路）不碰。
 */
export function sendBody(res, status, body, contentType, extraHeaders = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const accept = String(res.req?.headers?.['accept-encoding'] || '');
  const compressible = /json|text|javascript|xml|svg/i.test(contentType) && buf.length > 1024;
  const useGzip = compressible && /\bgzip\b/i.test(accept) && !extraHeaders['Content-Encoding'];
  const out = useGzip ? zlib.gzipSync(buf, { level: 6 }) : buf;
  const headers = {
    'Content-Type': contentType,
    'Content-Length': out.length,
    ...(useGzip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {}),
    ...corsHeaders(),
    ...extraHeaders
  };
  if (out !== buf) headers['Content-Length'] = out.length;
  res.writeHead(status, headers);
  res.end(isHead(res) ? undefined : out);
}

export function sendBuffer(res, status, buffer, headers = {}) {
  res.writeHead(status, { 'Content-Length': buffer.length, ...corsHeaders(res), ...headers });
  res.end(buffer);
}

/**
 * CORS 策略：默认 `*`，与既有壳子/网页播放器保持兼容；可选来源白名单或完全关闭。
 *
 * 为什么做成「可配」而不是直接收紧：DSPlayer、TVBox、网页播放器都从任意来源拉出口，
 * 默认收紧会一次性打断所有既有部署。要收紧时在配置里写
 *   { "server": { "cors": ["https://a.example", "http://127.0.0.1:7788"] } }
 * 白名单命中才回 `Access-Control-Allow-Origin: <origin>`，未命中不下发该头（浏览器按同源拦），
 * 并把 `Vary: Origin` 补上，避免中间缓存把 A 站的响应喂给 B 站。
 */
let CORS_POLICY = '*';

/** 归一化 CORS 配置：'*' | string[] | false。 */
export function normalizeCorsPolicy(value) {
  if (value === false || value === 'off' || value === 'none') return false;
  if (Array.isArray(value)) {
    const list = value.map((v) => String(v || '').trim()).filter(Boolean);
    return list.length ? list : '*';
  }
  if (typeof value === 'string') {
    const v = value.trim();
    if (!v || v === '*') return '*';
    if (v === 'off' || v === 'none') return false;
    return [v];
  }
  return '*';
}

export function configureCors(policy) {
  CORS_POLICY = normalizeCorsPolicy(policy);
  return CORS_POLICY;
}

export function currentCorsPolicy() {
  return CORS_POLICY;
}

/**
 * @param {import('node:http').ServerResponse|string} resOrOrigin 传 res 时自动读 Origin；也可直接传 origin 字符串。
 */
export function corsHeaders(resOrOrigin) {
  const origin = typeof resOrOrigin === 'string'
    ? resOrOrigin
    : String(resOrOrigin?.req?.headers?.origin || '');
  const base = {
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Max-Age': '600'
  };
  const policy = CORS_POLICY;
  if (policy === false) return base;
  if (policy === '*') return { 'Access-Control-Allow-Origin': '*', ...base };
  if (origin && policy.includes(origin)) {
    return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', ...base };
  }
  // 未命中白名单：不下发 ACAO，浏览器按同源拦；仍回 Vary 以便缓存正确分桶。
  return { Vary: 'Origin', ...base };
}

export async function readBody(req, limit = 20 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return '';
  return Buffer.concat(chunks).toString('utf8');
}

export async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    const error = new Error(`请求体不是合法 JSON：${err.message}`);
    error.status = 400;
    throw error;
  }
}

export function parseQuery(url) {
  const out = {};
  for (const [k, v] of url.searchParams.entries()) out[k] = v;
  return out;
}

// 隧道域名一律按 https 拼：它们对外只开 443，内部转发才是明文 http，
// 下发的 http:// 链接要么被 301（播放器不跟跳转就断），要么直接被拦。
const TUNNEL_HOST = /(trycloudflare\.com|lhr\.life|serveousercontent\.com|serveo\.net|ngrok(-free)?\.(io|app)|localtunnel\.me|pagekite\.me)$/i;

export function baseUrlOf(req, config = {}) {
  if (config.publicBase) return String(config.publicBase).replace(/\/+$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${config.port || 8080}`;
  const bareHost = String(host).split(':')[0];
  let proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (!proto) proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  if (TUNNEL_HOST.test(bareHost)) proto = 'https';
  return `${proto}://${host}`;
}

export function authCandidates(req, url, pathToken = '') {
  const header = req.headers.authorization || '';
  // pwd 是 drpy-node 的口令参数名，照它习惯配置的人会带 ?pwd=
  // 路径里的段不一定是 token：/api/custom-source/list 会被壳子路由误当成
  // /api/<token>/<key>。这里按候选值逐个比对，只要有一个命中就放行，
  // 不能让一个误判的路径段把有效 Cookie 顶掉。
  return [
    pathToken,
    url.searchParams.get('token'),
    url.searchParams.get('pwd'),
    header.startsWith('Bearer ') ? header.slice(7) : '',
    readAuthCookie(req)
  ].filter(Boolean);
}

export function checkAuth(req, url, token, pathToken = '') {
  if (!token) return true;
  return authCandidates(req, url, pathToken).includes(token);
}

/**
 * 模块前端（/m/<id>/）的静态资源是绝对路径，浏览器请求它们时不会带 ?token=。
 * 首次带 token 打开页面后种一个同源 HttpOnly Cookie，后续 css/js/font 才能过鉴权。
 * 只给 GET 页面种，且 HttpOnly + SameSite=Lax，脚本读不到，跨站也不会自动带。
 * Path 必须是 /：LX 页面会调根上的 /api/custom-source/list，只写 /m/ 会 401。
 */
export function authCookie(token) {
  return `wy_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`;
}

export function readAuthCookie(req) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== 'wy_token') continue;
    try {
      return decodeURIComponent(part.slice(at + 1).trim());
    } catch {
      return '';
    }
  }
  return '';
}
