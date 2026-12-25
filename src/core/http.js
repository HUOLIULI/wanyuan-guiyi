import iconv from 'iconv-lite';
import dns from 'node:dns/promises';
import net from 'node:net';
import { AppError, ErrorCode } from './errors.js';
import { proxyFetch } from './proxy.js';
import { resolveUrl } from './text.js';

// 兼容旧引用：URL 补全只在 text.js 维护一份，避免 http/text 两套规则分叉。
export { resolveUrl };

const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';

/** 简易 CookieJar：按域/路径匹配，支持 Set-Cookie 多值。 */
export class CookieJar {
  constructor() {
    this.cookies = new Map(); // key: domain|path|name -> {value, expires}
  }

  setCookie(raw, url) {
    const u = new URL(url);
    const parts = String(raw).split(';');
    const [pair, ...attrs] = parts;
    const idx = pair.indexOf('=');
    if (idx <= 0) return;
    const name = pair.slice(0, idx).trim();
    const value = pair.slice(idx + 1).trim();
    let domain = u.hostname;
    let path = '/';
    let expires = 0;
    for (const attr of attrs) {
      const [k, v = ''] = attr.split('=');
      const key = k.trim().toLowerCase();
      if (key === 'domain' && v) domain = v.trim().replace(/^\./, '');
      else if (key === 'path' && v) path = v.trim();
      else if (key === 'max-age') expires = Date.now() + Number(v) * 1000;
      else if (key === 'expires') {
        const t = Date.parse(v);
        if (!Number.isNaN(t)) expires = t;
      }
    }
    this.cookies.set(`${domain}|${path}|${name}`, { domain, path, name, value, expires });
  }

  setFromResponse(res, url) {
    const list =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')]
          : [];
    for (const item of list) {
      // 兼容多个 Set-Cookie 被合并成一行的情况
      for (const single of splitSetCookie(item)) this.setCookie(single, url);
    }
  }

  /** 清掉某个站点的 cookie。反爬回空页之后，带着旧 cookie 重试往往还是空。 */
  clear(url) {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      this.cookies.clear();
      return;
    }
    for (const [key, c] of [...this.cookies]) {
      if (host === c.domain || host.endsWith('.' + c.domain)) this.cookies.delete(key);
    }
  }

  getCookieHeader(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return '';
    }
    const now = Date.now();
    const out = [];
    for (const c of this.cookies.values()) {
      if (c.expires && c.expires < now) continue;
      const domainOk = u.hostname === c.domain || u.hostname.endsWith('.' + c.domain);
      const pathOk = u.pathname.startsWith(c.path);
      if (domainOk && pathOk) out.push(`${c.name}=${c.value}`);
    }
    return out.join('; ');
  }

  toJSON() {
    return [...this.cookies.values()];
  }

  load(list = []) {
    for (const c of list) {
      if (!c?.domain) continue;
      this.cookies.set(`${c.domain}|${c.path}|${c.name}`, c);
    }
  }
}

function splitSetCookie(header) {
  // Expires 里包含逗号，用状态机按逗号切分但跳过 Expires 的日期
  const out = [];
  let buf = '';
  let inExpires = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === ';') inExpires = false;
    if (ch === ',') {
      const rest = header.slice(i + 1, i + 10);
      if (/^\s*[A-Za-z0-9_-]+=/.test(rest) && !/GMT/i.test(buf.slice(-4))) {
        out.push(buf.trim());
        buf = '';
        continue;
      }
    }
    if (header.slice(i, i + 8).toLowerCase() === 'expires=') inExpires = true;
    if (!inExpires || ch !== ',') buf += ch;
    else buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

/** 判断监听地址是否只对本机开放。 */
export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return !h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^127\./.test(h);
}

/**
 * 启动前的安全闸门：监听所有网卡时必须有访问口令。
 * 本机回环地址可以空口令，方便开发；只要不是回环，就不允许把管理面裸奔。
 */
export function assertSafeBind({ host = '127.0.0.1', token = '' } = {}) {
  if (isLoopbackHost(host)) return true;
  if (String(token || '').trim()) return true;
  throw new Error(
    `拒绝启动：监听地址是 ${host}，但访问口令为空。` +
      '请设置 WANYUAN_TOKEN（或在 .env 里配置），或只监听 127.0.0.1。'
  );
}

/** 判断内网地址（代理接口防 SSRF 的第一道字符串检查，真正出站前还会做 DNS 解析）。 */
export function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '0.0.0.0' || h === '::1' || h === '::') return true;
  if (h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  return false;
}

