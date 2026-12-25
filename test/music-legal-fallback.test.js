/**
 * V53 音乐合法音源兜底 / 加密容器识别回归。
 *
 * 边界（与审计报告一致）：不做任何 .mgg/.mflac 解密，不绕过 DRM/版权控制。
 * 这里只验证：
 *   1) 加密/DRM 容器与普通明文格式能被明确分类（新错误码），不会把加密字节伪装成可播；
 *   2) 歌名解析（resolveMusicBox）在首选音源版权失败 / HTTP 410 时继续尝试下一个音源；
 *   3) 稳定 source+id 路径当前是“指定音源单跳”的契约（不跨源换源），跨源兜底走 name 解析。
 *
 * 注意：加密容器的“字节级拒绝 + 自动换源”在下载/inspect 接线完成前，
 * 由文件末尾的 test.todo 显式标记为待办；需要改 src/server/music.js（本轮白名单外）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MUSIC_OPEN_ERROR_CODES,
  classifyMusicError,
  detectMusicContainerIssue,
  isLikelyEncryptedAudioBytes
} from '../src/core/music-open.js';
import { registerMusicOpen } from '../src/server/music-open.js';
import { AppError, ErrorCode } from '../src/core/errors.js';

function makeRouter() {
  const routes = new Map();
  return {
    routes,
    get: (p, h) => routes.set(`GET ${p}`, h)
  };
}

function makeCtx() {
  return {
    config: { token: 'test-token', server: { musicOpenRpm: 120 } },
    modules: {
      get: (id) => (id === 'musicbox'
        ? { statusInfo: () => ({ service: { port: 12345 } }) }
        : undefined)
    }
  };
}

function makeReq() {
  return {
    headers: { host: '127.0.0.1:7788' },
    socket: { remoteAddress: '1.1.1.1', encrypted: false },
    wyAuth: { kind: 'main', token: 'test-token' },
    res: {
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      writeHead() {},
      end() {}
    }
  };
}

function urlOf(pathname, query = '') {
  return new URL(`http://127.0.0.1:7788${pathname}${query ? `?${query}` : ''}`);
}

async function call(router, pathname, query = '', req = makeReq()) {
  const handler = router.routes.get(`GET ${pathname}`);
  if (!handler) throw new Error(`未注册：${pathname}`);
  return handler(req, urlOf(pathname, query), {});
}

function mockMusicbox(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input) => {
    const u = input instanceof URL ? input : new URL(String(input));
    const r = await handler(u, calls);
    calls.push({ pathname: u.pathname, source: u.searchParams.get('source'), id: u.searchParams.get('id') });
    const status = r.status || 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => (k === 'content-type' ? 'text/html; charset=utf-8' : 'application/json') },
      text: async () => r.body || '',
      json: async () => JSON.parse(r.body || '{}')
    };
  };
  return {
    calls,
    restore() { globalThis.fetch = original; }
  };
}

function card(source, id, name = '晴天', artist = '周杰伦', extra = {}) {
  return `<li class="song-card" data-source="${source}" data-id="${id}"
    data-name="${name}" data-artist="${artist}" data-duration="269"
    data-extra='${JSON.stringify(extra)}'></li>`;
}

function searchHtml(...cards) {
  return `<ul>${cards.join('')}</ul>`;
}

test('加密容器信号：.mgg/.mflac/.qmc*/.kwm 后缀与 format$mgg 命中；普通 mp3/m4a 不误判', () => {
  const encryptedUrls = [
    'https://kw-er.example/a/123.mgg?bitrate$24000&format$mgg',
    'https://qq.example/x.mflac',
    'https://qq.example/y.qmc3',
    'https://kw.example/z.kwm',
    'https://kw.example/path?format$mflac&bitrate=320'
  ];
  for (const url of encryptedUrls) {
    const issue = detectMusicContainerIssue({ url });
    assert.equal(issue?.kind, 'encrypted', `应识别加密容器：${url}`);
  }
  const plain = [
    'https://kw-er.example/a/123.mp3?bitrate$320&format$mp3',
    'https://qq.example/x.m4a',
    'https://migu.example/y.flac',
    'https://example.com/preview?format=ogg'
  ];
  for (const url of plain) {
    assert.equal(detectMusicContainerIssue({ url }), null, `不应误判明文音频：${url}`);
  }
  assert.equal(
    detectMusicContainerIssue('该文件是 DRM 加密容器，无法直接播放')?.kind,
    'encrypted'
  );
  assert.equal(
    detectMusicContainerIssue({ message: 'decrypt failed: unsupported encrypted audio' })?.kind,
    'encrypted'
  );
});

