/**
 * 模块桥：把模块子服务的接口原样挂到 wanyuan 的同一个端口下（`/m/<模块 id>/...`）。
 *
 * 为什么用反代而不是让壳子直连子服务端口：
 *   - 壳子只认一个地址。多开端口意味着用户在壳子里填 5 个源，卸载模块后全是死链。
 *   - 子服务鉴权各不相同（有的完全不鉴权）。桥这一层统一挂 wanyuan 的 token，
 *     子服务只监听 127.0.0.1，外面的世界看不到它们。
 *   - 卸载/停用模块只需让桥返回 503，不用改壳子里的配置。
 *
 * 这里只做「转发」，不解析、不缓存、不改写内容：视频要 Range、弹幕要 SSE、
 * 网页要 Set-Cookie，任何一处自作聪明都会坏掉其中一样。
 */
import http from 'node:http';
import net from 'node:net';
import { injectMobileShell } from './mobile-shell.js';

export { injectMobileShell } from './mobile-shell.js';

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'
]);

/** 把请求头清洗成可以安全转给本机服务的版本。 */
function forwardHeaders(headers = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    if (HOP_BY_HOP.has(k)) continue;
    // 桥可能会缓冲 HTML/JS 做手机兜底和路径改写；带 gzip 的响应被当文本解码会直接碎掉。
    // 本地回环不差这点带宽，统一让上游发明文。
    if (k === 'accept-encoding') continue;
    // host 必须换成子服务自己的，否则一些框架的 origin 校验会 403
    if (k === 'host') continue;
    out[key] = value;
  }
  return out;
}