/** IPv4/IPv6 地址本身是否属于内网、回环、链路本地、保留段。 */
export function isPrivateAddress(address) {
  const raw = String(address || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!net.isIP(raw)) return false;
  if (net.isIPv4(raw)) {
    const p = raw.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
    if (p[0] === 192 && p[1] === 0 && p[2] === 2) return true;
    if (p[0] === 198 && p[1] === 51 && p[2] === 100) return true;
    if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (raw === '::1' || raw === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(raw)) return true; // fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(raw)) return true; // fe80::/10
  if (/^ff[0-9a-f]{2}:/.test(raw)) return true; // ff00::/8
  if (/^2001:db8:/.test(raw)) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  if (mapped) return isPrivateAddress(mapped[1]);
  return false;
}

/**
 * 出站前的真实地址校验：域名必须解析到公网 IP，且重定向每一跳都要重查。
 * 仅靠 isPrivateHost 字符串会被 localtest.me / metadata.google.internal 之类的
 * DNS 别名绕过；这里把 DNS 结果也拦住。
 */
export async function assertPublicUrl(input, { lookup = dns.lookup, allowPrivate = false } = {}) {
  let u;
  try {
    u = new URL(String(input));
  } catch {
    throw new AppError(ErrorCode.BAD_REQUEST, `非法 URL：${input}`, 400);
  }
  if (!/^https?:$/.test(u.protocol)) {
    throw new AppError(ErrorCode.PROXY_BLOCKED, '只允许代理 http/https 地址', 400);
  }
  // allowPrivate 只给两种显式场景：局域网自建源（config.allowPrivate）与
  // 本机临时 HTTP 测试（测试构造器注入）。默认 false，不能被 URL 自身绕过。
  if (!allowPrivate) {
    if (isPrivateHost(u.hostname) || isPrivateAddress(u.hostname)) {
      throw new AppError(ErrorCode.PROXY_BLOCKED, `拒绝访问内网地址：${u.hostname}`, 403);
    }
    // 纯 IP 已经在上一步校验过；域名必须解析出至少一个公网地址。
    if (!net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) {
      let rows;
      try {
        rows = await lookup(u.hostname, { all: true, verbatim: true });
      } catch (err) {
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `域名解析失败：${u.hostname}（${err?.code || err?.message || 'DNS'}）`, 502);
      }
      if (!Array.isArray(rows) || !rows.length) {
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `域名没有可用地址：${u.hostname}`, 502);
      }
      for (const row of rows) {
        const address = typeof row === 'string' ? row : row.address;
        if (isPrivateAddress(address)) {
          throw new AppError(ErrorCode.PROXY_BLOCKED, `拒绝访问内网地址：${u.hostname} -> ${address}`, 403);
        }
      }
    }
  }
  return u;
}