test('加密字节启发式：明文魔数排除；高熵字节必须有加密声明/文案才定罪', () => {
  const id3 = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1');
  assert.equal(isLikelyEncryptedAudioBytes(id3), false);

  const randomish = Buffer.alloc(512);
  for (let i = 0; i < randomish.length; i += 1) randomish[i] = (i * 131 + 17) % 256;
  assert.equal(isLikelyEncryptedAudioBytes(randomish), true);

  // 只有高熵、没有任何加密佐证时，不允许单独把它判成 DRM（可能是其它压缩编码）。
  assert.equal(detectMusicContainerIssue({ bytes: randomish }), null);
  assert.equal(
    detectMusicContainerIssue({ bytes: randomish, encrypted: true })?.kind,
    'encrypted'
  );
  assert.equal(
    detectMusicContainerIssue({ bytes: randomish, message: 'DRM encrypted container' })?.kind,
    'encrypted'
  );
});

test('明文但解码不支持：识别为 UNSUPPORTED_FORMAT；版权文案仍优先版权分类', () => {
  assert.equal(
    detectMusicContainerIssue('unsupported audio codec in upstream response')?.kind,
    'unsupported'
  );
  assert.equal(
    detectMusicContainerIssue('返回数据格式不支持，无法解码')?.kind,
    'unsupported'
  );
  // 版权/会员语义优先，避免把“无版权”误报成格式问题。
  assert.equal(
    detectMusicContainerIssue('该歌曲受版权保护，需要会员/VIP'),
    null
  );
});

test('分类器：错误附带 .mgg 直链或 DRM 文案时给明确加密码（415），不伪装成功', () => {
  const wrapped = new AppError(
    ErrorCode.UPSTREAM_HTTP,
    '拉取失败：HTTP 403（{"message":"forbidden"}）',
    502,
    { url: 'https://kw-er.example/a/123.mgg?bitrate$24000&format$mgg' }
  );
  const out = classifyMusicError(wrapped);
  assert.equal(out.code, MUSIC_OPEN_ERROR_CODES.ENCRYPTED_CONTAINER);
  assert.equal(out.status, 415);
  assert.match(out.message, /不做解密|换其他合法音源/);

  const drm = classifyMusicError(new Error('upstream says encrypted container, decrypt required'));
  assert.equal(drm.code, MUSIC_OPEN_ERROR_CODES.ENCRYPTED_CONTAINER);
  assert.equal(drm.status, 415);

  // 普通 mp3 的 502 仍然是源不可用/上游错误，不会被加密码吞掉。
  const plain = classifyMusicError(new AppError(
    ErrorCode.UPSTREAM_HTTP,
    '拉取失败：HTTP 502',
    502,
    { url: 'https://kw.example/a.mp3?format$mp3' }
  ));
  assert.notEqual(plain.code, MUSIC_OPEN_ERROR_CODES.ENCRYPTED_CONTAINER);
  assert.equal(plain.status, 503);
});

test('分类器：musicbox 把上游 403/410 包成 503 时，仍能还原原始状态；版权文案决定 NO_COPYRIGHT', () => {
  const copyright410 = classifyMusicError(new AppError(
    ErrorCode.ENGINE_ERROR,
    '多平台音乐服务不可用：musicbox HTTP 410（该歌曲已下架，版权方要求移除）',
    503
  ));
  assert.equal(copyright410.code, MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT);
  assert.equal(copyright410.status, 410);

  const bare410 = classifyMusicError(new AppError(
    ErrorCode.ENGINE_ERROR,
    '多平台音乐服务不可用：musicbox HTTP 410',
    503
  ));
  // boxFetch 当前丢弃了响应体（src/server/music.js 非 2xx 分支只保留状态码），
  // 没有版权关键词时不能凭空升级为 NO_COPYRIGHT；这里锁定真实语义与原始状态。
  assert.equal(bare410.code, MUSIC_OPEN_ERROR_CODES.NOT_FOUND);
  assert.equal(bare410.status, 410);
});

