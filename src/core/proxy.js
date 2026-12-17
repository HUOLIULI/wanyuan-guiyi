/**
 * 走 HTTP 代理的 fetch（Node 原生 fetch **不读** HTTP_PROXY/HTTPS_PROXY）。
 *
 * 为什么需要：手机上常见的情况是「浏览器能打开，程序全 ECONNRESET」——
 * 浏览器挂在前台走了系统代理/VPN，而 Node 进程直连，被运营商按 SNI 重置了。
 * 原生 fetch 又完全不认代理环境变量，于是只能在客户端自己开一条代理通道。
 *
 * 只做最小够用的事：CONNECT 隧道（https 目标）+ 绝对 URI 转发（http 目标），
 * 收完整 body 解压后用全局 Response 包一层，调用方（core/http.js）不用改逻辑。
 * 直连路径完全不受影响：没配代理就走原生 fetch。
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import zlib from 'node:zlib';

const CONNECT_TIMEOUT = 20_000;

export function parseProxy(proxyUrl) {
  const u = new URL(String(proxyUrl).trim());
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`只支持 http 代理，收到 ${u.protocol}`);
  }
  const auth =
    u.username || u.password
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password || '')}`
        ).toString('base64')}`
      : '';
  return {
    host: u.hostname,
    port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
    secure: u.protocol === 'https:',
    auth
  };
}

function connectTunnel(host, port, proxy, signal) {
  return new Promise((resolve, reject) => {
    const req = (proxy.secure ? https : http).request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: {
        Host: `${host}:${port}`,
        ...(proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {})
      },
      timeout: CONNECT_TIMEOUT
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败 ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.once('timeout', () => req.destroy(new Error('代理 CONNECT 超时')));
    req.once('error', reject);
    if (signal) {
      const onAbort = () => req.destroy(new Error('aborted'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end();
  });
}

function decompress(buf, encoding) {
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf);
    if (enc === 'deflate') return zlib.inflateSync(buf);
    if (enc === 'br') return zlib.brotliDecompressSync(buf);
  } catch {
    return buf; // 解压失败就交给上层按原文处理，总比直接报错好
  }
  return buf;
}

/**
 * 发一个请求，返回 Response（body 已是解压后的完整字节）。
 * 不做重定向跟随——上层 core/http.js 自己按 `redirect: 'manual'` 处理。
 */
export async function proxyFetch(url, init = {}, proxyUrl) {
  const proxy = parseProxy(proxyUrl);
  const target = new URL(url);
  const isHttps = target.protocol === 'https:';
  const host = target.hostname;
  const port = Number(target.port) || (isHttps ? 443 : 80);
  const { method = 'GET', headers = {}, body, signal } = init;

  const outHeaders = { ...headers };
  if (!outHeaders.Host && !outHeaders.host) outHeaders.Host = target.host;

  let req;
  if (isHttps) {
    const socket = await connectTunnel(host, port, proxy, signal);
    const tlsSocket = tls.connect({ socket, servername: host, ALPNProtocols: ['http/1.1'] });
    await new Promise((resolve, reject) => {
      tlsSocket.once('secureConnect', resolve);
      tlsSocket.once('error', reject);
      if (signal) signal.addEventListener('abort', () => tlsSocket.destroy(new Error('aborted')), { once: true });
    });
    req = https.request({
      method,
      path: `${target.pathname}${target.search}`,
      headers: outHeaders,
      createConnection: () => tlsSocket,
      setHost: false
    });
  } else {
    // http 目标：直接把绝对地址发给代理
    req = http.request({
      host: proxy.host,
      port: proxy.port,
      method,
      path: target.toString(),
      headers: { ...outHeaders, ...(proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {}) }
    });
  }

  return new Promise((resolve, reject) => {
    if (signal) {
      const onAbort = () => req.destroy(new Error('aborted'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    req.once('error', reject);
    req.once('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.once('end', () => {
        const raw = decompress(Buffer.concat(chunks), res.headers['content-encoding']);
        resolve(buildResponse(raw, res));
      });
      res.once('error', reject);
    });
    if (body != null) req.write(body);
    req.end();
  });
}

/** 用全局 Response 包一层，让上层能照常 `res.headers.get()` / `res.arrayBuffer()`。 */
function buildResponse(buffer, res) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(res.headers)) {
    if (['content-encoding', 'content-length', 'transfer-encoding'].includes(key)) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else if (value != null) headers.set(key, String(value));
  }
  return new Response(buffer, {
    status: res.statusCode,
    statusText: res.statusMessage || '',
    headers
  });
}
