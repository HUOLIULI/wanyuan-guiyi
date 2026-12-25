/**
 * 免主服务 token 的路径白名单。
 *
 * 只放两类：
 * 1) 壳子会直填的纯净配置（T4 / TVBox / Legado），以及 LX 自有登录的网页；
 * 2) 前端静态资源和模块页别名。
 *
 * 圣人出口（/t4-adult.json、/json/adult.json 等）不在这里，必须带 token 且频道已开。
 */
const MODULE_STATIC = /^\/m\/[^/]+\/(?:assets|css|js|fonts?|img|images|static)\/.*\.(?:css|js|mjs|woff2?|ttf|otf|png|jpe?g|svg|ico|webp|map)$/i;
const MODULE_META = /^\/m\/[^/]+\/(?:manifest\.json|sw\.js)$/;

const PURE_EXPORTS = new Set([
  '/t4.json',
  '/t4/pure.json',
  '/api/v1/t4.json',
  '/json/all.json',
  '/json/pure.json',
  '/export/t4.json',
  '/export/tvbox.json',
  '/export/legado.json'
]);

export function isAuthFreePath(pathname, moduleWebAlias = false) {
  if (PURE_EXPORTS.has(pathname)) return true;
  if (MODULE_STATIC.test(pathname) || MODULE_META.test(pathname)) return true;
  if (moduleWebAlias) return true;
  if (pathname === '/m/music' || pathname.startsWith('/m/music/')) return true;
  // LX 把自己的登录/自定义源 API 写在根路径；主服务只做转发，鉴权交给 LX。
  if (/^\/api\/(?:custom-source|user|admin)(?:\/|$)/.test(pathname) || pathname === '/api/status') return true;
  if (pathname === '/') return true;
  if (pathname === '/admin/fonts' || pathname.startsWith('/admin/fonts/')) return true;
  // 管理台自托管的播放器脚本：静态资源，不含业务数据，和字体一样免 token。
  if (pathname === '/admin/hls.min.js') return true;
  // PWA 的四个静态件：清单、图标、离线页、Service Worker。
  // 浏览器加载它们时不带页面上的 ?token=（navigator.serviceWorker.register 与
  // <link rel="manifest"> 都是无凭据子请求），要 token 就等于装不了；
  // 它们本身只有图标和缓存策略，不含任何源数据，和字体同一性质。
  if (pathname === '/admin/manifest.webmanifest') return true;
  if (pathname.startsWith('/admin/pwa/')) return true;
  if (pathname === '/sw.js') return true;
  if (pathname === '/app' || pathname.startsWith('/app/')) return true;
  if (pathname === '/guide' || pathname === '/guide/') return true;
  if (pathname === '/status' || pathname === '/status/') return true;
  if (pathname === '/tv' || pathname.startsWith('/tv/')) return true;
  if (pathname === '/cat' || pathname.startsWith('/cat/')) return true;
  return pathname === '/favicon.ico' || pathname === '/healthz';
}
