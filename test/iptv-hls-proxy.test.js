import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  rewriteHlsPlaylist,
  proxyHlsResource,
  buildHlsProxyUrl,
  SegmentCache,
  filterUpstreamHeaders,
  mediaContentType,
  extOf
} from '../src/iptv/hls-proxy.js';
import { corsHeaders } from '../src/server/http.js';
import { handleTv } from '../src/server/iptv.js';
import { IptvManager } from '../src/iptv/store.js';

const PUBLIC_HOST = '8.8.8.8';

function okResponse({ status = 200, contentType = 'application/vnd.apple.mpegurl', body = '', headers = {} } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const h = new Headers({ 'content-type': contentType, ...headers });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: h,
    body: {
      getReader() {
        let done = false;
        return {
          read: async () => {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: new Uint8Array(buf) };
          },
          cancel: async () => { /* 测试里记录取消 */ }
        };
      }
    }
  };
}

async function makeManager(items) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-hls-'));
  const m = new IptvManager({ configDir: dir });
  m.state = {
    version: 2,
    sources: [{ id: 'a', name: 'a', enabled: true, items }],
    probes: {},
    overrides: {},
    proxy: { mode: 'rewrite', segmentCache: false },
    proxySecret: 'unit-secret'
  };
  return { m, dir };
}

function proxyParams(line) {
  const url = new URL(line, 'http://proxy.local');
  return {
    u: url.searchParams.get('u'),
    m: url.searchParams.get('m'),
    e: url.searchParams.get('e'),
    s: url.searchParams.get('s')
  };
}

// ---------------- 播放列表改写（纯函数） ----------------

test('rewrite：相对/绝对子列表、KEY/MAP 改写，保留 EXT-X 标签与字节范围', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720',
    'sub/index.m3u8?token=abc'
  ].join('\n');
  const out = rewriteHlsPlaylist(master, `http://${PUBLIC_HOST}/live/index.m3u8`, {
    mode: 'full', secret: 'k'
  });
  assert.match(out, /^#EXTM3U/);
  assert.match(out, /#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=1280x720/);
  const line = out.split('\n').find((l) => l.startsWith('/tv/'));
  const p = proxyParams(line);
  assert.equal(p.m, 'full');
  assert.equal(p.u, `http://${PUBLIC_HOST}/live/sub/index.m3u8?token=abc`);
  assert.ok(p.e && p.s, '签名参数应存在');

  const media = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-BYTERANGE:1234@56',
    '#EXTINF:4.0,',
    'seg-1.ts'
  ].join('\n');
  const mout = rewriteHlsPlaylist(media, `http://${PUBLIC_HOST}/live/seg/index.m3u8`, {
    mode: 'full', secret: 'k'
  });
  assert.match(mout, /#EXT-X-KEY:METHOD=AES-128,URI="\/tv\/hls\.m3u8\?[^"]*key\.bin[^"]*"/);
  assert.match(mout, /#EXT-X-MAP:URI="\/tv\/hls\.m3u8\?[^"]*init\.mp4[^"]*"/);
  assert.match(mout, /#EXT-X-BYTERANGE:1234@56/);
  assert.match(mout, /^\/tv\/hls\.m3u8\?.*seg-1\.ts/m);
  // 标签其它属性不能被破坏
  assert.match(mout, /METHOD=AES-128/);
});

test('rewrite：仅列表模式只代理子播放列表，分片/KEY/MAP 给绝对地址', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    'seg-1.ts',
    '../other/index.m3u8'
  ].join('\n');
  const out = rewriteHlsPlaylist(media, `http://${PUBLIC_HOST}/live/a/index.m3u8`, {
    mode: 'rewrite'
  });
  // 分片与 KEY 是绝对地址（不经过本服务）
  assert.ok(out.includes(`http://${PUBLIC_HOST}/live/a/seg-1.ts`));
  assert.ok(out.includes(`URI="http://${PUBLIC_HOST}/live/a/key.bin"`));
  // 上级目录的子列表仍需代理，多级 m3u8 才能继续改写
  const subLine = out.split('\n').find((l) => l.startsWith('/tv/'));
  assert.ok(subLine);
  assert.equal(proxyParams(subLine).u, `http://${PUBLIC_HOST}/live/other/index.m3u8`);
  // 模式标记为 rewrite
  assert.equal(proxyParams(subLine).m, 'rewrite');
});

