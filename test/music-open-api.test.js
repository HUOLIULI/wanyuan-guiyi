/**
 * 音乐开放 API / Scheme（V40 #15）：
 * 参数校验、错误分类、鉴权口径、进程内限流、链接与 scheme 生成、唤起页。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMusicScheme,
  buildMusicApiUrl,
  buildMusicLaunchUrl,
  buildMusicLinks,
  normalizeMusicParams,
  classifyMusicError,
  musicRateKey,
  MUSIC_OPEN_ERROR_CODES
} from '../src/core/music-open.js';
import { registerMusicOpen } from '../src/server/music-open.js';
import { isAuthFreePath } from '../src/server/auth-paths.js';
import { profilePathAllowed } from '../src/server/profiles.js';
import { resolveRequestAuth } from '../src/server/app.js';
import { AppError, ErrorCode } from '../src/core/errors.js';

function makeRouter() {
  const routes = new Map();
  return {
    routes,
    get: (p, h) => routes.set(`GET ${p}`, h),
    post: (p, h) => routes.set(`POST ${p}`, h)
  };
}

function makeCtx(overrides = {}) {
  return {
    config: { token: 'test-token', server: { musicOpenRpm: 120 }, ...(overrides.config || {}) },
    modules: {
      get: (id) => id === 'musicbox'
        ? { statusInfo: () => ({ service: { port: 12345 } }) }
        : undefined
    },
    ...overrides
  };
}

function makeReq({ token = 'test-token', ip = '1.1.1.1', headers = {} } = {}) {
  const res = { headers: {}, statusCode: 0, body: '', ended: false,
    setHeader(k, v) { this.headers[k] = v; },
    writeHead(code, h) { this.statusCode = code; Object.assign(this.headers, h || {}); },
    end(body) { this.body = String(body || ''); this.ended = true; }
  };
  return {
    headers: { host: '127.0.0.1:7788', ...headers },
    socket: { remoteAddress: ip, encrypted: false },
    wyAuth: token ? { kind: 'main', token } : { kind: 'open' },
    res
  };
}

function urlOf(pathname, query = '') {
  return new URL(`http://127.0.0.1:7788${pathname}${query ? `?${query}` : ''}`);
}

async function call(router, pathname, { query, req, method = 'GET' } = {}) {
  const handler = router.routes.get(`${method} ${pathname}`);
  if (!handler) throw new Error(`未注册：${method} ${pathname}`);
  const r = req || makeReq();
  return handler(r, urlOf(pathname, query), {});
}

function mockMusicbox(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const result = await handler(u, init);
    const status = result.status || 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => (k === 'content-type' ? 'text/html; charset=utf-8' : '') },
      text: async () => result.body || '',
      json: async () => JSON.parse(result.body || '{}')
    };
  };
  return () => { globalThis.fetch = original; };
}

test('scheme / HTTP 等价链接：编码、token 追加、extra 对象序列化', () => {
  const params = {
    q: '晴天 & 周杰伦',
    source: 'kuwo',
    id: '123',
    extra: { rid: 123 },
    token: 'tk'
  };
  const scheme = buildMusicScheme('search', params);
  assert.match(scheme, /^wanyuan:\/\/music\/search\?/);
  const parsed = new URL(scheme);
  assert.equal(parsed.searchParams.get('q'), '晴天 & 周杰伦');
  assert.equal(parsed.searchParams.get('extra'), JSON.stringify({ rid: 123 }));
  assert.equal(parsed.searchParams.get('token'), 'tk');

  const api = buildMusicApiUrl('http://host:7788/', 'play', { id: '1', source: 'qq' });
  assert.equal(api, 'http://host:7788/api/v1/music/open/play?id=1&source=qq');

  const launch = buildMusicLaunchUrl('http://host:7788', 'lyric', { id: '1' });
  assert.equal(launch, 'http://host:7788/music/launch?action=lyric&id=1');

  const links = buildMusicLinks('http://h', 'rank', { limit: 5 });
  assert.equal(links.action, 'rank');
  assert.ok(links.scheme.startsWith('wanyuan://music/rank'));
  assert.ok(links.launchUrl.includes('/music/launch'));
  assert.ok(links.apiUrl.includes('/api/v1/music/open/rank'));

  const normalized = normalizeMusicParams({ q: ' x ', empty: '', page: 2, sources: ['kuwo', 'qq'] });
  assert.equal(normalized.get('q'), 'x');
  assert.equal(normalized.get('page'), '2');
  assert.equal(normalized.get('sources'), 'kuwo,qq');
  assert.equal(normalized.get('empty'), null);

  assert.throws(() => buildMusicScheme('delete', {}), /不支持的音乐开放接口/);
});

test('错误分类：参数/版权/超时/源不可用/限流/未找到分开', () => {
  const cases = [
    [new AppError(ErrorCode.BAD_REQUEST, 'x', 400), MUSIC_OPEN_ERROR_CODES.PARAM_INVALID, 400],
    [new AppError(ErrorCode.NOT_FOUND, '该歌曲可能无版权或需要会员', 404), MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT, 404],
    [new AppError(ErrorCode.UPSTREAM_TIMEOUT, '超时', 504), MUSIC_OPEN_ERROR_CODES.TIMEOUT, 504],
    [new AppError(ErrorCode.ENGINE_ERROR, '多平台音乐服务未在运行', 503), MUSIC_OPEN_ERROR_CODES.UNAVAILABLE, 503],
    [new AppError(ErrorCode.NOT_FOUND, '没有匹配', 404), MUSIC_OPEN_ERROR_CODES.NOT_FOUND, 404],
    [new AppError(MUSIC_OPEN_ERROR_CODES.RATE_LIMITED, '限流', 429), MUSIC_OPEN_ERROR_CODES.RATE_LIMITED, 429]
  ];
  for (const [input, code, status] of cases) {
    const out = classifyMusicError(input);
    assert.equal(out.code, code);
    assert.equal(out.status, status);
  }
  const net = classifyMusicError(new TypeError('fetch failed'));
  assert.equal(net.code, MUSIC_OPEN_ERROR_CODES.UNAVAILABLE);
  assert.equal(net.status, 503);

  // 已经是开放接口业务码的错误不被二次包装。
  const mine = new AppError('MUSIC_NO_COPYRIGHT', 'x', 403);
  assert.equal(classifyMusicError(mine), mine);
});

test('限流键按令牌哈希/IP，不泄露明文 token', () => {
  const key = musicRateKey({ wyAuth: { kind: 'main', token: 'plain-secret-token' } });
  assert.match(key, /^t:[0-9a-f]{16}$/);
  assert.ok(!key.includes('plain-secret-token'));
  const ipKey = musicRateKey({ headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' }, socket: {} });
  assert.equal(ipKey, 'ip:9.9.9.9');
});

test('开放接口参数校验：search 缺词、play 缺 id+source/name 均 400', async () => {
  const router = makeRouter();
  registerMusicOpen(router, makeCtx());

  await assert.rejects(
    () => call(router, '/api/v1/music/open/search', { query: 'page=1' }),
    (e) => e.status === 400 && e.code === MUSIC_OPEN_ERROR_CODES.PARAM_INVALID
  );
  await assert.rejects(
    () => call(router, '/api/v1/music/open/play'),
    (e) => e.status === 400
  );
  await assert.rejects(
    () => call(router, '/api/v1/music/open/lyric'),
    (e) => e.status === 400
  );
  await assert.rejects(
    () => call(router, '/api/v1/music/open/playlist', { query: 'id=x' }),
    (e) => e.status === 400
  );
});

test('search 成功：返回结构化歌曲（音乐盒 HTML 解析）', async () => {
  const router = makeRouter();
  const ctx = makeCtx();
  registerMusicOpen(router, ctx);
  const restore = mockMusicbox((u) => {
    assert.equal(u.pathname, '/m/musicbox/search');
    return {
      body: `<ul><li class="song-card" data-source="kuwo" data-id="228"
        data-name="晴天" data-artist="周杰伦" data-duration="269"
        data-cover="https://img.example/a.jpg" data-extra='{"rid":228}'></li></ul>`
    };
  });
  try {
    const data = await call(router, '/api/v1/music/open/search', { query: 'q=%E6%99%B4%E5%A4%A9' });
    assert.equal(data.songs.length, 1);
    assert.equal(data.songs[0].title, '晴天');
    assert.equal(data.songs[0].source, 'kuwo');
    assert.ok(data.songs[0].id);
  } finally {
    restore();
  }
});

test('play 按 id+source 解析：无版权信号归类为 MUSIC_NO_COPYRIGHT', async () => {
  const router = makeRouter();
  registerMusicOpen(router, makeCtx());
  const restore = mockMusicbox(() => ({
    status: 200,
    body: JSON.stringify({ valid: false, msg: '该歌曲受版权保护，需要会员' })
  }));
  try {
    await assert.rejects(
      () => call(router, '/api/v1/music/open/play', { query: 'source=qq&id=1&name=晴天' }),
      (e) => e.status === 403 && e.code === MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT
    );
  } finally {
    restore();
  }
});

test('限流触发：第 4 次请求 429 并带 Retry-After（进程内、按令牌）', async () => {
  const router = makeRouter();
  const ctx = makeCtx({ config: { token: 't', server: { musicOpenRpm: 3 } } });
  registerMusicOpen(router, ctx);

  const reqs = [];
  for (let i = 0; i < 4; i += 1) {
    const req = makeReq({ token: 'rate-token' });
    reqs.push(req);
    // 前 3 次会走到上游（无模块/无网络），统一以 503 失败，但限流计数已发生。
    await call(router, '/api/v1/music/open/search', {
      query: 'q=x',
      req
    }).catch(() => {});
  }
  const limited = await call(router, '/api/v1/music/open/search', {
    query: 'q=x',
    req: makeReq({ token: 'rate-token' })
  }).then(
    () => { throw new Error('应当被限流'); },
    (e) => e
  );
  assert.equal(limited.status, 429);
  assert.equal(limited.code, MUSIC_OPEN_ERROR_CODES.RATE_LIMITED);
  const last = reqs[3].res;
  assert.ok(last.headers['retry-after']);
  // 不同令牌不共享计数。
  const other = await call(router, '/api/v1/music/open/search', {
    query: 'q=x',
    req: makeReq({ token: 'another-token' })
  }).catch((e) => e);
  assert.notEqual(other.code, MUSIC_OPEN_ERROR_CODES.RATE_LIMITED);
});

test('links 与唤起页：带当前令牌，HTML 包含 wanyuan scheme 与回退地址', async () => {
  const router = makeRouter();
  const ctx = makeCtx();
  registerMusicOpen(router, ctx);

  const links = await call(router, '/api/v1/music/open/links', {
    query: 'action=play&source=kuwo&id=9&name=晴天'
  });
  assert.ok(links.scheme.startsWith('wanyuan://music/play'));
  assert.ok(links.apiUrl.includes('token=test-token'));

  const req = makeReq();
  const page = await call(router, '/music/launch', {
    query: 'action=search&q=%E6%99%B4%E5%A4%A9',
    req
  });
  // 唤起页自行写响应，handler 返回 undefined。
  assert.equal(page, undefined);
  assert.equal(req.res.statusCode, 200);
  assert.match(req.res.body, /wanyuan:\/\/music\/search/);
  assert.match(req.res.body, /在网页音乐台打开/);
  assert.ok(req.res.headers['content-type'].includes('text/html'));
});

test('鉴权口径：开放路径不走免 token 白名单，配置档令牌被只读策略拒绝；主令牌可通过', async () => {
  assert.equal(isAuthFreePath('/api/v1/music/open/search'), false);
  assert.equal(isAuthFreePath('/music/launch'), false);
  assert.equal(profilePathAllowed('GET', '/api/v1/music/open/play', {}), false);
  assert.equal(profilePathAllowed('POST', '/api/v1/music/open/search', {}), false);

  const ctx = {
    config: { token: 'secret' },
    profiles: { authenticate: () => null }
  };
  const good = resolveRequestAuth(
    ctx,
    { headers: { authorization: 'Bearer secret' }, socket: {} },
    urlOf('/api/v1/music/open/search'),
    ''
  );
  assert.equal(good.ok, true);
  assert.equal(good.kind, 'main');

  const bad = resolveRequestAuth(
    ctx,
    { headers: {}, socket: {} },
    urlOf('/api/v1/music/open/search'),
    ''
  );
  assert.equal(bad.ok, false);

  const openCtx = { config: { token: '' }, profiles: { authenticate: () => null } };
  const noToken = resolveRequestAuth(
    openCtx,
    { headers: {}, socket: {} },
    urlOf('/api/v1/music/open/search'),
    ''
  );
  assert.equal(noToken.ok, true);
  assert.equal(noToken.kind, 'open');
});