test('兜底（name 解析）：首选酷我版权失败后继续尝试 QQ，并最终返回可播直链', async () => {
  const router = makeRouter();
  registerMusicOpen(router, makeCtx());

  const mock = mockMusicbox(async (u) => {
    if (u.pathname === '/m/musicbox/search') {
      // 酷我权重 +12、QQ +10；同名同歌手时酷我排第一（scoreCandidate）。
      return { body: searchHtml(card('kuwo', '1001'), card('qq', '2002')) };
    }
    if (u.pathname === '/m/musicbox/inspect' && u.searchParams.get('source') === 'kuwo') {
      return {
        status: 200,
        body: JSON.stringify({ valid: false, reason: 'copyright', msg: '该歌曲受版权保护，需要会员' })
      };
    }
    if (u.pathname === '/m/musicbox/inspect' && u.searchParams.get('source') === 'qq') {
      return {
        body: JSON.stringify({
          valid: true,
          url: 'https://qq.example/playable.mp3',
          bitrate: '128',
          size: '4.2 MB'
        })
      };
    }
    return { status: 404, body: '{}' };
  });

  try {
    const data = await call(router, '/api/v1/music/open/play',
      'name=%E6%99%B4%E5%A4%A9&artist=%E5%91%A8%E6%9D%B0%E4%BC%A6&limit=8');
    assert.equal(data.source, 'qq');
    assert.equal(data.directUrl, 'https://qq.example/playable.mp3');
    assert.ok(data.playUrl.includes('/m/musicbox/download'));
    const inspects = mock.calls.filter((c) => c.pathname === '/m/musicbox/inspect');
    assert.deepEqual(inspects.map((c) => c.source), ['kuwo', 'qq'], '必须按顺序尝试两个音源');
  } finally {
    mock.restore();
  }
});

test('兜底（name 解析）：首选音源 HTTP 410 也被跳过，第二个音源成功', async () => {
  const router = makeRouter();
  registerMusicOpen(router, makeCtx());

  const mock = mockMusicbox(async (u) => {
    if (u.pathname === '/m/musicbox/search') {
      return { body: searchHtml(card('kuwo', '3001'), card('migu', '4004')) };
    }
    if (u.pathname === '/m/musicbox/inspect' && u.searchParams.get('source') === 'kuwo') {
      // boxFetch 对非 2xx 直接抛错并由 resolveMusicBox 的 catch 吞掉继续。
      return { status: 410, body: 'gone' };
    }
    if (u.pathname === '/m/musicbox/inspect' && u.searchParams.get('source') === 'migu') {
      return {
        body: JSON.stringify({ valid: true, url: 'https://migu.example/a.mp3' })
      };
    }
    return { status: 404, body: '{}' };
  });

  try {
    const data = await call(router, '/api/v1/music/open/url',
      'name=%E6%99%B4%E5%A4%A9&artist=%E5%91%A8%E6%9D%B0%E4%BC%A6');
    assert.equal(data.source, 'migu');
    assert.equal(data.directUrl, 'https://migu.example/a.mp3');
  } finally {
    mock.restore();
  }
});

test('现状契约：source+id 稳定 ID 路径只解析指定音源，不跨源换源（仅 1 次 inspect）', async () => {
  const router = makeRouter();
  registerMusicOpen(router, makeCtx());

  const mock = mockMusicbox(async (u) => {
    if (u.pathname === '/m/musicbox/inspect') {
      return {
        body: JSON.stringify({ valid: false, msg: '该歌曲受版权保护，需要会员' })
      };
    }
    return { status: 404, body: '{}' };
  });

  try {
    await assert.rejects(
      () => call(router, '/api/v1/music/open/play',
        'source=kuwo&id=5005&name=%E6%99%B4%E5%A4%A9'),
      (e) => e.status === 403 && e.code === MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT
    );
    assert.equal(
      mock.calls.filter((c) => c.pathname === '/m/musicbox/search').length, 0,
      '稳定 ID 路径不会先搜索其它音源'
    );
    assert.equal(
      mock.calls.filter((c) => c.pathname === '/m/musicbox/inspect').length, 1,
      '只尝试被显式指定的音源'
    );
  } finally {
    mock.restore();
  }
});

test.todo(
  'V53 待接线（超出本轮允许文件）：inspect/download 拿到 .mgg 或高熵加密字节时，'
  + '必须抛 MUSIC_ENCRYPTED_CONTAINER(415) 并在 name 解析中把该候选视为失败、继续下一合法音源；'
  + '接线点：src/server/music.js 的 inspectMusicBox（约 500-507 行）与下载代理，'
  + '并让 resolveMusicBox 对加密候选执行与版权失败相同的 continue。'
);