test('rewrite：direct 模式原样输出绝对地址；data: URI 与非法地址不动', () => {
  const text = '#EXTM3U\nseg.ts\ndata:text/plain;base64,AAAA';
  const out = rewriteHlsPlaylist(text, `http://${PUBLIC_HOST}/a.m3u8`, { mode: 'direct' });
  assert.ok(out.includes(`http://${PUBLIC_HOST}/seg.ts`));
  assert.ok(out.includes('data:text/plain;base64,AAAA'));
  assert.ok(!out.includes('/tv/hls'));
});

test('rewrite：分片继承播放列表 query（上游鉴权参数），已有 query 不覆盖', () => {
  const out = rewriteHlsPlaylist('#EXTM3U\nseg.ts?a=1', `http://${PUBLIC_HOST}/live/index.m3u8?token=xyz`, {
    mode: 'full'
  });
  const u = proxyParams(out.split('\n').find((l) => l.startsWith('/tv/'))).u;
  assert.equal(u, `http://${PUBLIC_HOST}/live/seg.ts?a=1`);

  const out2 = rewriteHlsPlaylist('#EXTM3U\nseg.ts', `http://${PUBLIC_HOST}/live/index.m3u8?token=xyz`, {
    mode: 'full'
  });
  assert.equal(proxyParams(out2.split('\n').find((l) => l.startsWith('/tv/'))).u,
    `http://${PUBLIC_HOST}/live/seg.ts?token=xyz`);
});

// ---------------- 代理资源：安全 / 错误 / 缓存 ----------------

test('proxy：full 模式取回 m3u8 并把分片改写成代理地址，返回正确 Content-Type', async () => {
  const playlist = '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\nseg1.ts\n';
  const calls = [];
  const result = await proxyHlsResource(`http://${PUBLIC_HOST}/live/index.m3u8`, {
    mode: 'full',
    secret: '',
    fetchImpl: async (url) => {
      calls.push(url.href);
      return okResponse({ body: playlist });
    }
  });
  assert.equal(result.status, 200);
  assert.equal(result.type, 'application/vnd.apple.mpegurl; charset=utf-8');
  assert.equal(result.body.toString('utf8'), rewriteHlsPlaylist(playlist, `http://${PUBLIC_HOST}/live/index.m3u8`, { mode: 'full' }));
  assert.match(result.body.toString(), /k\.bin/);
  assert.equal(calls.length, 1);
});

test('proxy：非白名单扩展名且无有效签名被拒绝（403），且不触达上游', async () => {
  let called = false;
  await assert.rejects(
    proxyHlsResource(`http://${PUBLIC_HOST}/upload/evil.php`, {
      fetchImpl: async () => { called = true; return okResponse({ body: 'x' }); }
    }),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.extra.reason, 'extension_not_allowed');
      assert.equal(err.extra.host, PUBLIC_HOST);
      return true;
    }
  );
  assert.equal(called, false);
});

test('proxy：签名 URL 可访问非白名单资源；篡改/过期签名被拒', async () => {
  const secret = 'sig-secret';
  const target = `http://${PUBLIC_HOST}/upload/clip.bin`;
  // .bin 其实在白名单；用 .dat 验证签名兜底
  const signedTarget = `http://${PUBLIC_HOST}/upload/clip.dat`;

  // 真实 HTTP 层只把外层 ?u= 与 e/s 拆开传入代理核心。
  const callSigned = async (outerHref, extra = {}) => {
    const outer = new URL(outerHref);
    return proxyHlsResource(outer.searchParams.get('u'), {
      mode: 'full',
      secret,
      signExp: outer.searchParams.get('e'),
      signature: outer.searchParams.get('s'),
      ...extra,
      fetchImpl: extra.fetchImpl || (async () => okResponse({
        body: Buffer.from([1, 2, 3]), contentType: 'application/octet-stream'
      }))
    });
  };

  const r = await callSigned(buildHlsProxyUrl('http://proxy.local', signedTarget, 'full', { secret }));
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 3);

  const tampered = buildHlsProxyUrl('http://proxy.local', signedTarget, 'full', { secret })
    .replace(/([?&]s=)[^&]*/, '$1AA');
  await assert.rejects(callSigned(tampered), (e) => e.status === 403);

  const expired = buildHlsProxyUrl('http://proxy.local', signedTarget, 'full', {
    secret, ttlMs: -1000
  });
  await assert.rejects(callSigned(expired), (e) => e.status === 403);

  // 白名单扩展名不要求签名（即使没配密钥也能取）
  const plain = await proxyHlsResource(target, {
    mode: 'full',
    fetchImpl: async () => okResponse({ body: Buffer.from([9]), contentType: 'application/octet-stream' })
  });
  assert.equal(plain.body[0], 9);
});

