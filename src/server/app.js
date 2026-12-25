/**
 * HTTP 服务：把统一网关、T4 协议、CMS 兼容层、代理挂到同一个端口。
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Router, sendJson, sendJsonStable, sendText, sendBody, parseQuery, baseUrlOf, corsHeaders, authCandidates, checkAuth, authCookie, STABLE_RESPONSE, configureCors } from './http.js';
import { registerV1 } from './v1.js';
import { registerRepo } from './repo.js';
import { categoryIdOf } from '../core/taxonomy.js';
import { handleT4, findEntryByKey } from './t4.js';
import { registerPool } from './pool.js';
import { registerHealth } from './health.js';
import { registerIptv, handleTv } from './iptv.js';
import { registerSubs } from './subs.js';
import { registerCat, handleCat } from './catvod.js';
import { registerEndpoints } from './endpoints.js';
import { registerModules } from './modules.js';
import { registerAutomation } from './automation.js';
import { registerBackup } from './backup-routes.js';
import { RateLimiter, isOutboundPath } from './rate-limit.js';
import { registerClassScan } from './classes.js';
import { registerPrune } from './prune.js';
import { registerPatrol } from './patrol.js';
import { registerRevive } from './revive.js';
import { handleExport, buildT4ForRequest, buildOutletForRequest, exportOptions, buildExportPayload } from './export.js';
import { registerShells } from './shells.js';
import { hasLiveChannels } from './live-stats.js';
import { registerTaxonomy } from './taxonomy.js';
import { registerMusic } from './music.js';
import { registerMusicOpen } from './music-open.js';
import { registerMusicMv } from './music-mv.js';
import { buildSingleConfig, handleSiteApi } from './site-api.js';
import { handleCms } from './cms.js';
import { handleJddCms, handleJddPlay } from './routes/jdd.js';
import { handleDuojuCms } from './routes/duoju.js';
import { handleHgCms, handleHgPlay, hgRiskStatus } from './routes/hongguo.js';
import { registerJx, handleJxParse } from './routes/jx.js';
import { registerShelf } from './routes/shelf.js';
import { registerProfiles } from './routes/profiles.js';
import { profilePathAllowed, applyProfileScope, profileAllowsEntry } from './profiles.js';
import { renderIndex } from './admin.js';
import { renderGuide } from './guide.js';
import { renderStatus, statusHealth } from './status.js';
import { readAdminFont } from './admin-assets.js';
import { APP_HTML, APP_CSS, APP_JS } from './web.js';
import { AppError, ErrorCode, toErrorPayload } from '../core/errors.js';
import { auditToCsv } from '../core/audit.js';
import { isAuthFreePath } from './auth-paths.js';
import { assertPublicUrl, assertSafeBind } from '../core/http.js';
import { isPlaylist, rememberBase, recentPlaylistBases, rewritePlaylist } from '../core/hls.js';
import { proxyTailOf, proxyTokenOf } from '../core/proxy-path.js';

/**
 * 解析本次请求的凭据：主令牌给全权限，配置档令牌给只读订阅权限。
 * 不能把配置档令牌直接当主令牌放行，否则它就能进管理 API。
 */
export function resolveRequestAuth(ctx, req, url, pathToken = '') {
  const main = String(ctx.config?.token || '');
  if (!main) return { ok: true, kind: 'open', token: '' };
  const candidates = authCandidates(req, url, pathToken);
  if (candidates.includes(main)) return { ok: true, kind: 'main', token: main };
  for (const candidate of candidates) {
    const profile = ctx.profiles?.authenticate?.(candidate);
    if (profile) return { ok: true, kind: 'profile', profile, token: candidate };
  }
  return { ok: false, kind: 'none', token: '' };
}