/** 把子服务文本里的根路径改写到模块前缀下（HTML 与 JS 共用）。 */
export function rewriteRootPaths(text, prefix = '', roots = null) {
  const p = String(prefix || '').replace(/\/$/, '');
  if (!p) return text;
  const allow = Array.isArray(roots) && roots.length ? new Set(roots.map((r) => String(r).replace(/^\/+|\/+$/g, ''))) : null;
  return String(text)
    // 所有「引号里以 / 开头」的本地路径都挂到模块前缀下：
    // 子服务前端不只用 /api/，还有 /__jdd/state、/assets/… 这些写死的根路径。
    // 协议相对 //cdn 与带协议的地址不动。
    .replace(/(["'])\/(?!\/)([\w\-.~%!$&'()*+,;=:@/?#]*)(["'])/g, (all, q1, rest, q2) => {
      // 已经是模块前缀的地址不二次加前缀；`'/'`、`'/?t='`、`'/#x'`
      // 是拼接片段而不是根路径，改写会把 iframe 拼成 /m/jdd/.../m/jdd/。
      if (/^m\//.test(rest) || rest === '' || /^[?#]/.test(rest)) return all;
      // 声明了根段白名单时，只改写真正的站点根路径。
      // 像 `/feed`、`/platforms` 这种接口片段会被前端自己拼到 `/web/api` 后面，
      // 一起改写就会变成 `/m/jdd/web/api/m/jdd/feed`。
      if (allow) {
        const first = rest.split(/[/?#]/, 1)[0];
        if (!allow.has(first)) return all;
      }
      return `${q1}${p}/${rest}${q2}`;
    })
    // CSS url(/x)
    .replace(/url\(\s*\/(?!\/)/g, `url(${p}/`);
}

/** PWA manifest：LX 会按子服务根路径生成 start_url/scope/icons，桥接层统一挂到模块前缀下。 */
export function rewriteManifestText(text, prefix = '') {
  const p = String(prefix || '').replace(/\/$/, '');
  if (!p) return text;
  try {
    const m = JSON.parse(text);
    m.start_url = `${p}/`;
    m.scope = `${p}/`;
    if (Array.isArray(m.icons)) {
      m.icons = m.icons.map((icon) => {
        const src = String(icon?.src || '');
        if (!src || /^https?:/i.test(src)) return icon;
        const clean = src.replace(/^\/+/, '');
        const own = clean.startsWith(`${p.replace(/^\//, '')}/`);
        return { ...icon, src: own ? `/${clean}` : `${p}/${clean}` };
      });
    }
    return JSON.stringify(m, null, 2);
  } catch {
    return text;
  }
}

/**
 * 模块页的手机兜底样式。
 *
 * 第三方项目的桌面表格不会自己适配手机：115 源服务在 390px 下会把「操作」
 * 挤成一列竖排汉字。这里不重画它们的界面，只做三件不改变语义的事：
 * 把表格放进可横滑的壳、给输入框 16px 防 iOS 聚焦缩放、图片不超宽。
 * 只影响 ≤640px，桌面端完全不动。
 */
/** HTML：改写根路径、补 <base>，并给第三方页面注入手机兜底。 */
export function rewriteModuleHtml(html, prefix = '', roots = null) {
  const p = String(prefix || '').replace(/\/$/, '');
  if (!p) return injectMobileShell(html);
  let out = rewriteRootPaths(html, p, roots);
  if (!/<base\s/i.test(out)) out = out.replace(/<head([^>]*)>/i, `<head$1><base href="${p}/">`);
  return injectMobileShell(out);
}

/**
 * 建一个桥。prefix 是挂载前缀（`/m/adult`），rest 是去掉前缀后的路径。
 */
export function createBridge({ host = '127.0.0.1', port, prefix = '', keepPrefix = false, upstreamHeaders = null, logger = null, name = '', rewriteHtml = false, rewriteUrls = false, rewriteManifest = false, roots = null } = {}) {
  const label = name || prefix;
  // 端口可能由 supervisor 在自动重启时换掉。这里每次请求现取，
  // 否则桥会一直打旧端口，表现为「模块状态 running，但 /m/x/ 502」。
  const portOf = () => (typeof port === 'function' ? Number(port()) || 0 : Number(port) || 0);

  return async function bridge(req, res, rest = '/') {
    const livePort = portOf();
    if (!livePort) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'MODULE_NOT_READY', msg: `模块 ${label} 的服务还没启动` }));
      return;
    }
    let targetPath = rest.startsWith('/') ? rest : `/${rest}`;
    // 项目自己把完整前缀写进路由（go-music-dl 的 --base-path=/m/musicbox）时，
    // 上游要收到带前缀的路径；默认仍是剥掉前缀的原包形态。
    if (keepPrefix) {
      const p = String(prefix || '').replace(/\/$/, '');
      targetPath = `${p}${targetPath === '/' ? '/' : targetPath}`;
    }
    // 路由层会把末尾的 / 抹掉，带 query 时上游会收到 `/xxx?y=1`（目录路由匹配不上而 404）。
    // 用原始 URL 把目录斜杠补回来，静态页 / 子应用首页才认得。
    const origPath = String(req.url || '').split('?')[0];
    if (origPath.endsWith('/') && !targetPath.endsWith('/')) targetPath += '/';
    const qs = req.url && req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const headers = forwardHeaders(req.headers);
    headers.host = `${host}:${livePort}`;
    // 桥内部不再走公网 token，避免把用户口令泄露给第三方项目
    delete headers.authorization;
    delete headers.cookie;
    // 子服务有自己的固定 Bearer（hongguo 的 MULTI_TV_API_KEY）时，由模块声明注入；
    // 只允许 manifest 明确写出的头，不能让任意请求伪造。
    for (const [key, value] of Object.entries(upstreamHeaders || {})) {
      if (HOP_BY_HOP.has(key.toLowerCase()) || key.toLowerCase() === 'host') continue;
      headers[key] = String(value);
    }

    const options = { host, port: livePort, path: `${targetPath}${qs}`, method: req.method, headers };


    await new Promise((resolve) => {
      const upstream = http.request(options, (up) => {
        const outHeaders = { ...up.headers };
        for (const key of Object.keys(outHeaders)) {
          if (HOP_BY_HOP.has(key.toLowerCase())) delete outHeaders[key];
        }
        // 子服务的 301/302 常带绝对 Location（它的 /admin/ 之类）。不补前缀，
        // 浏览器一跳就跳出模块目录，落到主服务 404 上——看着像「点管理页坏了」。
        const loc = outHeaders.location;
        if (loc) {
          try {
            const base = `http://${host}:${livePort}`;
            const abs = new URL(String(loc), base);
            if (abs.origin === new URL(base).origin) {
              // 子服务自己的跳转：补模块前缀，别把浏览器甩出 /m/<id>/。
              // keepPrefix 的项目本来就会返回带前缀的 Location，不能再补一次。
              outHeaders.location = keepPrefix && abs.pathname.startsWith(prefix)
                ? `${abs.pathname}${abs.search}${abs.hash}`
                : `${prefix}${abs.pathname}${abs.search}${abs.hash}`;
            } else {
              // 外站跳转（音乐 CDN、图床、第三方登录）：保留绝对地址。
              // 之前一律加 /m/<id>/ 前缀，会把音频 302 改成本地路径，播放器直接 401/404。
              outHeaders.location = abs.href;
            }
          } catch {
            if (String(loc).startsWith('/')) outHeaders.location = `${prefix}${loc}`;
          }
        }
        // 首页 404 的收口：LX 同步这类服务本来就没有首页，接口还要鉴权（/api/status 401）。
        // 直接透传一个空 404，用户点「打开」只会以为模块坏了；这里换成一页说明。
        if ((up.statusCode === 404) && (targetPath === '/' || targetPath === '/index.html') && req.method === 'GET') {
          const label2 = String(label).replace(/[<>&]/g, '');
          const body = `<!doctype html><meta charset="utf-8"><title>${label2}</title>
<style>body{font:14px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;margin:0;padding:40px 22px;color:#1D2129;background:#F7F8FA}
main{max-width:560px;margin:0 auto;background:#fff;border:1px solid #E5E6EB;border-radius:12px;padding:22px 24px}
h1{font-size:16px;margin:0 0 8px}p{color:#4E5969;margin:6px 0}code{background:#F2F3F5;padding:1px 5px;border-radius:4px}</style>
<main><h1>${label2} 已在运行</h1>
<p>这个服务没有首页，所以根路径返回 404 —— 不是模块坏了。</p>
<p>它的接口挂在 <code>${String(prefix || '')}/</code> 下面，多数还需要在服务里单独配置账号或密钥；</p>
<p>要看进程状态、日志和端口，回管理台「模块」页。</p></main>`;
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(body);
          up.resume();
          resolve();
          return;
        }
        // 子服务跑在 127.0.0.1，它的 cookie 域对我们没意义，但保留内容让前端逻辑自洽
        // 有的子服务前端写死了根路径（fetch('/api/...')、href="/assets/..."），
        // 挂在 /m/<id>/ 下就会打到主服务身上。只在模块显式声明 rewriteHtml 时才改写 HTML，
        // 而且只缓冲 HTML：视频 Range、SSE、下载流一律原样透传。
        const ctype = String(up.headers['content-type'] || '');
        // 有些原包会把「自己的回环地址」写进 JSON（hghubx 的 /config 就是
        // http://127.0.0.1:<随机端口>/cms/<id>），壳子/浏览器拿到必然连不上。
        // 只在这类文本响应里把回环 host 换成「当前访问地址 + 模块前缀」，流与 Range 不动。
        if ((rewriteUrls || (rewriteManifest && /manifest\+json/i.test(ctype))) && req.method === 'GET' && !/text\/html/i.test(ctype) && /^(text\/|application\/(?:json|javascript|manifest\+json))/i.test(ctype)) {
          const chunks = [];
          let size = 0;
          let overflow = false;
          const publicBase = `http://${req.headers.host || `${host}:7788`}${prefix}`;
          const portRe = new RegExp(`https?://(?:127\\.0\\.0\\.1|localhost|0\\.0\\.0\\.0):${livePort}`, 'g');
          up.on('data', (c) => {
            size += c.length;
            if (size > 8 * 1024 * 1024) {
              // 太大就别缓冲：前半段已经收到，直接写回再透传剩余
              overflow = true;
              res.writeHead(up.statusCode || 502, outHeaders);
              res.write(Buffer.concat(chunks));
              up.pipe(res);
              return;
            }
            chunks.push(c);
          });
          up.on('end', () => {
            if (overflow) {
              resolve();
              return;
            }
            let body = Buffer.concat(chunks).toString('utf8').replace(portRe, publicBase);
            // PWA manifest 的 start_url/scope 不能让 LX 按根路径输出，否则装到桌面会跳出模块。
            if (/manifest\+json/i.test(ctype)) body = rewriteManifestText(body, prefix);
            // 接口里返回的封面 / 播放地址是 `/media?...` 这类根路径，挂到前缀下才能被浏览器取到。
            else if (roots && roots.length) body = rewriteRootPaths(body, prefix, roots);
            const headers = { ...outHeaders };
            delete headers['content-length'];
            headers['content-length'] = Buffer.byteLength(body);
            res.writeHead(up.statusCode || 502, headers);
            res.end(body);
            resolve();
          });
          up.on('error', (err) => {
            logger?.warn('模块桥上游中断', { module: label, err: err.message });
            try {
              res.destroy(err);
            } catch {
              /* ignore */
            }
            resolve();
          });
          return;
        }
        // 前端 JS 里同样会写死 fetch('/api/...')。HTML 改了、JS 不改，页面能开但接口全 404，
        // 所以同一套根路径改写也用在脚本上（只在显式开 rewriteHtml 的模块里）。
        if (rewriteHtml && req.method === 'GET' && /javascript/i.test(ctype)) {
          const chunks = [];
          up.on('data', (c) => chunks.push(c));
          up.on('end', () => {
            const body = rewriteRootPaths(Buffer.concat(chunks).toString('utf8'), prefix, roots);
            const headers = { ...outHeaders };
            delete headers['content-length'];
            headers['content-length'] = Buffer.byteLength(body);
            res.writeHead(up.statusCode || 502, headers);
            res.end(body);
            resolve();
          });
          up.on('error', (err) => {
            logger?.warn('模块桥上游中断', { module: label, err: err.message });
            try {
              res.destroy(err);
            } catch {
              /* ignore */
            }
            resolve();
          });
          return;
        }
        // 没开 bridgeRewrite 的页面（如 115 源服务）也要吃手机兜底：
        // 只把 HTML 缓冲下来注入样式，路径、接口、流全不动。
        if (!rewriteHtml && req.method === 'GET' && /text\/html/i.test(ctype)) {
          const chunks = [];
          up.on('data', (c) => chunks.push(c));
          up.on('end', () => {
            const body = injectMobileShell(Buffer.concat(chunks).toString('utf8'));
            const headers = { ...outHeaders };
            delete headers['content-length'];
            headers['content-length'] = Buffer.byteLength(body);
            res.writeHead(up.statusCode || 502, headers);
            res.end(body);
            resolve();
          });
          up.on('error', (err) => {
            logger?.warn('模块桥上游中断', { module: label, err: err.message });
            try { res.destroy(err); } catch { /* ignore */ }
            resolve();
          });
          return;
        }
        if (rewriteHtml && req.method === 'GET' && /text\/html/i.test(ctype)) {
          const chunks = [];
          up.on('data', (c) => chunks.push(c));
          up.on('end', () => {
            const body = rewriteModuleHtml(Buffer.concat(chunks).toString('utf8'), prefix, roots);
            const headers = { ...outHeaders };
            delete headers['content-length'];
            headers['content-length'] = Buffer.byteLength(body);
            res.writeHead(up.statusCode || 502, headers);
            res.end(body);
            resolve();
          });
          up.on('error', (err) => {
            logger?.warn('模块桥上游中断', { module: label, err: err.message });
            try {
              res.destroy(err);
            } catch {
              /* ignore */
            }
            resolve();
          });
          return;
        }
        res.writeHead(up.statusCode || 502, outHeaders);
        up.pipe(res);
        up.on('end', resolve);
        up.on('error', (err) => {
          logger?.warn('模块桥上游中断', { module: label, err: err.message });
          try {
            res.destroy(err);
          } catch {
            /* ignore */
          }
          resolve();
        });
      });

      // 连接阶段才设超时：拿到响应头之后视频可能传几十分钟，不能有总超时
      upstream.setTimeout(20_000, () => upstream.destroy(new Error('连接模块服务超时')));
      upstream.on('error', (err) => {
        logger?.warn('模块桥请求失败', { module: label, err: err.message, path: targetPath });
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: 'MODULE_UPSTREAM_ERROR', msg: `模块 ${label} 不可用：${err.message}` }));
        } else {
          try {
            res.destroy();
          } catch {
            /* ignore */
          }
        }
        resolve();
      });

      if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
        upstream.end();
      } else {
        req.pipe(upstream);
        req.on('end', () => upstream.end());
      }
      res.on('close', () => {
        if (!res.writableEnded) upstream.destroy();
      });
    });
  };
}

