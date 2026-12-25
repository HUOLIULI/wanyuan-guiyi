/**
 * 音乐开放 API：给第三方播放器 / 快捷指令 / 自研脚本使用的稳定 JSON 出口，
 * 以及手机端一键唤起的 wanyuan:// scheme 与 HTTP 中转页。
 *
 * 与管理台内部接口 /api/v1/music/* 的区别：
 *   - 路径固定在 /api/v1/music/open/*，参数与错误码长期稳定（见 91-endpoints 文档）；
 *   - 默认复用主令牌鉴权（app.js 统一拦截），配置档只读令牌在 app 层被拒；
 *   - 独立的进程内限流，默认 120 次/分钟/令牌或 IP，可用 server.musicOpenRpm 或
 *     WANYUAN_MUSIC_OPEN_RPM 调整；
 *   - 错误分成 参数错 / 无版权 / 超时 / 源不可用 / 未找到 / 限流 六类。
 *
 * 边界：限流计数只在当前 Node 进程内，多实例/多 worker 不共享；
 * scheme 唤起依赖手机系统注册了 wanyuan://，未在真机验证（见交付报告）。
 */
import { RateLimiter } from './rate-limit.js';
import { withToken, baseUrlOf } from './http.js';
import {
  MUSIC_OPEN_PREFIX,
  MUSIC_LAUNCH_PATH,
  MUSIC_OPEN_ERROR_CODES,
  buildMusicLinks,
  classifyMusicError,
  musicRateKey,
  normalizeMusicParams,
  assertMusicOpenAction
} from '../core/music-open.js';
import {
  searchMusicBox,
  recommendMusicBox,
  playlistMusicBox,
  lyricsAny,
  lyricsMusicBox,
  resolveMusicBox,
  inspectMusicBox
} from './music.js';
import { AppError, ErrorCode } from '../core/errors.js';

const DEFAULT_OPEN_RPM = 120;
const LIMITER_KEY = Symbol.for('wanyuan.musicOpenLimiter');

function rpmOf(ctx) {
  // src/index.js 会把 sources.json 的 server 段展开到顶层；两种读取方式都兼容。
  const raw = ctx?.config?.server?.musicOpenRpm
    ?? ctx?.config?.musicOpenRpm
    ?? process.env.WANYUAN_MUSIC_OPEN_RPM;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_OPEN_RPM;
}

function limiterOf(ctx) {
  const rpm = rpmOf(ctx);
  // 配置热改后重建；旧桶丢弃，可接受（限流本就是软保护）。
  if (!ctx[LIMITER_KEY] || ctx[LIMITER_KEY].limit !== rpm) {
    ctx[LIMITER_KEY] = new RateLimiter({ limit: rpm, windowMs: 60_000 });
  }
  return ctx[LIMITER_KEY];
}

function applyRateLimit(req, ctx) {
  const rl = limiterOf(ctx).hit(musicRateKey(req));
  const res = req?.res;
  if (res && !res.headersSent) {
    res.setHeader('x-ratelimit-limit', String(rl.limit));
    res.setHeader('x-ratelimit-remaining', String(rl.remaining));
    res.setHeader('x-ratelimit-reset', String(Math.ceil(rl.resetAt / 1000)));
    if (!rl.ok) res.setHeader('retry-after', String(rl.retryAfter));
  }
  if (!rl.ok) {
    throw new AppError(
      MUSIC_OPEN_ERROR_CODES.RATE_LIMITED,
      `音乐开放接口限流：每分钟最多 ${rl.limit} 次，请 ${rl.retryAfter} 秒后重试`,
      429,
      { retryAfter: rl.retryAfter, limit: rl.limit }
    );
  }
}

function requireText(url, keys, label) {
  for (const key of keys) {
    const value = String(url.searchParams.get(key) || '').trim();
    if (value) return value;
  }
  throw new AppError(
    MUSIC_OPEN_ERROR_CODES.PARAM_INVALID,
    `缺少参数 ${label}`,
    400
  );
}

function optionalList(url, key) {
  return String(url.searchParams.get(key) || '').trim();
}

/** 给本机音乐模块转发地址补上当前请求令牌（外部播放器不会带 Cookie）。 */
function withCurrentToken(ctx, req, pathOrUrl) {
  const token = req?.wyAuth?.token || ctx?.config?.token || '';
  return withToken(pathOrUrl, token);
}

function absoluteOrRelative(base, path) {
  if (!base) return path;
  try {
    return new URL(path, base).href;
  } catch {
    return path;
  }
}

function baseOf(ctx, req) {
  try {
    return baseUrlOf(req, ctx.config || {});
  } catch {
    return String(ctx?.config?.publicBase || '').replace(/\/+$/, '') || '';
  }
}