export function createServer(ctx) {
  const { config, logger } = ctx;
  // CORS 策略：server.cors / 顶层 cors，默认 '*' 保持既有壳子兼容。
  configureCors(config.server?.cors !== undefined ? config.server.cors : config.cors);
  const router = new Router();
  const quota = Number(config.server?.rateLimitPerMin ?? 600);
  const rateLimiter = quota > 0 ? new RateLimiter({ limit: quota }) : null;
  registerV1(router, ctx);
  registerRepo(router, ctx);
  registerPool(router, ctx);
  registerHealth(router, ctx);
  registerIptv(router, ctx);
  registerSubs(router, ctx);
  registerCat(router, ctx);
  registerEndpoints(router, ctx);
  registerModules(router, ctx);
  registerAutomation(router, ctx);
  registerBackup(router, ctx);
  registerClassScan(router, ctx);
  registerPrune(router, ctx);
  registerPatrol(router, ctx);
  registerRevive(router, ctx);
  registerShells(router, ctx);
  registerTaxonomy(router, ctx);
  registerMusic(router, ctx);
  registerMusicOpen(router, ctx);
  registerMusicMv(router);
  registerJx(router, ctx);
  registerShelf(router, ctx);
  registerProfiles(router, ctx);
  // 模块自己声明的原生路由（/api/v1/modules/<id>/...）。模块在启动时就全部登记，
  // 启用/停用只影响动作能不能跑，不影响路由表 —— 改路由表要重启，那是壳子最烦的事。
  for (const route of ctx.modules?.routes?.() || []) router.add(route.method, route.path, route.handler);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname = url.pathname.replace(/\/+$/, '') || '/';
    // 访问日志只记原始路径（密钥段在 AccessLog 内折叠），不记查询串，避免 token 落盘。
    res.once('finish', () => {
      // 能归因到单源就记 source id：壳子排障时最想知道「到底哪个源被请求了」。
      // 只解析已知出口 key，不把任意路径当源名，也不写源地址/token。
      let sourceId = '';
      try {
        sourceId = sourceIdOfPath(ctx.registry, url.pathname);
      } catch {
        /* 源表异常不影响访问计数 */
      }
      ctx.accessLog?.record?.({
        method: req.method,
        path: url.pathname,
        status: res.statusCode,
        ms: Date.now() - started,
        source: sourceId
      });
    });
    // 所有出口共用的低风险安全头；CSP 只对管理页下发，避免影响代理/媒体响应。
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('x-frame-options', 'SAMEORIGIN');

    // 壳子的「统一代理」前缀：它会把服务里的代理端点改写成 /unified-proxy/proxy?url=…
    // 剥掉前缀照常走自己的路由，否则全部 404（现象：封面全裂、HLS 分片全裂）。
    let proxyPrefix = '';
    if (pathname === '/unified-proxy' || pathname.startsWith('/unified-proxy/')) {
      proxyPrefix = '/unified-proxy';
      pathname = pathname.slice(proxyPrefix.length).replace(/\/+$/, '') || '/';
    }

    // HEAD 与 GET 同路（壳子探测端点存在性时只发 HEAD）
    const isRead = req.method === 'GET' || req.method === 'HEAD';

    // 出口限流只数配置/单源请求；命中后仍按正常路由返回，超限才提前 429。
    if (isRead && rateLimiter && isOutboundPath(pathname)) {
      const rl = rateLimiter.hit(req.socket?.remoteAddress || 'unknown');
      res.setHeader('x-ratelimit-limit', String(rl.limit));
      res.setHeader('x-ratelimit-remaining', String(rl.remaining));
      res.setHeader('x-ratelimit-reset', String(Math.ceil(rl.resetAt / 1000)));
      if (!rl.ok) {
        res.writeHead(429, {
          ...corsHeaders(res),
          'content-type': 'application/json; charset=utf-8',
          'retry-after': String(rl.retryAfter)
        });
        res.end(JSON.stringify({ code: 429, msg: '请求过于频繁，请稍后再试', retryAfter: rl.retryAfter }));
        return;
      }
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(res));
      res.end();
      return;
    }

    res.setHeader('X-Wanyuan-Version', ctx.version || '0.1.0');

    try {
      // 路径式 token：壳子会在 api 后直接拼 ?ac=.../&wd=...，query 里的 token 容易被拼坏
      //   /t4/<token>/<key>          T4 源
      //   /api.php/provide/vod/<token>  CMS
      let pathToken = '';
      let t4Key = '';
      const t4WithToken = /^\/t4\/([^/]+)\/([^/]+)$/.exec(pathname);
      const t4Plain = /^\/t4\/([^/]+)$/.exec(pathname);
      if (t4WithToken) {
        pathToken = decodeURIComponent(t4WithToken[1]);
        t4Key = decodeURIComponent(t4WithToken[2]);
      } else if (t4Plain) {
        t4Key = decodeURIComponent(t4Plain[1]);
      }
      const cmsWithToken = /^\/api\.php\/provide\/vod\/([^/]+)$/.exec(pathname);
      if (cmsWithToken) pathToken = decodeURIComponent(cmsWithToken[1]);
      // JX 解析：/parse/<token>/<规则名>，token 走路径，壳子拼 ?url= 时不会挤坏
      const parseWithToken = /^\/parse\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (parseWithToken) pathToken = decodeURIComponent(parseWithToken[1]);
      // drpy-node 形态：/api/<源key|源名> 与 /api/<token>/<源key|源名>
      let siteTarget = '';
      let jxName = '';
      const siteWithToken = /^\/api\/([^/]+)\/([^/]+)$/.exec(pathname);
      const sitePlain = /^\/api\/([^/]+)$/.exec(pathname);
      const jxWithToken = /^\/parse\/([^/]+)\/([^/]+)$/.exec(pathname);
      const jxPlain = /^\/parse\/([^/]+)$/.exec(pathname);
      if (jxWithToken) jxName = decodeURIComponent(jxWithToken[2]);
      else if (jxPlain) jxName = decodeURIComponent(jxPlain[1]);
      if (siteWithToken && !/^v1$/i.test(siteWithToken[1])) {
        pathToken = decodeURIComponent(siteWithToken[1]);
        siteTarget = decodeURIComponent(siteWithToken[2]);
      } else if (sitePlain && !/^v1(\.|$)/i.test(sitePlain[1])) {
        siteTarget = decodeURIComponent(sitePlain[1]);
      }
      // TVBox / DSPlayer 配置：/json/all.json 或 /json/<key>.json
      const jsonFile = /^\/json\/([^/]+)$/.exec(pathname);
      // /novel/<token>/<key>  纯文本正文（给不认 novel:// 的壳）
      let novelKey = '';
      const novelFull = /^\/novel\/([^/]+)\/([^/]+)$/.exec(pathname);
      const novelPlain = /^\/novel\/([^/]+)$/.exec(pathname);
      if (novelFull) {
        pathToken = decodeURIComponent(novelFull[1]);
        novelKey = decodeURIComponent(novelFull[2]);
      } else if (novelPlain) {
        novelKey = decodeURIComponent(novelPlain[1]);
      }
      // 路径式代理 token：/proxy/<token>/x.m3u8，给丢 query 的播放器兜底
      const proxyPathToken = proxyTokenOf(pathname);
      if (proxyPathToken) pathToken = proxyPathToken;

      // ---- 可选鉴权：配置 server.token 后，除首页外一律要求路径 token、?token= 或 Bearer ----
      // 代理端点也要 token：图片/视频用 ?token=，HLS 分片用 /proxy/<token>/... 路径形态，
      // 避免播放器丢掉 query 后分片全裂。
      // 模块自带前端（djnode 的 /__jdd）把资源路径写死在根上，iframe 里的每个请求都带 token 不现实：
      // 这一类别名按模块页面处理，和 /m/<id>/ 一样只在本机服务上转发。
      const moduleWebAlias = (() => {
        for (const mod of ctx.modules?.modules?.values?.() || []) {
          const alias = String(mod.manifest?.webAlias || '').replace(/\/$/, '');
          if (alias && (pathname === alias || pathname.startsWith(`${alias}/`))) return true;
        }
        return false;
      })();
      const authFree = isAuthFreePath(pathname, moduleWebAlias);
      const auth = resolveRequestAuth(ctx, req, url, pathToken);
      req.wyAuth = auth;
      // 免鉴权的纯净出口没有带令牌时，沿用主令牌生成可用的自链接；
      // 配置档请求必须用配置档自己的令牌，不能把主令牌写进它的配置。
      const requestToken = auth.kind === 'profile'
        ? auth.token
        : (auth.kind === 'main' ? config.token : (ctx.profiles?.publicTokenValue?.() || config.token || ''));
      if (config.token && !authFree && auth.kind === 'none') {
        throw new AppError(ErrorCode.UNAUTHORIZED, '缺少或错误的访问令牌', 401);
      }
      // 免鉴权出口本来可以匿名读；但只要请求显式带了令牌，就必须校验通过。
      // 否则轮换后的旧配置档令牌会静默退回主配置，看着像还有效，还会把主令牌带出去。
      if (config.token && authFree && auth.kind === 'none' && authCandidates(req, url, pathToken).length) {
        throw new AppError(ErrorCode.UNAUTHORIZED, '访问令牌已失效或错误', 401);
      }
      // 配置档令牌是只读订阅凭据：管理 API、写操作、成人出口一律拒绝。
      if (auth.kind === 'profile' && !profilePathAllowed(req.method, pathname, auth.profile)) {
        throw new AppError(ErrorCode.FORBIDDEN, '配置档令牌只允许读取 T4 订阅与播放链路', 403);
      }
      if (auth.kind === 'profile' && auth.profile?.scope?.live === false && (pathname === '/tv' || pathname.startsWith('/tv/'))) {
        throw new AppError(ErrorCode.FORBIDDEN, '该配置档未开启直播', 403);
      }
      if (auth.kind === 'profile' && (/adult/i.test(pathname) || String(url.searchParams.get('channel') || '').toLowerCase() === 'adult')) {
        throw new AppError(ErrorCode.FORBIDDEN, '配置档令牌只能访问纯净出口', 403);
      }
      if (auth.kind === 'profile') applyProfileScope(url, auth.profile);
      // 模块前端资源是绝对路径，子请求不带 ?token=：首次带 token 打开 /m/<id>/ 时种同源 Cookie。
      // 只种模块页，不把 token 扩散到全站静态资源；HttpOnly 防脚本读取。
      if (config.token && pathname.startsWith('/m/') && req.method === 'GET'
        && url.searchParams.get('token') === config.token) {
        res.setHeader('Set-Cookie', authCookie(config.token));
      }

      // ---- LX 根路径 API：页面里写死 /api/custom-source/*、/api/user/* ----
      // 这些不是万源的源接口，不能落到 /api/<key> 的 drpy 路由；原样转给 music 子服务。
      const lxRootApi = /^\/api\/(?:custom-source|user|admin)(?:\/|$)/.test(pathname) || pathname === '/api/status';
      if (lxRootApi) {
        const lx = ctx.modules && typeof ctx.modules.get === 'function' ? ctx.modules.get('music') : null;
        if (!lx) throw new AppError(ErrorCode.NOT_FOUND, 'LX 音乐模块未安装', 404);
        await lx.handleRaw(req, res, pathname);
        return;
      }

      // ---- 出口频道：?channel=adult 或 /t4-adult.json、/json/adult.json 这类别名 ----
      // 两个出口是「同一套接口 + 不同源集合」，不是两套代码。默认纯净。
      let outletChannel = outletChannelOf(url, pathname);
      // all 出口是「按当下开放情况合并」，圣人没开就退回纯净，绝不因为文件名叫 all 就漏出去
      if (outletChannel === 'all' && !ctx.channels?.isOpen('adult')) outletChannel = 'pure';
      if (auth.kind === 'profile' && outletChannel !== 'pure') {
        throw new AppError(ErrorCode.FORBIDDEN, '配置档令牌只能访问纯净出口', 403);
      }
      const isOutlet =
        pathname === '/t4.json' ||
        pathname === '/t4-adult.json' ||
        pathname === '/t4/pure.json' ||
        pathname === '/t4/adult.json' ||
        pathname === '/t4/all.json' ||
        pathname === '/api/v1/t4.json' ||
        Boolean(jsonFile) ||
        pathname === '/api.php/provide/vod' ||
        Boolean(cmsWithToken);
      // 纯净出口免 token，但同一个 URL 加 ?channel=adult 不能绕开鉴权；
      // 否则 /t4.json?channel=adult 会变成一条白拿圣人源的旁路。
      if (config.token && isOutlet && outletChannel !== 'pure'
        && !checkAuth(req, url, config.token, pathToken)) {
        throw new AppError(ErrorCode.UNAUTHORIZED, '缺少或错误的访问令牌', 401);
      }
      if (outletChannel === 'adult' && isOutlet) ctx.channels?.assertOpen('adult');

      // ---- 静态噪音：壳子会反复探 favicon，回 204 免得刷日志 ----
      if (pathname === '/favicon.ico' || pathname === '/healthz') {
        res.writeHead(204, corsHeaders(res));
        return res.end();
      }

      // ---- 万源前端（阅读 / 音乐）----
      if (isRead && (pathname === '/app' || pathname === '/app/')) {
        res.setHeader('cache-control', 'no-store');
        return sendText(res, 200, APP_HTML, 'text/html; charset=utf-8');
      }
      if (isRead && pathname === '/app/app.css') return sendText(res, 200, APP_CSS, 'text/css; charset=utf-8');
      if (isRead && pathname === '/app/app.js') return sendText(res, 200, APP_JS, 'text/javascript; charset=utf-8');

      // ---- 新手说明：随包内置，断网可看；不带 token，避免进不去管理台时连说明也看不到 ----
      if (isRead && (pathname === '/guide' || pathname === '/guide/')) {
        res.setHeader('cache-control', 'no-store');
        return sendText(res, 200, renderGuide(ctx), 'text/html; charset=utf-8');
      }

      // ---- 公开只读状态页：不暴露 token / 源地址，给外部探活和「服务活着吗」用 ----
      if (isRead && (pathname === '/status' || pathname === '/status/')) {
        res.setHeader('cache-control', 'no-store');
        res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        await statusHealth(ctx);
        ctx.accessHistory = await ctx.accessLog?.history?.({ days: 7 }).catch(() => null) || null;
        return sendText(res, 200, renderStatus(ctx), 'text/html; charset=utf-8');
      }

      // ---- 模块自带的网页前端（根路径写死的别名，如 djnode 的 /__jdd）----
      for (const mod of ctx.modules?.modules?.values?.() || []) {
        const alias = String(mod.manifest?.webAlias || '').replace(/\/$/, '');
        if (alias && (pathname === alias || pathname.startsWith(`${alias}/`))) {
          await mod.handleRaw(req, res, pathname);
          return;
        }
      }

      // ---- 管理台字体：自托管，不走外部 CDN ----
      if (isRead && pathname.startsWith('/admin/fonts/')) {
        const font = readAdminFont(pathname.slice('/admin/fonts/'.length));
        if (!font) {
          res.writeHead(404, corsHeaders(res));
          return res.end();
        }
        // woff2 文件名带内容哈希，可以长缓存；css 是入口，必须每次回源校验
        res.setHeader('cache-control', pathname.endsWith('.css') ? 'no-cache' : 'public, max-age=31536000, immutable');
        return sendBody(res, 200, font.body, font.type);
      }

      // ---- 管理台 HLS 预览：随包自托管，页面不需要外网 CDN ----
      if (isRead && pathname === '/admin/hls.min.js') {
        const body = readFileSync(new URL('./admin/vendor/hls.min.js', import.meta.url));
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
        return sendBody(res, 200, body, 'text/javascript; charset=utf-8');
      }

      // ---- PWA：清单 / 图标 / 离线页 / Service Worker ----
      // 装入桌面后手机就是一个独立 App：图标、启动屏、离线壳都由这几个静态文件决定。
      // 这里只服务固定名单，不做目录穿透；图标文件名不带哈希，用短缓存 + ETag 由 sendBody 处理。
      if (isRead && pathname === '/admin/manifest.webmanifest') {
        const body = readFileSync(new URL('./admin/manifest.webmanifest', import.meta.url));
        res.setHeader('cache-control', 'no-cache');
        return sendBody(res, 200, body, 'application/manifest+json; charset=utf-8');
      }
      if (isRead && pathname.startsWith('/admin/pwa/')) {
        const name = pathname.slice('/admin/pwa/'.length);
        // 白名单：只认下面这几个，避免 ../ 之类的路径被拼进 readFileSync
        const PWA_FILES = {
          'icon-192.png': 'image/png',
          'icon-512.png': 'image/png',
          'icon-maskable-512.png': 'image/png',
          'apple-touch-icon.png': 'image/png',
          'offline.html': 'text/html; charset=utf-8'
        };
        const type = PWA_FILES[name];
        if (!type) {
          res.writeHead(404, corsHeaders(res));
          return res.end();
        }
        const body = readFileSync(new URL(`./admin/pwa/${name}`, import.meta.url));
        res.setHeader('cache-control', name.endsWith('.png') ? 'public, max-age=604800' : 'no-cache');
        return sendBody(res, 200, body, type);
      }
      // Service Worker 必须能从根作用域接管（默认只作用于自身目录），
      // 所以挂在 /sw.js 并用 Service-Worker-Allowed 显式放开到 /。
      if (isRead && pathname === '/sw.js') {
        const body = readFileSync(new URL('./admin/sw.js', import.meta.url));
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('service-worker-allowed', '/');
        return sendBody(res, 200, body, 'text/javascript; charset=utf-8');
      }

      // ---- 管理页 ----
      // 老入口 /admin 与 /admin/ 都 302 到根路径，避免用户按习惯访问时吃 404。
      if (isRead && (pathname === '/admin' || pathname === '/admin/')) {
        res.statusCode = 302;
        res.setHeader('location', `/${url.search || ''}`);
        res.end();
        return;
      }
      if (isRead && pathname === '/') {
        // 管理台升级后旧页面会缓存住脚本，出现「代码改了界面没变」，直接禁缓存
        res.setHeader('cache-control', 'no-store, must-revalidate');
        // 管理页是唯一带内联脚本的页面：给每次渲染一个 nonce，CSP 才不是摆设。
        // 样式仍有大量内联 style 属性，style-src 只能保留 unsafe-inline；脚本侧不放开。
        const nonce = randomBytes(18).toString('base64');
        res.setHeader(
          'content-security-policy',
          [
            "default-src 'self'",
            `script-src 'nonce-${nonce}'`,
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob: http: https:",
            "font-src 'self' data:",
            "media-src 'self' blob: http: https:",
            "connect-src 'self' http: https:",
            "frame-src 'self' http: https:",
            "worker-src 'self' blob:",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'self'"
          ].join('; ')
        );
        return sendText(res, 200, await renderIndex(ctx, { nonce }), 'text/html; charset=utf-8');
      }

      // ---- JX 解析（drpy-node /parse/:jx 同语义，响应不走统一 API 包装） ----
      if (isRead && jxName) {
        return await handleJxParse(ctx, req, res, jxName, parseQuery(url));
      }

      // ---- 导出（裸 JSON，不套 {code,msg,data}）----
      // 页面公告统一读 /api/v1/shells；这里只保留真正给壳子的裸导出。
      if (isRead && pathname.startsWith('/export/') && pathname.endsWith('.json')) {
        const out = await handleExport(ctx, pathname, url, baseUrlOf(req, config), requestToken, auth.profile);
        logger?.info('配置导出', { path: pathname, count: out.count, channel: out.channel || 'pure' });
        res.setHeader('x-wanyuan-cache', out.cacheHit ? 'hit' : 'miss');
        if (out.stale) res.setHeader('x-wanyuan-stale', '1');
        return sendJsonStable(res, 200, out.data);
      }

      // ---- T4 配置 ----
      // 与 /export/t4.json 共用同一套筛源与构建器；这里只做出口/查询参数适配，
      // 不再维护第二份“哪些源该出”的判断。
      if (isRead && (pathname === '/t4.json' || pathname === '/t4-adult.json' || pathname === '/api/v1/t4.json' || pathname === '/t4/pure.json' || pathname === '/t4/adult.json' || pathname === '/t4/all.json')) {
        const base = baseUrlOf(req, config);
        const out = await buildT4ForRequest(ctx, {
          baseUrl: base,
          query: url.searchParams,
          forcedChannel: outletChannel,
          token: requestToken,
          profile: auth.profile,
          liveUrl: auth.profile?.scope?.live === false || !hasLiveChannels(ctx) ? '' : `${base}/tv/all.txt`
        });
        // 出口配置是壳子高频轮询项：命中/未命中要让排障能看见，但不写进 JSON。
        res.setHeader('x-wanyuan-cache', out.cacheHit ? 'hit' : 'miss');
        if (out.stale) res.setHeader('x-wanyuan-stale', '1');
        res.setHeader('x-wanyuan-ms', String(Date.now() - started));
        return sendJsonStable(res, 200, out.data);
      }

      // ---- DSPlayer / TVBox 配置（drpy-node 同结构：type=4，每源一条 api） ----
      if (isRead && jsonFile) {
        const name = decodeURIComponent(jsonFile[1]).replace(/\.json$/i, '');
        const base = baseUrlOf(req, config);
        const aggregate = name === 'all' || name === 'config' || name === 'index' || name === 'pure' || name === 'adult';
        // /json 与 /export 共用同一套筛源/质量/范围，避免 TVBox 成为配置档的旁路。
        const params = new URLSearchParams(url.searchParams);
        if (!params.get('group')) {
          const cat = categoryIdOf(params.get('cat'));
          if (cat) params.set('group', cat);
        }
        const liveUrl = auth.profile?.scope?.live === false || !hasLiveChannels(ctx) ? '' : `${base}/tv/all.txt`;
        let data;
        if (aggregate) {
          const out = await buildOutletForRequest(ctx, 'tvbox', {
            baseUrl: base,
            query: params,
            forcedChannel: outletChannel,
            liveUrl,
            token: requestToken,
            profile: auth.profile
          });
          res.setHeader('x-wanyuan-cache', out.cacheHit ? 'hit' : 'miss');
          if (out.stale) res.setHeader('x-wanyuan-stale', '1');
          data = out.data;
        } else {
          const opts = await exportOptions(ctx, params, {
            baseUrl: base,
            forcedChannel: outletChannel,
            token: requestToken,
            profile: auth.profile
          });
          const entry = findEntryByKey(ctx.registry, name);
          if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${name}`, 404);
          if (auth.profile && !profileAllowsEntry(auth.profile, entry)) {
            throw new AppError(ErrorCode.FORBIDDEN, '该源不在当前配置档范围内', 403);
          }
          // 单源配置不排除体检失败，否则用户点名单条会拿到空配置。
          data = buildSingleConfig({ ...opts, registry: ctx.registry, liveUrl, exclude: null, profile: auth.profile }, name);
        }
        logger?.info('配置拉取', { path: pathname, ua: req.headers['user-agent'] || '' });
        return sendJsonStable(res, 200, data);
      }

      // ---- 电视源包：DSPlayer「源管理 → 电视源」可直接装这个 JSON ----
      // 结构按 plugin_center/market 的判定：顶层 {lives:[...]}，元素 {name,url,ua,epg}。
      // 装了它就不依赖「配置 JSON 顺带带下来的 lives」，也不会被手动源覆盖掉看不见。
      if (isRead && (pathname === '/tv/plugin.json' || pathname === '/tv/live.json')) {
        const base = baseUrlOf(req, config);
        logger?.info('电视源包拉取', { ua: req.headers['user-agent'] || '', path: pathname });
        return sendJson(res, 200, {
          name: '万源归一',
          lives: hasLiveChannels(ctx)
            ? [{ name: '万源归一', url: `${base}/tv/all.txt`, ua: '', epg: '' }]
            : []
        });
      }

      // ---- IPTV 直播出口：/tv（目录页）、/tv/all.txt|m3u、/tv/<源id>.txt|m3u ----
      if (isRead && (pathname === '/tv' || pathname.startsWith('/tv/'))) {
        const rest = pathname.replace(/^\/tv\/?/, '');
        let tvName = '';
        let tvExt = '';
        if (rest) {
          const m = /^(.*)\.(txt|m3u|m3u8)$/i.exec(rest);
          if (m) {
            tvName = decodeURIComponent(m[1]);
            tvExt = m[2].toLowerCase();
          } else {
            tvName = decodeURIComponent(rest);
          }
        }
        logger?.info('直播表拉取', { path: pathname, ua: req.headers['user-agent'] || '' });
        const out = await handleTv(ctx, tvName, tvExt, url, baseUrlOf(req, config));
        // HLS 代理的响应头（x-wanyuan-hls-cache、Cache-Control、Content-Range 等）必须透传，
        // 否则播放器拿不到分片范围、排障也看不到缓存命中。
        return sendText(res, out.status, out.body, out.type, out.headers || {});
      }

      // ---- 猫源出口：/cat（目录页）、/cat/all.json、/cat/sites ----
      if (isRead && (pathname === '/cat' || pathname.startsWith('/cat/'))) {
        const rest = pathname.replace(/^\/cat\/?/, '');
        logger?.info('猫源配置拉取', { path: pathname, ua: req.headers['user-agent'] || '' });
        const out = await handleCat(ctx, rest, url, baseUrlOf(req, config));
        return sendText(res, out.status, out.body, out.type);
      }

      // ---- 弹幕独立出口：/danmu/... 等价于 /m/danmu/... ----
      // 壳子填弹幕接口时不用带模块前缀，换模块/卸载也不影响外面的地址。
      if ((pathname === '/danmu' || pathname.startsWith('/danmu/')) && ctx.modules) {
        const rest = pathname.slice('/danmu'.length) || '/';
        await ctx.modules.handleBridge('danmu', req, res, rest);
        return;
      }

      // ---- 模块桥：/m/<模块id>/... 原样转发给被合并项目的子服务 ----
      const bridgeMatch = /^\/m\/([a-z0-9-]+)(\/.*)?$/.exec(pathname);
      if (bridgeMatch && ctx.modules) {
        const rest = `${bridgeMatch[2] || '/'}${url.search || ''}`;
        await ctx.modules.handleBridge(bridgeMatch[1], req, res, bridgeMatch[2] || '/');
        return;
      }

      // ---- drpy-node 形态的单源接口：/api/<key|源名> ----
      if (isRead && siteTarget) {
        const data = await handleSiteApi(ctx, siteTarget, parseQuery(url), baseUrlOf(req, config), requestToken, auth.profile);
        return sendJson(res, 200, data);
      }

      // ---- 代理（含壳子的 /unified-proxy 前缀，以及 /proxy/<裸相对路径> 兜底） ----
      if (isRead && (pathname === '/proxy' || pathname.startsWith('/proxy/'))) {
        return await proxyRequest(ctx, req, res, url, {
          prefix: `${proxyPrefix}/proxy`,
          tail: proxyTailOf(pathname, requestToken),
          token: requestToken
        });
      }

      // ---- 聚多多适配层：自定义 JSON → CMS，顺便给它原来的接口留了 302 解析 ----
      // `/jdd/cms/<plat>` 是给多平台源用的：一条路径钉死一个平台，壳子不必懂 t 的写法。
      if (isRead && (pathname === '/jdd/cms' || pathname.startsWith('/jdd/cms/'))) {
        const forced = pathname === '/jdd/cms' ? '' : decodeURIComponent(pathname.slice('/jdd/cms/'.length));
        const data = await handleJddCms(ctx, url, req, forced);
        return sendJson(res, 200, data);
      }
      if (isRead && pathname === '/jdd/play') {
        return await handleJddPlay(ctx, url, req, res);
      }

      // ---- 多聚三合一适配层：影院 / 剧场 JSON → CMS，进总源池与 T4 ----
      if (isRead && (pathname === '/duoju/cms/cinema' || pathname === '/duoju/cms/theatre')) {
        const kind = pathname.endsWith('/theatre') ? 'theatre' : 'cinema';
        const data = await handleDuojuCms(ctx, url, req, kind);
        return sendJson(res, 200, data);
      }

      // ---- 多平台短剧网关（hongguo）→ CMS ----
      // 默认源只登记抖音模式；上游模式、线路、登录态差异由适配层消化。
      if (isRead && pathname === '/hg/cms') {
        const data = await handleHgCms(ctx, url, req);
        return sendJson(res, 200, data);
      }
      if (isRead && pathname === '/hg/risk') {
        return sendJson(res, 200, { code: 0, msg: 'ok', data: await hgRiskStatus(ctx) });
      }
      if (isRead && pathname === '/hg/play') {
        return await handleHgPlay(ctx, url, req, res);
      }

      // ---- CMS 兼容（MacCMS 口径：成功必须 code=1，否则壳子当失败） ----
      if (isRead && (pathname === '/api.php/provide/vod' || cmsWithToken)) {
        const data = await handleCms(ctx, url, { profile: auth.profile, token: requestToken });
        return sendJson(res, 200, { code: 1, msg: '数据列表', ...data });
      }

      // ---- T4 源端点：/t4/<key> 或 /t4/<token>/<key> ----
      if (isRead && t4Key) {
        const data = await handleT4(ctx, t4Key, parseQuery(url), baseUrlOf(req, config), requestToken, auth.profile);
        return sendJson(res, 200, data);
      }

      // ---- 纯文本正文（play 的 mode=txt 落到这里） ----
      if (isRead && novelKey) {
        const entry = findEntryByKey(ctx.registry, novelKey);
        if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${novelKey}`, 404);
        const target = url.searchParams.get('f') || url.searchParams.get('url') || '';
        if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 f（章节地址）', 400);
        const content = await ctx.gateway.content(entry.id, { id: target, chapterUrl: target }, { token: requestToken });
        if (content.type === 'image') {
          return sendText(res, 200, (content.images || []).join('\n'), 'text/plain; charset=utf-8');
        }
        if (content.type === 'audio') {
          return sendText(res, 200, content.proxyUrl || content.url || '', 'text/plain; charset=utf-8');
        }
        const title = url.searchParams.get('flag') || content.title || '';
        const body = title ? `${title}\n\n${content.text || ''}` : content.text || '';
        return sendText(res, 200, body, 'text/plain; charset=utf-8');
      }

      if (isRead && pathname === '/api/v1/audit.csv') {
        const limit = Math.min(5000, Math.max(1, Number(url.searchParams.get('limit')) || 1000));
        const data = await ctx.audit?.list({
          limit,
          offset: Number(url.searchParams.get('offset')) || 0,
          action: url.searchParams.get('action') || '',
          actor: url.searchParams.get('actor') || '',
          result: url.searchParams.get('result') || '',
          q: url.searchParams.get('q') || '',
          since: url.searchParams.get('since') || 0
        }) || { rows: [] };
        res.setHeader('content-disposition', 'attachment; filename="wanyuan-audit.csv"');
        return sendText(res, 200, `\ufeff${auditToCsv(data.rows)}`, 'text/csv; charset=utf-8');
      }

      // ---- 统一 API ----
      const matched = router.match(isRead ? 'GET' : req.method, pathname);
      if (matched) {
        const data = await matched.route.handler(req, url, matched.params);
        // 个别路由（如音乐 scheme 唤起页）自行写 HTML 响应；handler 结束即跳过统一 JSON 信封。
        if (res.writableEnded) return;
        // 大表接口可在返回值上挂稳定信封，避免每次请求重新 stringify/gzip。
        if (data && typeof data === 'object' && data[STABLE_RESPONSE]) {
          return sendJsonStable(res, 200, data[STABLE_RESPONSE]);
        }
        return sendJson(res, 200, { code: 0, msg: 'ok', data });
      }

      // ---- 健康检查别名 ----
      if (isRead && pathname === '/health') {
        const data = await ctx.gateway.health();
        const proxy = String(process.env.WANYUAN_PROXY || '').trim();
        if (proxy) data.proxy = proxy;
        return sendJson(res, 200, { code: 0, msg: 'ok', data });
      }

      throw new AppError(ErrorCode.NOT_FOUND, `接口不存在：${req.method} ${pathname}`, 404);
    } catch (err) {
      const payload = toErrorPayload(err);
      const status = payload.status >= 400 && payload.status < 600 ? payload.status : 500;
      logger?.warn('请求失败', {
        method: req.method,
        path: pathname,
        status,
        code: payload.code,
        err: payload.message
      });
      return sendJson(res, status, { code: payload.code, msg: payload.message, data: null });
    } finally {
      logger?.debug('请求完成', { method: req.method, path: pathname, ms: Date.now() - started });
    }
  });

  // ---- WebSocket 升级：/m/<模块>/...（LX 音乐同步、弹幕通道）与 /danmu 别名 ----
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      // WebSocket 不走普通 HTTP 中间件，必须在这里补同一道口令；否则模块通道会绕过主鉴权。
      if (config.token && !checkAuth(req, url, config.token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      const pathname = url.pathname.replace(/\/+$/, '') || '/';
      const m = /^\/m\/([a-z0-9-]+)(\/.*)?$/.exec(pathname);
      if (m && ctx.modules) {
        ctx.modules.handleUpgrade(m[1], req, socket, head, `${m[2] || '/'}${url.search || ''}`);
        return;
      }
      if (ctx.modules && (pathname === '/danmu' || pathname.startsWith('/danmu/'))) {
        const rest = pathname.slice('/danmu'.length) || '/';
        ctx.modules.handleUpgrade('danmu', req, socket, head, `${rest}${url.search || ''}`);
        return;
      }
      socket.destroy();
    } catch {
      socket.destroy();
    }
  });

  server.keepAliveTimeout = 65_000;
  return server;
}