test('proxy：内网/回环地址被 SSRF 闸门拒绝（403），日志 extra 带 host', async () => {
  let called = false;
  await assert.rejects(
    proxyHlsResource('http://127.0.0.1:7788/secret.m3u8', {
      fetchImpl: async () => { called = true; return okResponse({}); }
    }),
    (err) => {
      assert.equal(err.status, 403);
      assert.equal(err.extra.host, '127.0.0.1');
      return true;
    }
  );
  assert.equal(called, false);
});

test('proxy：超时归一为 504 且带 host', async () => {
  await assert.rejects(
    proxyHlsResource(`http://${PUBLIC_HOST}/slow.m3u8`, {
      timeoutMs: 1000,
      fetchImpl: async () => {
        const e = new Error('The operation was aborted due to timeout');
        e.name = 'TimeoutError';
        throw e;
      }
    }),
    (err) => {
      assert.equal(err.status, 504);
      assert.equal(err.extra.reason, 'timeout');
      assert.equal(err.extra.host, PUBLIC_HOST);
      return true;
    }
  );
});

test('proxy：上游 404 与非 m3u8 内容分别给出可行动错误（502 + 原因）', async () => {
  await assert.rejects(
    proxyHlsResource(`http://${PUBLIC_HOST}/missing.m3u8`, {
      fetchImpl: async () => okResponse({ status: 404, body: 'not found' })
    }),
    (err) => {
      assert.equal(err.status, 502);
      assert.equal(err.extra.upstreamStatus, 404);
      return true;
    }
  );

  await assert.rejects(
    proxyHlsResource(`http://${PUBLIC_HOST}/auth.m3u8`, {
      fetchImpl: async () => okResponse({
        contentType: 'text/html; charset=utf-8',
        body: '<html>login required</html>'
      })
    }),
    (err) => {
      assert.equal(err.status, 502);
      assert.equal(err.extra.reason, 'not_playlist');
      assert.match(err.message, /M3U|播放列表/);
      return true;
    }
  );
});

test('proxy：超过字节上限立即取消读取并报错（不继续堆内存）', async () => {
  let cancelled = 0;
  const res = {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'video/mp2t' }),
    body: {
      getReader() {
        let i = 0;
        return {
          read: async () => {
            i += 1;
            if (i === 1) return { done: false, value: new Uint8Array(128) };
            if (i === 2) return { done: false, value: new Uint8Array(128) };
            return { done: true, value: undefined };
          },
          cancel: async () => { cancelled += 1; }
        };
      }
    }
  };
  await assert.rejects(
    proxyHlsResource(`http://${PUBLIC_HOST}/big.ts`, {
      maxSegmentBytes: 200,
      fetchImpl: async () => res
    }),
    (err) => {
      assert.equal(err.status, 502);
      assert.match(err.message, /上限|MB/);
      return true;
    }
  );
  assert.ok(cancelled >= 1, '超限后应取消上游读取');
});

