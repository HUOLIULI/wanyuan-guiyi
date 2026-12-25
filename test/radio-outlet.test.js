/**
 * 电台音频出口测试：
 *   GET /api/v1/radio/list.m3u / list.txt 的分组、台标、失败/停用标注，
 *   默认排除停用、?all=1 包含停用、?via=play 改写成单台跳转，
 *   GET /play/:id 正常 302、未知 id 404、停用 403。
 *
 * 不启动真实 HTTP 服务：直接调用注册到 mock router 的 handler，
 * 用 req.socket._httpMessage 承接 writeRaw 的原始响应（与 src/server/app.js
 * 实际把 ServerResponse 挂在 socket 上的方式一致）。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RadioManager } from '../src/radio/store.js';
import { registerRadioRoutes } from '../src/server/routes/radio.js';

let dir;
let manager;
let handlers;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-radio-out-'));
  manager = new RadioManager({
    configDir: dir,
    logger: { info() {}, warn() {}, error() {} }
  });
  await manager.load();

  const news = await manager.addChannel({
    name: '新闻一台',
    group: '新闻',
    logo: 'https://img.example/news.png',
    url: 'https://a.example/live.m3u8'
  });
  const music = await manager.addChannel({
    name: '音乐台',
    group: '音乐',
    url: 'https://b.example/music.mp3'
  });
  // 新闻一台的唯一线路探测明确失败（kind 非 private、未 skipped）。
  manager.state.probes[news.streams[0].url] = {
    ok: false,
    error: 'HTTP 502',
    kind: 'http',
    ttfb: 0,
    ts: Date.now()
  };
  await manager.setEnabled(music.id, false, { by: 'admin' });
  await manager.save();

  handlers = new Map();
  const router = {
    get: (p, h) => handlers.set(`GET ${p}`, h),
    post: (p, h) => handlers.set(`POST ${p}`, h),
    delete: (p, h) => handlers.set(`DELETE ${p}`, h)
  };
  registerRadioRoutes(router, {
    configDir: dir,
    logger: { info() {}, warn() {}, error() {} },
    config: { token: '', port: 7788 }
  });
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function mockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    ended: false,
    writeHead(status, headers) {
      this.statusCode = status;
      Object.assign(this.headers, headers || {});
    },
    setHeader(k, v) { this.headers[k] = v; },
    end(chunk) {
      this.body = chunk == null ? '' : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.ended = true;
    }
  };
}

/** 从注册的静态路径/`:id` 动态模式中匹配 handler 并提取路径参数。 */
function matchRoute(method, pathname) {
  for (const [key, handler] of handlers) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    if (pattern === pathname) return { handler, params: {} };
    const names = [];
    const re = new RegExp(
      `^${pattern.replace(/:[^/]+/g, (seg) => {
        names.push(seg.slice(1));
        return '([^/]+)';
      })}$`
    );
    const mm = pathname.match(re);
    if (mm) {
      const params = {};
      names.forEach((n, i) => { params[n] = decodeURIComponent(mm[i + 1]); });
      return { handler, params };
    }
  }
  return null;
}

async function invoke(method, pathname, { query = '', params = {}, headers = {} } = {}) {
  const url = new URL(`http://127.0.0.1:7788${pathname}${query}`);
  const res = mockRes();
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:7788', ...headers },
    socket: { _httpMessage: res }
  };
  const matched = matchRoute(method, pathname);
  assert.ok(matched, `未注册路由：${method} ${pathname}`);
  const data = await matched.handler(req, url, { ...matched.params, ...params });
  return { res, data };
}

