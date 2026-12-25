/* 管理台离线壳（PWA）。
 *
 * 设计边界——只做三件事，别的路径一律不拦：
 *   1. 同源导航请求：网络优先，断网时回缓存的上一份页面与内置离线页；
 *   2. 静态资源（字体、HLS 播放器、图标、清单）：缓存优先 + 后台刷新；
 *   3. 其余全部 bypass：/api/*、/t4*.json、/export/*、/proxy 等出口与接口
 *      绝不进缓存——壳子拿到过期源表比拿不到更糟。
 *
 * 版本号只在「要主动作废旧缓存」时改：改 SW 文件本身不重装已安装的 App，
 * 但 SW 更新后 activate 会把旧版本缓存清掉。
 */
const VERSION = 'wy-admin-v1';
const SHELL_CACHE = `${VERSION}-shell`;
const STATIC_CACHE = `${VERSION}-static`;

/** 预缓存：只放「断网也有用、且不随业务变化」的固定资源。 */
const PRECACHE = [
  '/admin/manifest.webmanifest',
  '/admin/pwa/icon-192.png',
  '/admin/pwa/icon-512.png',
  '/admin/pwa/icon-maskable-512.png',
  '/admin/pwa/apple-touch-icon.png',
  '/admin/pwa/offline.html',
  '/admin/fonts/misans.css',
  '/admin/hls.min.js'
];

/** 静态资源前缀：命中才走缓存优先。 */
const STATIC_PREFIXES = ['/admin/fonts/', '/admin/pwa/', '/admin/hls.min.js', '/admin/manifest.webmanifest'];

/** 出口与接口：命中一律 bypass，连缓存查找都不做。 */
const BYPASS_PREFIXES = ['/api/', '/export/', '/proxy', '/t4', '/cms', '/cat', '/jx', '/parse', '/m/', '/app/', '/status', '/guide'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // 逐个 add：某个资源 404 不该让整次安装失败
      await Promise.all(
        PRECACHE.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names.filter((n) => n.startsWith('wy-admin-') && !n.startsWith(VERSION)).map((n) => caches.delete(n))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skip-waiting') self.skipWaiting();
});

function isBypass(url) {
  return BYPASS_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p));
}

function isStatic(url) {
  return STATIC_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p));
}

/** 网络优先：导航要拿最新的源状态，只有断网才吃缓存。 */
async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const fresh = await fetch(request);
    if (fresh && fresh.ok) cache.put('/__shell__', fresh.clone()).catch(() => {});
    return fresh;
  } catch {
    const cached = await cache.match('/__shell__');
    if (cached) return cached;
    const offline = await cache.match('/admin/pwa/offline.html');
    if (offline) return offline;
    return new Response('离线，且没有可用的缓存页面。', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    });
  }
}

/** 静态资源：缓存优先，命中后后台刷新一次，下次打开就是新的。 */
async function cacheFirstStatic(request) {
  const cache = await caches.open(STATIC_CACHE);
  const hit = await cache.match(request);
  if (hit) {
    fetch(request)
      .then((res) => {
        if (res && res.ok) cache.put(request, res.clone());
      })
      .catch(() => {});
    return hit;
  }
  const res = await fetch(request);
  if (res && res.ok) cache.put(request, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isBypass(url)) return;

  if (request.mode === 'navigate') {
    // 只接管管理台根路径；其它导航（模块页面等）交还给浏览器。
    if (url.pathname === '/' || url.pathname === '/index.html') {
      event.respondWith(networkFirstNavigation(request));
    }
    return;
  }
  if (isStatic(url)) {
    event.respondWith(cacheFirstStatic(request));
  }
});