export function detectCharset(buffer, contentType = '') {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType);
  if (fromHeader) return normalizeCharset(fromHeader[1]);
  const head = buffer.subarray(0, 4096).toString('latin1');
  const meta =
    /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) ||
    /<\?xml[^>]+encoding=["']([\w-]+)/i.exec(head) ||
    /@charset\s+["']([\w-]+)["']/i.exec(head);
  return meta ? normalizeCharset(meta[1]) : 'utf-8';
}

function normalizeCharset(cs) {
  const c = String(cs).toLowerCase();
  if (c === 'gb2312' || c === 'gbk' || c === 'gb18030') return 'gb18030';
  if (c === 'big5') return 'big5';
  return c;
}

export function decodeBuffer(buffer, contentType = '') {
  const charset = detectCharset(buffer, contentType);
  try {
    if (charset === 'utf-8' || charset === 'utf8') return buffer.toString('utf8');
    if (iconv.encodingExists(charset)) return iconv.decode(buffer, charset);
  } catch {
    /* fallthrough */
  }
  return buffer.toString('utf8');
}

function parseConcurrentRate(rate) {
  // Legado concurrentRate: "3/1" = 1 秒内最多 3 个请求
  if (!rate) return 0;
  const m = /^\s*(\d+)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(String(rate));
  if (!m) return 0;
  const count = Math.max(1, Number(m[1]));
  const seconds = Math.max(0.1, Number(m[2]));
  return (seconds * 1000) / count;
}

/**
 * 统一 HTTP 客户端：手动跟随重定向（保证 Cookie 生效）、GBK 解码、限速、重试。
 */
export class HttpClient {
  constructor({
    headers = {},
    timeout = 15_000,
    cookieJar = new CookieJar(),
    concurrentRate = '',
    logger = null,
    sourceId = 'unknown',
    maxBytes = 12 * 1024 * 1024,
    retry = 1,
    proxy = '',
    allowPrivate = true
  } = {}) {
    this.headers = { 'User-Agent': DEFAULT_UA, ...headers };
    this.timeout = timeout;
    this.jar = cookieJar;
    this.logger = logger;
    this.sourceId = sourceId;
    this.maxBytes = maxBytes;
    this.retry = retry;
    // 默认仍允许私网（本地模块/自建解析服务依赖它）；AI 造源这类用户可控入口显式传 false。
    this.allowPrivate = allowPrivate !== false;
    // 只在显式配置时才走代理；不自动读 HTTP_PROXY/HTTPS_PROXY，
    // 否则在带系统代理的机器上会静默把全部请求导进 mitm，反而更难排查。
    this.proxy = String(proxy || process.env.WANYUAN_PROXY || '').trim();
    this.minInterval = parseConcurrentRate(concurrentRate);
    this.nextAt = 0;
    this.chain = Promise.resolve();
    this.cookieJarEnabled = true;
  }

  async #waitTurn() {
    if (!this.minInterval) return;
    const now = Date.now();
    const at = Math.max(now, this.nextAt);
    this.nextAt = at + this.minInterval;
    const delay = at - now;
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  }

  async request(url, opts = {}) {
    const task = () => this.#requestInner(url, opts);
    // 限速必须串行排队，避免并发时 nextAt 竞争
    const run = this.chain.then(async () => {
      await this.#waitTurn();
      return task();
    });
    this.chain = run.catch(() => {});
    return run;
  }

  async #requestInner(inputUrl, opts = {}) {
    const {
      method = 'GET',
      headers = {},
      body,
      responseType = 'text',
      timeout = this.timeout,
      redirect = 'follow',
      allowPrivate = this.allowPrivate,
      retry = this.retry
    } = opts;

    const maxRedirects = redirect === 'manual' ? 0 : 5;
    let currentUrl = String(inputUrl).trim();
    if (!/^https?:\/\//i.test(currentUrl)) {
      const hint = /^javascript:/i.test(currentUrl)
        ? `章节地址是 JS 伪链接（${currentUrl.slice(0, 60)}…），站点靠脚本跳转，源规则需要用 @js 取真实地址`
        : `非法 URL：${currentUrl}`;
      throw new AppError(ErrorCode.BAD_REQUEST, hint, 400);
    }

    let lastErr;
    for (let attempt = 0; attempt <= retry; attempt++) {
      try {
        let methodNow = method;
        let bodyNow = body;
        for (let hop = 0; hop <= maxRedirects; hop++) {
          const u = new URL(currentUrl);
          if (!allowPrivate && isPrivateHost(u.hostname)) {
            throw new AppError(ErrorCode.PROXY_BLOCKED, `拒绝访问内网地址：${u.hostname}`, 403);
          }
          const h = { ...this.headers, ...headers };
          const cookie = this.jar.getCookieHeader(currentUrl);
          if (cookie) h.Cookie = cookie;
          // 不手写 Content-Length：fetch/undici 会按实际字节数补。
          // 手写数字在 undici 7（Node 20 下被 cheerio 带进来）会被判成非法头，
          // 表现为 UND_ERR_INVALID_ARG，JX 的 POST 规则全部 502。

          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(new Error('timeout')), timeout);
          let res;
          try {
            res = this.proxy
              ? await proxyFetch(
                  currentUrl,
                  { method: methodNow, headers: h, body: bodyNow, signal: ac.signal },
                  this.proxy
                )
              : await fetch(currentUrl, {
                  method: methodNow,
                  headers: h,
                  body: bodyNow,
                  redirect: 'manual',
                  signal: ac.signal,
                  decompress: true
                });
          } finally {
            clearTimeout(timer);
          }

          this.jar.setFromResponse(res, currentUrl);

          if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
            const loc = new URL(res.headers.get('location'), currentUrl).toString();
            if (res.status === 303 || ((res.status === 301 || res.status === 302) && methodNow === 'POST')) {
              methodNow = 'GET';
              bodyNow = undefined;
            }
            currentUrl = loc;
            continue;
          }

          const len = Number(res.headers.get('content-length') || 0);
          if (len && len > this.maxBytes) {
            throw new AppError(ErrorCode.UPSTREAM_HTTP, `响应过大：${len} bytes`, 502);
          }
          const buffer = Buffer.from(await res.arrayBuffer());
          if (buffer.length > this.maxBytes) {
            throw new AppError(ErrorCode.UPSTREAM_HTTP, `响应过大：${buffer.length} bytes`, 502);
          }
          const contentType = res.headers.get('content-type') || '';
          const headerObj = Object.fromEntries(res.headers.entries());
          const result = {
            status: res.status,
            ok: res.ok,
            url: currentUrl,
            headers: headerObj,
            contentType,
            buffer,
            charset: detectCharset(buffer, contentType),
            text: responseType === 'buffer' ? undefined : decodeBuffer(buffer, contentType)
          };
          if (responseType === 'json') {
            try {
              result.data = JSON.parse(result.text);
            } catch {
              throw new AppError(ErrorCode.PARSE_ERROR, `JSON 解析失败：${currentUrl}`, 502);
            }
          }
          if (!res.ok && res.status >= 500) {
            throw new AppError(ErrorCode.UPSTREAM_HTTP, `上游返回 ${res.status}：${currentUrl}`, 502);
          }
          this.logger?.debug('http', {
            source: this.sourceId,
            url: currentUrl.slice(0, 200),
            status: res.status,
            bytes: buffer.length
          });
          return result;
        }
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `重定向次数过多：${currentUrl}`, 502);
      } catch (err) {
        lastErr = err;
        const retryable =
          !(err instanceof AppError) || err.code === ErrorCode.UPSTREAM_HTTP || err.code === ErrorCode.UPSTREAM_TIMEOUT;
        if (attempt < retry && retryable) {
          await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
          continue;
        }
        break;
      }
    }

    if (lastErr?.name === 'AbortError' || /timeout/i.test(lastErr?.message || '')) {
      throw new AppError(ErrorCode.UPSTREAM_TIMEOUT, `请求超时：${inputUrl}`, 504);
    }
    if (lastErr instanceof AppError) throw lastErr;
    throw new AppError(ErrorCode.UPSTREAM_HTTP, `请求失败：${inputUrl}（${netReason(lastErr)}）`, 502);
  }

  async get(url, opts = {}) {
    return this.request(url, { ...opts, method: 'GET' });
  }

  async post(url, body, opts = {}) {
    return this.request(url, { ...opts, method: 'POST', body });
  }

  async getJSON(url, opts = {}) {
    const res = await this.request(url, { ...opts, responseType: 'json' });
    return res.data;
  }
}