/** 代理端点：`q.url` 支明文/ base64，也支持 `/proxy/<裸相对路径>` 兜底。 */
function targetFromQuery(q) {
  const raw = q.url || q.u || q.target || q.href || q.p || '';
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  // 有的壳子会把地址做一次 url-safe base64
  try {
    const decoded = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    if (/^https?:\/\//i.test(decoded)) return decoded;
  } catch {
    /* 不是 base64 就当普通字符串 */
  }
  return s;
}

/**
 * 尾巴兜底：`/proxy/x.m3u8` 这种只剩相对路径的请求，拼到最近代理过的播放列表
 * 所在目录上。取不到就返回空，让调用方报「缺少 url 参数」。
 */
function resolveTail(tail) {
  const clean = String(tail || '').replace(/^\/+/, '');
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  // HLS 自包含路径：/proxy/<token>/https%3A%2F%2F... 直接还原，不依赖 recentBases
  if (/^https?%3A/i.test(clean)) {
    try {
      const decoded = decodeURIComponent(clean);
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch {
      /* 非法转义就继续走相对路径兜底 */
    }
  }
  const bases = recentPlaylistBases();
  if (!bases.length) return '';
  try {
    return new URL(clean, bases[0]).href;
  } catch {
    return '';
  }
}

/** 图床并发闸：同一 host 最多 2 个在跑，避免首屏 6 张封面把图床打出 503。 */
const imageSlots = new Map();
async function acquireImageSlot(host) {
  let st = imageSlots.get(host);
  if (!st) {
    st = { active: 0, queue: [] };
    imageSlots.set(host, st);
  }
  const take = () => {
    st.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      st.active -= 1;
      const next = st.queue.shift();
      if (next) next();
    };
  };
  if (st.active < 2) return take();
  return new Promise((resolve) => {
    st.queue.push(() => resolve(take()));
  });
}

/**
 * 媒体 CDN 的防盗链头：B 站 CDN 同时校验 UA + Referer，只带一个会 403。
 * 只按已知 CDN 域名补，不把任意请求伪装成别的站点。
 */
function mediaHeadersFor(target, headers = {}) {
  let host = '';
  try { host = new URL(target).hostname.toLowerCase(); } catch { return headers; }
  const base = {};
  if (/(^|\.)bilivideo\.com$|(^|\.)hdslb\.com$/.test(host)) {
    base['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
    base.Referer = 'https://www.bilibili.com/';
  } else if (/(^|\.)vod\.126\.net$/.test(host)) {
    base.Referer = 'https://music.163.com/';
  }
  return { ...base, ...headers };
}

/**
 * 媒体代理：图片走缓冲（可缓存），HLS 播放列表改写其中的相对地址，
 * 视频走流式（支持 Range 拖动）。
 */
async function proxyRequest(ctx, req, res, url, { prefix = '/proxy', tail = '', token = '' } = {}) {
  const q = parseQuery(url);
  const source = q.source || '';
  let target = targetFromQuery(q);

  // 壳子丢掉 query、只剩 /proxy/x.m3u8 时，用最近代理过的播放列表补回绝对地址
  if (!target && tail) {
    target = resolveTail(tail);
  }
  if (!target) {
    throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url 参数（/proxy?url=<地址>）', 400);
  }
  if (!/^https?:\/\//i.test(target)) {
    throw new AppError(ErrorCode.PROXY_BLOCKED, '只允许代理 http/https 地址', 400);
  }
  const host = new URL(target).hostname;
  await assertPublicUrl(target);

  const headers = source ? await ctx.gateway.requestHeadersFor(source, target) : {};

  // ---- HLS 播放列表：把相对路径改写成本服务的绝对地址 ----
  if (isPlaylist(target)) {
    const result = await ctx.gateway.proxy(source, target, { timeout: 20_000 });
    const buffer = Buffer.isBuffer(result.buffer) ? result.buffer : Buffer.from(String(result.buffer || ''));
    const text = buffer.toString('utf8');
    rememberBase(target);
    if (!text.includes('#EXTM3U')) {
      // 上游给的不是播放列表（有些源返回错误页 / 伪装成 m3u8 的 mp4），照原样转出去
      return sendBufferCached(res, buffer, result.contentType || 'application/octet-stream');
    }
    const body = rewritePlaylist(text, target, prefix, {
      rewriteAbsolute: String(process.env.WANYUAN_M3U8_REWRITE_ALL || '') === '1',
      token
    });
    const out = Buffer.from(body, 'utf8');
    res.writeHead(200, {
      ...corsHeaders(res),
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': out.length,
      'Cache-Control': 'no-cache'
    });
    return res.end(out);
  }

  const isMedia = /\.(mp4|m4v|flv|mkv|ts|mov|mp3|m4a|aac|webm)(\?|$)/i.test(target) || q.stream === '1';

  if (!isMedia) {
    // 图片给 6 秒：封面图床连不上时别让壳子干等 20 秒（松子漫画的图床就常年超时）。
    // 同一图床并发超过 2 个会 503，按 host 排队；失败重试一次，仍失败再用裸请求兜底。
    const release = await acquireImageSlot(host);
    let result;
    try {
      try {
        result = await ctx.gateway.proxy(source, target, { timeout: 6_000, retry: 1 });
      } catch (err) {
        if (!source) throw err;
        ctx.logger?.warn?.('封面源级代理失败，改用裸请求重试', { target, err: err?.message });
        result = await ctx.gateway.proxy('', target, { timeout: 6_000, retry: 0 });
      }
    } finally {
      release();
    }
    const type = result.contentType || 'application/octet-stream';
    return sendBufferCached(res, result.buffer, type);
  }

  // 流式转发：保留 Range / Content-Range，壳子才能秒开和拖动
  // 注意不能用 redirect:'follow'，否则 302 到内网地址会绕过上面的内网校验（SSRF）
  const mediaHeaders = mediaHeadersFor(target, headers);
  const upstream = await fetchMediaChecked(target, {
    method: req.method === 'HEAD' ? 'HEAD' : 'GET',
    headers: { ...mediaHeaders, ...(req.headers.range ? { Range: req.headers.range } : {}) }
  });
  const outHeaders = {
    ...corsHeaders(res),
    'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    'Cache-Control': 'public, max-age=3600',
    'Accept-Ranges': upstream.headers.get('accept-ranges') || 'bytes'
  };
  for (const key of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const v = upstream.headers.get(key);
    if (v) outHeaders[key] = v;
  }
  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body || req.method === 'HEAD') return res.end();

  // 流式转发的管道必须自己接住 error。
  // 之前 `Readable.fromWeb(...).pipe(res)` 在长视频被上游掐断时会抛未处理的
  // 'error' 事件，直接把整个 node 进程干掉（现象：播一会儿服务就没了）。
  const body = Readable.fromWeb(upstream.body);
  let done = false;
  const bail = (err) => {
    if (done) return;
    done = true;
    ctx.logger?.debug?.('媒体流中断', { target, err: err?.message });
    body.destroy();
    if (!res.headersSent) res.writeHead(502, corsHeaders(res));
    res.destroy();
  };
  body.on('error', bail);
  res.on('error', bail);
  // 用户拖进度条 / 退出播放时壳子会直接断连，顺手把上游也关掉
  res.on('close', () => {
    if (!done) {
      done = true;
      body.destroy();
    }
  });
  body.pipe(res);
}

/**
 * 带内网校验的媒体请求。
 *
 * 超时只到「响应头到手」为止：拿到 body 后就清掉定时器。否则长视频播到 30 秒必然
 * 被 abort，接着流里抛错把进程带走。
 */
async function fetchMediaChecked(target, { method = 'GET', headers = {}, timeoutMs = 20_000 } = {}) {
  let current = target;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    for (let hop = 0; hop < 4; hop += 1) {
      if (!/^https?:\/\//i.test(current)) {
        throw new AppError(ErrorCode.PROXY_BLOCKED, `只允许代理 http/https：${current}`, 400);
      }
      await assertPublicUrl(current);
      const res = await fetch(current, { method, headers, redirect: 'manual', signal: ctrl.signal });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        current = new URL(location, current).href;
        try {
          await res.body?.cancel();
        } catch {
          /* 丢弃重定向响应体 */
        }
        continue;
      }
      return res;
    }
    throw new AppError(ErrorCode.PROXY_BLOCKED, '重定向次数过多', 502);
  } finally {
    clearTimeout(timer);
  }
}