async function handleSearch(ctx, _req, url) {
  const q = requireText(url, ['q', 'keywords'], 'q（搜索关键词）');
  return searchMusicBox(ctx, {
    q,
    limit: url.searchParams.get('limit') || 20,
    page: url.searchParams.get('page') || 1,
    sources: optionalList(url, 'sources')
  });
}

async function handlePlay(ctx, req, url) {
  const id = String(url.searchParams.get('id') || '').trim();
  const source = String(url.searchParams.get('source') || '').trim().toLowerCase();
  const name = String(url.searchParams.get('name') || url.searchParams.get('title') || '').trim();
  const artist = String(url.searchParams.get('artist') || '').trim();
  const album = String(url.searchParams.get('album') || '').trim();
  const extra = url.searchParams.get('extra') || '';

  const base = baseOf(ctx, req);
  if (id && source) {
    const info = await inspectMusicBox(ctx, { id, source, name, artist, album, extra });
    const playUrl = withCurrentToken(
      ctx,
      req,
      absoluteOrRelative(base, info.streamPath)
    );
    return {
      ...info,
      // 开放接口统一字段：playUrl 优先（本机转发 + Range + 令牌），directUrl 为上游临时地址。
      playUrl,
      url: playUrl,
      directUrl: info.directUrl,
      urlType: 'local-proxy'
    };
  }
  if (name) {
    // 没给稳定 id 时退化为「歌名+歌手」解析；返回的仍是可播放本机地址。
    const resolved = await resolveMusicBox(ctx, {
      name,
      artist,
      prefer: optionalList(url, 'sources'),
      limit: url.searchParams.get('limit') || 8
    });
    const streamPath = resolved.streamPath
      || `/m/musicbox/download?stream=1&${new URLSearchParams({
        id: String(resolved.boxId || resolved.id || ''),
        source: String(resolved.source || ''),
        name: resolved.title || name,
        artist: resolved.artist || artist,
        album: resolved.album || album,
        extra: JSON.stringify(resolved.extra || {})
      }).toString()}`;
    const playUrl = withCurrentToken(
      ctx,
      req,
      absoluteOrRelative(base, streamPath)
    );
    return {
      id: resolved.boxId || resolved.id || '',
      source: resolved.source || '',
      title: resolved.title || name,
      artist: resolved.artist || artist,
      album: resolved.album || album,
      duration: resolved.duration || 0,
      bitrate: resolved.bitrate || '',
      size: resolved.size || '',
      directUrl: resolved.resolvedUrl || '',
      playUrl,
      url: playUrl,
      urlType: 'local-proxy',
      matchedBy: 'name'
    };
  }
  throw new AppError(
    MUSIC_OPEN_ERROR_CODES.PARAM_INVALID,
    '播放需要 source+id（按歌曲 id 取直链），或提供 name（按歌名匹配）',
    400
  );
}

async function handleLyric(ctx, _req, url) {
  const id = String(url.searchParams.get('id') || '').trim();
  const source = String(url.searchParams.get('source') || '').trim().toLowerCase();
  const name = String(url.searchParams.get('name') || url.searchParams.get('title') || '').trim();
  const artist = String(url.searchParams.get('artist') || '').trim();
  const album = String(url.searchParams.get('album') || '').trim();
  const duration = url.searchParams.get('duration') || '';
  const extra = url.searchParams.get('extra') || '';

  if (name) {
    return lyricsAny(ctx, { id, source, name, artist, album, duration, extra });
  }
  if (id && source) {
    return lyricsMusicBox(ctx, { id, source, name: '', artist, album, extra });
  }
  throw new AppError(
    MUSIC_OPEN_ERROR_CODES.PARAM_INVALID,
    '歌词需要 name（多音源兜底），或 source+id（只取当前音源）',
    400
  );
}

async function handlePlaylist(ctx, _req, url) {
  const source = requireText(url, ['source'], 'source（音源 id）');
  const id = requireText(url, ['id'], 'id（歌单 id）');
  return playlistMusicBox(ctx, {
    source,
    id,
    name: url.searchParams.get('name') || '',
    cover: url.searchParams.get('cover') || '',
    creator: url.searchParams.get('creator') || '',
    link: url.searchParams.get('link') || ''
  });
}

async function handleRank(ctx, _req, url) {
  // 内置 musicbox 没有独立的榜单歌曲接口；/recommend 是服务端渲染的推荐/榜单歌单聚合。
  // 想要某个榜单的曲目，拿返回歌单的 source+id 再调 playlist。
  const data = await recommendMusicBox(ctx, {
    limit: url.searchParams.get('limit') || 12,
    sources: optionalList(url, 'sources'),
    refresh: String(url.searchParams.get('refresh') || '') === '1'
  });
  return {
    ...data,
    kind: 'chart-playlists',
    note: '榜单以推荐歌单形式返回；歌单内曲目请调用 playlist 接口。'
  };
}