/** 常见网络错误码 → 人话。壳子侧只会看到 502，真正原因得从这里读出来。 */
const NET_HINTS = {
  ENOTFOUND: 'DNS 解析失败（域名不存在，或被本地 DNS 拦了）',
  EAI_AGAIN: 'DNS 暂时不可用（换个 DNS 或稍后再试）',
  ECONNREFUSED: '连接被拒（端口没开或站点拒绝）',
  ECONNRESET: '连接被重置（可能是反爬或中间设备拦截）',
  ETIMEDOUT: '连接超时',
  EHOSTUNREACH: '主机不可达（本地网络到不了该地址）',
  ENETUNREACH: '网络不可达（常见于只有 IPv6 记录但当前网络没有 IPv6）',
  UND_ERR_CONNECT_TIMEOUT: '连接超时',
  UND_ERR_HEADERS_TIMEOUT: '等待响应头超时',
  UND_ERR_SOCKET: '套接字异常（连接提前断开）',
  CERT_HAS_EXPIRED: '证书过期',
  DEPTH_ZERO_SELF_SIGNED_CERT: '自签名证书被拒'
};

/**
 * 把 `fetch failed` 这种没信息量的错误，展开成「外层消息 ← 底层原因码 + 人话」。
 * undici 把真正原因藏在 `err.cause` 里，不展开的话日志只有一句 fetch failed，
 * 分不清是 DNS、连接还是证书 —— 排查时全靠猜。
 */
export function netReason(err) {
  if (!err) return '未知错误';
  const chain = [];
  let cur = err;
  for (let i = 0; cur && i < 5; i += 1) {
    const code = cur.code || cur.errno;
    if (code) chain.push(String(code));
    else if (cur.message) chain.push(String(cur.message));
    cur = cur.cause;
  }
  const text = chain.join(' ← ') || String(err);
  const hit = chain.map((c) => NET_HINTS[c]).find(Boolean);
  return hit ? `${text}（${hit}）` : text;
}

/**
 * 站点标签：取 hostname 去掉 www，失败就返回空串。
 *
 * 这个「拿域名当标签」的动作在列表展示、AI 修源、造源归因里各写过一遍，
 * 输入略有不同（有的传 URL 对象、有的传字符串），行为却一致——收在一处，
 * 以后要改「二级域名要不要保留」不用满仓库找。
 */
export function hostLabel(input) {
  const text = String(input || '').trim();
  if (!text) return '';
  try {
    const u = new URL(text.replace(/^\$+/, ''));
    return u.hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}