test('proxy：分片短 TTL 缓存命中与过期；缓存有字节/条目上界', async () => {
  const clock = { t: 0 };
  const cache = new SegmentCache({ ttlMs: 15_000, maxBytes: 1024, maxEntries: 2, now: () => clock.t });
  let calls = 0;
  const seg = Buffer.from([0x47, 0x01, 0x02]);
  const opts = {
    mode: 'full',
    cacheEnabled: true,
    cache,
    now: () => clock.t,
    fetchImpl: async () => { calls += 1; return okResponse({ body: seg, contentType: 'video/mp2t' }); }
  };
  const r1 = await proxyHlsResource(`http://${PUBLIC_HOST}/a.ts`, opts);
  const r2 = await proxyHlsResource(`http://${PUBLIC_HOST}/a.ts`, opts);
  assert.equal(r1.fromCache, false);
  assert.equal(r2.fromCache, true);
  assert.equal(calls, 1);
  assert.equal(r2.type, 'video/mp2t');

  clock.t = 20_000; // 超过 TTL
  const r3 = await proxyHlsResource(`http://${PUBLIC_HOST}/a.ts`, opts);
  assert.equal(r3.fromCache, false);
  assert.equal(calls, 2);

  // LRU 条目上限：2 条后最旧的被淘汰
  cache.set('x1', Buffer.alloc(10));
  cache.set('x2', Buffer.alloc(10));
  cache.set('x3', Buffer.alloc(10));
  assert.equal(cache.stats().entries, 2);
});

test('proxy：上游响应头白名单——Set-Cookie/自定义头被剥离，只留 Content-Type 等', () => {
  const headers = new Headers({
    'content-type': 'video/mp2t',
    'content-length': '3',
    'set-cookie': 'sid=secret',
    'x-internal': 'yes',
    'cache-control': 'max-age=10'
  });
  const filtered = filterUpstreamHeaders(headers);
  assert.equal(filtered['content-type'], 'video/mp2t');
  assert.equal(filtered['cache-control'], 'max-age=10');
  assert.equal('set-cookie' in filtered, false);
  assert.equal('x-internal' in filtered, false);
});

test('proxy：媒体类型按扩展名/上游 CT 推断；HTML/JSON 不会伪装成 ts', () => {
  assert.equal(mediaContentType(`http://${PUBLIC_HOST}/a.ts`), 'video/mp2t');
  assert.equal(mediaContentType(`http://${PUBLIC_HOST}/a.m4s`), 'video/mp4');
  assert.equal(mediaContentType(`http://${PUBLIC_HOST}/a.key`), 'application/octet-stream');
  assert.equal(mediaContentType(`http://${PUBLIC_HOST}/a.bin`, 'text/html'), 'application/octet-stream');
  assert.equal(extOf(`http://${PUBLIC_HOST}/a.M3U8?token=1`), 'm3u8');
});

test('CORS：统一出口带允许跨域头（播放器从网页/公网域名拉取时需要）', () => {
  assert.equal(corsHeaders()['Access-Control-Allow-Origin'], '*');
  assert.match(corsHeaders()['Access-Control-Allow-Methods'], /GET/);
});

// ---------------- 管理器导出与单频道覆盖 ----------------