/**
 * WebSocket 升级透传（LX 音乐同步、部分弹幕通道要靠它）。
 *
 * HTTP 桥只搬请求/响应，升级请求是另一条通路：握手成功后 socket 就变成裸字节流，
 * 不能再按 HTTP 解析。这里只做三件事：连上子服务、把原始握手原样写过去、双向 pipe。
 */
export function proxyUpgrade({ host = '127.0.0.1', port, prefix = '', name = '', logger = null } = {}) {
  const portOf = () => (typeof port === 'function' ? Number(port()) : Number(port));
  return function upgrade(req, socket, head, rest = '/') {
    const livePort = portOf();
    if (!livePort) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const path = rest.startsWith('/') ? rest : `/${rest}`;
    const target = net.connect(livePort, host, () => {
      const headers = { ...req.headers, host: `${host}:${livePort}` };
      // 子服务不认外层 token；把它从握手里去掉，避免 401
      delete headers.authorization;
      const lines = [`${req.method} ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined) continue;
        lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
      }
      target.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) target.write(head);
      target.pipe(socket);
      socket.pipe(target);
    });
    const fail = (err) => {
      logger?.warn('模块 WebSocket 连接失败', { module: name || prefix, err: err.message });
      try { socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
    };
    target.on('error', fail);
    socket.on('error', () => target.destroy());
    // 浏览器关页/切歌时 TCP 可能只是 close；不主动收掉子连接会把模块端口占住。
    socket.on('close', () => target.destroy());
    target.on('close', () => socket.destroy());
  };
}