async function handleLinks(ctx, req, url) {
  const action = assertMusicOpenAction(url.searchParams.get('action') || 'search');
  const base = baseOf(ctx, req);
  const params = Object.fromEntries(url.searchParams.entries());
  delete params.action;
  const token = req?.wyAuth?.token || ctx?.config?.token || '';
  return buildMusicLinks(base, action, token ? { ...params, token } : params);
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function handleLaunchPage(ctx, req, url) {
  const action = assertMusicOpenAction(url.searchParams.get('action') || 'play');
  const params = Object.fromEntries(url.searchParams.entries());
  delete params.action;
  const base = baseOf(ctx, req);
  const token = req?.wyAuth?.token || ctx?.config?.token || '';
  const links = buildMusicLinks(base, action, token ? { ...params, token } : params);
  const webUrl = `${base}/app?token=${encodeURIComponent(token)}#music`;
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>打开万源音乐</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px;
    background:radial-gradient(1200px 600px at 50% -10%, #241a4d 0%, #0b0a18 55%, #07060f 100%);
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; color:#e8e6ff; }
  .card { width:min(560px,100%); border:1px solid rgba(168,130,255,.28); border-radius:20px;
    padding:28px 24px; background:rgba(20,17,42,.72); backdrop-filter:blur(14px);
    box-shadow:0 24px 80px rgba(80,40,200,.28); }
  h1 { margin:0 0 8px; font-size:20px; }
  p { margin:0 0 18px; color:#a9a5d0; font-size:14px; line-height:1.7; }
  .btns { display:flex; flex-direction:column; gap:10px; }
  a.btn { display:block; text-align:center; text-decoration:none; padding:13px 16px; border-radius:12px;
    font-size:15px; font-weight:600; }
  a.primary { background:linear-gradient(135deg,#8b5cf6,#22d3ee); color:#0b0a18; }
  a.ghost { border:1px solid rgba(168,130,255,.35); color:#cfc8ff; background:rgba(139,92,246,.08); }
  pre { margin:18px 0 0; padding:12px; max-height:160px; overflow:auto; border-radius:10px;
    background:rgba(0,0,0,.35); color:#9fe9ff; font-size:12px; line-height:1.6; white-space:pre-wrap; word-break:break-all; }
  .tip { margin-top:16px; font-size:12px; color:#7d78a8; }
</style>
</head>
<body>
  <main class="card">
    <h1>正在唤起万源归一…</h1>
    <p>如果没有自动打开 App 或播放器，请点下面的按钮。也可以复制接口地址，在快捷指令 / 第三方播放器中使用。</p>
    <div class="btns">
      <a class="btn primary" href="${escapeHtml(links.scheme)}">用 wanyuan:// 打开</a>
      <a class="btn ghost" href="${escapeHtml(links.apiUrl)}">直接调用音乐接口（JSON）</a>
      <a class="btn ghost" href="${escapeHtml(webUrl)}">在网页音乐台打开</a>
    </div>
    <pre>${escapeHtml(links.apiUrl)}</pre>
    <p class="tip">若手机未安装注册了 wanyuan:// 协议的客户端，系统会提示找不到应用；HTTP 链接仍可在浏览器中使用。</p>
  </main>
  <script>
    (function () {
      var scheme = ${JSON.stringify(links.scheme)};
      try { window.location.replace(scheme); } catch (e) { /* 桌面/未注册协议时停留在本页 */ }
      setTimeout(function () { try { window.location.replace(scheme); } catch (e) {} }, 600);
    })();
  </script>
</body>
</html>`;
  const res = req.res;
  if (!res) throw new AppError(ErrorCode.INTERNAL, '当前请求不支持 HTML 响应', 500);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;"
  });
  res.end(html);
}

const HANDLERS = {
  search: handleSearch,
  play: handlePlay,
  url: handlePlay,
  lyric: handleLyric,
  playlist: handlePlaylist,
  rank: handleRank,
  links: handleLinks
};

export function registerMusicOpen(router, ctx) {
  for (const action of Object.keys(HANDLERS)) {
    router.get(`${MUSIC_OPEN_PREFIX}/${action}`, async (req, url) => {
      applyRateLimit(req, ctx);
      try {
        return await HANDLERS[action](ctx, req, url);
      } catch (err) {
        throw classifyMusicError(err);
      }
    });
  }

  // 手机一键唤起的 HTTP 中转页（不是 JSON API）。
  router.get(MUSIC_LAUNCH_PATH, async (req, url) => {
    await handleLaunchPage(ctx, req, url);
  });
}