function sendBufferCached(res, buffer, contentType) {
  res.writeHead(200, {
    ...corsHeaders(res),
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Cache-Control': 'public, max-age=86400'
  });
  res.end(buffer);
}

export function startServer(ctx) {
  const server = createServer(ctx);
  const { config, logger } = ctx;
  // 直接调用 startServer 的入口也要过同一道安全闸门，不能只靠 CLI。
  assertSafeBind(config);
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err?.code === 'EADDRINUSE') {
        const port = Number(config.port) || 8080;
        err.message = `端口 ${port} 已被占用（可能已经有一个万源归一在跑）。` +
          `可停掉旧实例，或换端口启动：WANYUAN_PORT=${port + 1} npm start`;
      }
      reject(err);
    });
    server.listen(Number(config.port) || 8080, config.host || '127.0.0.1', () => {
      const addr = server.address();
      const proxy = String(process.env.WANYUAN_PROXY || '').trim();
      logger?.info(`万源归一已启动：http://${addr.address}:${addr.port}`, {
        config: `http://127.0.0.1:${addr.port}/json/all.json`,
        api: `http://127.0.0.1:${addr.port}/api/v1`,
        ...(proxy ? { proxy } : {})
      });
      // 发现页首屏要并发拉 8 个源，冷启动接近 10 秒；服务起来后先悄悄预热一份，
      // 用户真正点进来时通常直接命中 10 分钟缓存。
      const warm = setTimeout(() => { ctx.gateway?.discover?.({ limit: 12 }).catch(() => {}); }, 1500);
      if (warm.unref) warm.unref();
      resolve(server);
    });
  });
}