test('M3U：头部/分组/台标/失败状态与中文后缀正确，默认不含停用电台', async () => {
  const { res } = await invoke('GET', '/api/v1/radio/list.m3u');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /audio\/x-mpegurl/);
  assert.match(res.headers['cache-control'], /no-store/);

  const body = res.body;
  assert.ok(body.startsWith('#EXTM3U'), '必须以 #EXTM3U 开头');
  assert.match(body, /group-title="新闻"/);
  assert.match(body, /tvg-logo="https:\/\/img\.example\/news\.png"/);
  assert.match(body, /tvg-name="新闻一台"/);
  assert.match(body, /radio-status="failed"/);
  assert.match(body, /radio-error="HTTP 502"/);
  assert.match(body, /新闻一台（探测失败）/);
  assert.match(body, /^https:\/\/a\.example\/live\.m3u8$/m);
  assert.ok(!body.includes('音乐台'), '停用频道默认不应导出');
  assert.ok(!body.includes('radio-status="disabled"'));
});

test('M3U ?all=1：包含停用频道并显式标注 disabled 与中文后缀', async () => {
  const { res } = await invoke('GET', '/api/v1/radio/list.m3u', { query: '?all=1' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /group-title="音乐"/);
  assert.match(res.body, /radio-status="disabled"/);
  assert.match(res.body, /音乐台（已停用）/);
  // 失败标注仍然保留。
  assert.match(res.body, /新闻一台（探测失败）/);
});

test('TXT：按分组生成 #genre# 块，失败行带后缀，停用默认排除', async () => {
  const { res } = await invoke('GET', '/api/v1/radio/list.txt');
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/plain/);
  assert.match(res.body, /^新闻,#genre#$/m);
  assert.match(res.body, /^新闻一台（探测失败）,https:\/\/a\.example\/live\.m3u8$/m);
  assert.ok(!res.body.includes('音乐台'));

  const all = await invoke('GET', '/api/v1/radio/list.txt', { query: '?includeDisabled=1' });
  assert.match(all.res.body, /^音乐,#genre#$/m);
  assert.match(all.res.body, /音乐台（已停用）,https:\/\/b\.example\/music\.mp3/);
});

test('?via=play：直连地址改写为单台跳转接口（含线路序号）', async () => {
  const { res } = await invoke('GET', '/api/v1/radio/list.m3u', { query: '?via=play' });
  const id = manager.queryChannels({ pageSize: 50 }).items[0].id;
  assert.match(
    res.body,
    new RegExp(`http://127\\.0\\.0\\.1:7788/api/v1/radio/play/${id}\\?s=0`)
  );
  assert.ok(!res.body.includes('https://a.example/live.m3u8'), '不应再暴露原始直连地址');
});

test('play：正常线路 302 跳转；未知 id 404；停用 id 403', async () => {
  const news = manager.queryChannels({ status: 'failed', pageSize: 50 }).items[0];
  const ok = await invoke('GET', `/api/v1/radio/play/${news.id}`);
  assert.equal(ok.res.statusCode, 302);
  assert.equal(ok.res.headers.location, 'https://a.example/live.m3u8');

  await assert.rejects(
    invoke('GET', '/api/v1/radio/play/rdo-doesnotexist', {
      params: { id: 'rdo-doesnotexist' }
    }),
    (err) => err.status === 404 && err.code === 'NOT_FOUND'
  );

  const music = manager.queryChannels({ status: 'disabled', pageSize: 50 }).items[0];
  await assert.rejects(
    invoke('GET', `/api/v1/radio/play/${music.id}`, { params: { id: music.id } }),
    (err) => err.status === 403 && err.code === 'FORBIDDEN'
  );
});

test('JSON 源/频道接口仍走统一数据结构（路由注册与 manager 懒加载生效）', async () => {
  // JSON 路由只返回数据，HTTP 200 与统一信封由 src/server/app.js 兜底（这里不启动 HTTP 服务）。
  const sources = await invoke('GET', '/api/v1/radio/sources');
  assert.ok(Array.isArray(sources.data.sources));
  assert.equal(sources.data.stats.channels, 2);
  assert.equal(sources.data.stats.disabled, 1);

  const channels = await invoke('GET', '/api/v1/radio/channels', {
    query: '?status=failed&pageSize=10'
  });
  assert.equal(channels.data.total, 1);
  assert.equal(channels.data.items[0].name, '新闻一台');
  assert.equal(channels.data.items[0].streamCount, 1);
});