test('buildM3u：默认按全局 rewrite 模式包裹 http 线路；单频道 full 覆盖；direct/旧调用不包裹', async () => {
  const { m, dir } = await makeManager([
    { group: '央视频道', name: 'CCTV1', url: `http://${PUBLIC_HOST}/live/a.m3u8` },
    { group: '央视频道', name: 'CCTV2', url: `http://${PUBLIC_HOST}/live/b.m3u8` },
    { group: '央视频道', name: 'RTMP台', url: 'rtmp://example.com/live/x' }
  ]);
  try {
    const base = 'http://127.0.0.1:7788';
    const proxy = { base, mode: 'rewrite', secret: 'unit-secret', ttlMs: 3600_000 };

    const m3u = m.buildM3u({ proxy });
    assert.match(m3u, /#EXTM3U/);
    assert.ok(m3u.includes('/tv/hls.m3u8?u='));
    assert.match(m3u, /m=rewrite/);
    // rtmp 等非 http 协议不经过 HLS 代理，原样保留
    assert.ok(m3u.includes('rtmp://example.com/live/x'));

    // CCTV2 单频道切 full
    const k2 = m.channels({ includeHidden: true }).find((c) => c.name === 'CCTV2').key;
    await m.overrideChannel(k2, { proxyMode: 'full' });
    const m3u2 = m.buildM3u({ proxy });
    const lines = m3u2.split('\n').filter((l) => l.startsWith('http') || l.startsWith('/tv'));
    const fullLine = lines.find((l) => l.includes(encodeURIComponent(`http://${PUBLIC_HOST}/live/b.m3u8`)));
    assert.match(fullLine, /m=full/);
    const rewriteLine = lines.find((l) => l.includes(encodeURIComponent(`http://${PUBLIC_HOST}/live/a.m3u8`)));
    assert.match(rewriteLine, /m=rewrite/);

    // 全局 direct：没有单频道覆盖的线路恢复直连
    const direct = m.buildM3u({ proxy: { ...proxy, mode: 'direct' } });
    const aLine = direct.split('\n').find((l) => l.includes('/live/a.m3u8'));
    assert.equal(aLine, `http://${PUBLIC_HOST}/live/a.m3u8`);
    // 但 CCTV2 的 full 单频道覆盖仍生效
    assert.match(direct, /m=full/);

    // 不传 proxy（旧调用/测试/其它消费方）行为完全不变
    const legacy = m.buildM3u();
    assert.ok(legacy.includes(`http://${PUBLIC_HOST}/live/a.m3u8`));
    assert.ok(!legacy.includes('/tv/hls.m3u8'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('代理配置：默认值、密钥不外泄、枚举/数值校验', async () => {
  const { m, dir } = await makeManager([]);
  try {
    const cfg = m.getProxyConfig();
    assert.equal(cfg.mode, 'rewrite');
    assert.equal(cfg.segmentCache, false);
    assert.equal(cfg.cacheTtlMs, 15_000);
    assert.equal(cfg.cacheMaxBytes, 64 * 1024 * 1024);
    assert.equal(cfg.secretSet, true);
    assert.equal('secret' in cfg, false, '明文密钥不能出现在配置接口');

    const saved = await m.setProxyConfig({
      mode: 'full', segmentCache: true, cacheTtlMs: 30_000, maxSegmentBytes: 10 * 1024 * 1024
    });
    assert.equal(saved.mode, 'full');
    assert.equal(saved.segmentCache, true);
    assert.equal(saved.cacheTtlMs, 30_000);
    assert.equal(saved.maxSegmentBytes, 10 * 1024 * 1024);

    await assert.rejects(m.setProxyConfig({ mode: 'nope' }), /direct|rewrite|full/);
    await assert.rejects(m.setProxyConfig({ timeoutMs: 'abc' }), /数字/);
    // 越界夹回
    const clamped = await m.setProxyConfig({ cacheTtlMs: 1, maxConcurrency: 999 });
    assert.equal(clamped.cacheTtlMs, 1000);
    assert.equal(clamped.maxConcurrency, 32);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------- HTTP 出口接线 ----------------

test('handleTv：/tv/hls.m3u8 缺少 u 返回 400；非法模式返回 400', async () => {
  const { m, dir } = await makeManager([]);
  try {
    const ctx = { iptv: m, logger: { warn() {}, info() {} } };
    await assert.rejects(
      handleTv(ctx, 'hls', 'm3u8', new URL('http://x/tv/hls.m3u8'), 'http://x'),
      (e) => e.status === 400 && /u/.test(e.message)
    );
    await assert.rejects(
      handleTv(ctx, 'hls', 'm3u8', new URL(`http://x/tv/hls.m3u8?u=${encodeURIComponent('http://8.8.8.8/a.m3u8')}&m=bogus`), 'http://x'),
      (e) => e.status === 400
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('handleTv：导出 m3u 默认带 HLS 代理地址与标准 Content-Type', async () => {
  const { m, dir } = await makeManager([
    { group: '央视频道', name: 'CCTV1', url: `http://${PUBLIC_HOST}/live/a.m3u8` }
  ]);
  try {
    const ctx = { iptv: m, logger: { warn() {}, info() {} } };
    const out = await handleTv(
      ctx, 'all', 'm3u',
      new URL('http://x/tv/all.m3u'),
      'http://x'
    );
    assert.equal(out.status, 200);
    assert.equal(out.type, 'application/vnd.apple.mpegurl; charset=utf-8');
    assert.match(out.body, /\/tv\/hls\.m3u8\?u=/);
    // ?proxy=0 可应急关闭包裹
    const raw = await handleTv(
      ctx, 'all', 'm3u',
      new URL('http://x/tv/all.m3u?proxy=0'),
      'http://x'
    );
    assert.ok(raw.body.includes(`http://${PUBLIC_HOST}/live/a.m3u8`));
    assert.ok(!raw.body.includes('/tv/hls.m3u8'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