/**
 * 把出口路径映射到源 id，用于访问日志归因。
 * 只认 /t4、/api、/novel 三类单源出口；/api/v1 与配置文件出口不归因。
 */
export function sourceIdOfPath(registry, pathname = '') {
  const m = /^\/(t4|api|novel)\/(.+)$/.exec(String(pathname || ''));
  if (!m) return '';
  if (m[1] === 'api' && /^v1(?:[./]|$)/i.test(m[2])) return '';
  const segments = m[2].split('/').filter(Boolean).slice(0, 2);
  for (const seg of segments) {
    let key = seg;
    try { key = decodeURIComponent(seg); } catch { /* keep raw */ }
    const entry = findEntryByKey(registry, key);
    if (entry) return entry.id;
  }
  return '';
}


/**
 * 出口频道解析。
 *   /t4-adult.json、/json/adult.json、?channel=adult  → adult
 *   /json/pure.json、?channel=pure                    → pure
 * 其余一律纯净：默认安全，错判的代价最小。
 */

function outletChannelOf(url, pathname) {
  const q = String(url.searchParams.get('channel') || '').toLowerCase();
  if (q === 'adult') return 'adult';
  if (q === 'pure') return 'pure';
  if (pathname === '/t4-adult.json' || pathname === '/t4/adult.json') return 'adult';
  if (pathname === '/json/adult.json') return 'adult';
  if (pathname === '/t4/all.json') return 'all';
  // all = 两个出口合起来看（圣人出口关着的时候，它等价于纯净）
  if (pathname === '/json/all.json') return 'all';
  return 'pure';
}
