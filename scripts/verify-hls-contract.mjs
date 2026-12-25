#!/usr/bin/env node
/**
 * V55 HLS 深验脚本：自起真实静态 HLS 上游与隔离 Wanyuan 实例，
 * 验证 direct/rewrite/full 的清单改写、响应头、分片 MISS/HIT、TS 解码和壳子导出地址。
 *
 * 固定隔离参数（按验收要求）：
 *   Wanyuan 端口 7886 / 配置目录 /tmp/wy-hls4/cfg / token hls7886
 *   HLS 上游端口 18086
 *
 * 用法：node scripts/verify-hls-contract.mjs
 * 退出码：0 全部断言通过；1 存在失败或环境不满足。
 */
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

const WY_PORT = 7886;
const UP_PORT = 18086;
const TOKEN = 'hls7886';
const RUNTIME_DIR = '/tmp/wy-hls4';
const CONFIG_DIR = path.join(RUNTIME_DIR, 'cfg');
const HLS_DIR = path.join(RUNTIME_DIR, 'upstream');
const PID_FILE = path.join(RUNTIME_DIR, 'wanyuan.pid');
const SERVER_LOG = path.join(RUNTIME_DIR, 'serve.log');
const EVIDENCE_DIR = path.join(ROOT, 'audit-stage3', 'hls-deep');

const WY_BASE = `http://127.0.0.1:${WY_PORT}`;
const UP_BASE = `http://127.0.0.1:${UP_PORT}`;
const UP_MASTER = `${UP_BASE}/master.m3u8`;
const UP_MEDIA = `${UP_BASE}/media.m3u8`;

const checks = [];
const commands = [];
const evidenceFiles = [];
let upstreamServer = null;
let serverProcess = null;
let serverLogHandle = null;
let startedAt = Date.now();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function quoteCmd(args) {
  return args.map((x) => {
    const s = String(x);
    return /[\s"'\\]/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s;
  }).join(' ');
}

function recordCommand(cmd, args, result) {
  const rec = {
    command: `${cmd} ${quoteCmd(args)}`.trim(),
    status: result.status,
    error: result.error ? String(result.error.message || result.error) : '',
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    durationMs: result.durationMs || 0
  };
  commands.push(rec);
  return rec;
}

function check(condition, name, detail = '') {
  const ok = Boolean(condition);
  checks.push({ name: String(name ?? ''), ok, detail: String(detail ?? '') });
  if (!ok) throw new Error(`断言失败：${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

async function writeEvidence(name, content, encoding = 'utf8') {
  const file = path.join(EVIDENCE_DIR, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, encoding);
  evidenceFiles.push(path.relative(ROOT, file));
  return file;
}

async function writeJsonEvidence(name, value) {
  return writeEvidence(name, `${JSON.stringify(value, null, 2)}\n`);
}

async function readTextIfExists(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return '';
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function runSync(cmd, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    ...options
  });
  result.durationMs = Date.now() - started;
  return recordCommand(cmd, args, result);
}

function runAsync(cmd, args, options = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, options.timeoutMs || 75_000);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ status: null, error, stdout, stderr, durationMs: Date.now() - started });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, error: null, stdout, stderr, durationMs: Date.now() - started });
    });
  }).then((result) => recordCommand(cmd, args, result));
}

function parseFrameCount(stderr) {
  const matches = [...String(stderr || '').matchAll(/frame=\s*(\d+)/g)];
  return matches.length ? Number(matches[matches.length - 1][1]) : 0;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (free) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(300);
    socket.once('connect', () => finish(false));
    socket.once('timeout', () => finish(true));
    socket.once('error', () => finish(true));
  });
}

function findListenerPids(port) {
  const out = execFileSync('ss', ['-ltnpH'], { encoding: 'utf8' });
  const pids = new Set();
  for (const line of out.split(/\r?\n/)) {
    if (!new RegExp(`:${port}\\b`).test(line)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) pids.add(Number(m[1]));
  }
  return [...pids];
}

async function killStaleWanyuan(port) {
  if (await isPortFree(port)) return;

  const candidates = findListenerPids(port);
  const killed = [];
  for (const pid of candidates) {
    let cmdline = '';
    let environ = '';
    try {
      cmdline = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).replaceAll('\0', ' ');
      environ = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
    } catch {
      continue;
    }
    const isOurIsolatedInstance =
      cmdline.includes(path.join(ROOT, 'src', 'index.js')) &&
      /\bserve\b/.test(cmdline) &&
      environ.includes(`WANYUAN_CONFIG=${CONFIG_DIR}\0`) &&
      environ.includes(`WANYUAN_PORT=${WY_PORT}\0`);
    if (!isOurIsolatedInstance) {
      throw new Error(
        `端口 ${port} 被非本次隔离实例占用（pid=${pid}，cmd=${cmdline.trim()}）；` +
        '为避免误杀，未自动停止。请人工确认后处理。'
      );
    }
    process.kill(pid, 'SIGTERM');
    killed.push(pid);
  }

  for (let i = 0; i < 40; i += 1) {
    if (await isPortFree(port)) break;
    await sleep(250);
  }
  if (!(await isPortFree(port))) {
    throw new Error(`已向旧隔离实例 ${killed.join(',')} 发送 SIGTERM，但端口 ${port} 仍未释放`);
  }
}

async function generateRealHls() {
  await fs.rm(HLS_DIR, { recursive: true, force: true });
  await fs.mkdir(HLS_DIR, { recursive: true });

  const args = [
    '-hide_banner', '-loglevel', 'info', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '6', '-g', '30', '-pix_fmt', 'yuv420p',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
    '-hls_flags', 'split_by_time',
    '-hls_segment_filename', 'seg-%03d.ts',
    'media.m3u8'
  ];
  const result = runSync('ffmpeg', args, { cwd: HLS_DIR });
  await writeEvidence('ffmpeg-generate.log', [
    `$ ${result.command}`,
    `status=${result.status ?? 'null'}`,
    `durationMs=${result.durationMs}`,
    '--- stdout ---', result.stdout,
    '--- stderr ---', result.stderr
  ].join('\n'));
  check(result.status === 0, 'ffmpeg 生成 HLS 成功', result.stderr.slice(-2000));

  const files = (await fs.readdir(HLS_DIR)).sort();
  const segments = files.filter((f) => /^seg-\d+\.ts$/.test(f)).sort();
  check(segments.length >= 3, `至少生成 3 个 TS 分片，实际 ${segments.length}`, segments.join(','));
  for (const seg of segments) {
    const stat = await fs.stat(path.join(HLS_DIR, seg));
    check(stat.size > 0, `${seg} 非空`, `size=${stat.size}`);
  }

  const media = await fs.readFile(path.join(HLS_DIR, 'media.m3u8'), 'utf8');
  check(/^#EXTM3U/.test(media.trimStart()), 'media.m3u8 是合法 M3U');
  check(media.includes('#EXT-X-TARGETDURATION'), 'media.m3u8 含 TARGETDURATION');

  const master = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=320x240,NAME="320p"',
    'media.m3u8',
    ''
  ].join('\n');
  await fs.writeFile(path.join(HLS_DIR, 'master.m3u8'), master);
  await writeEvidence('upstream-master.m3u8', master);
  await writeEvidence('upstream-media.m3u8', media);
  return { segments, media };
}

function startUpstream() {
  const counts = {};
  const mime = {
    '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
    '.m3u': 'application/vnd.apple.mpegurl; charset=utf-8',
    '.ts': 'video/mp2t',
    '.aac': 'audio/aac',
    '.key': 'application/octet-stream',
    '.bin': 'application/octet-stream'
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', UP_BASE);
      counts[url.pathname] = (counts[url.pathname] || 0) + 1;
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const filePath = path.resolve(HLS_DIR, rel || 'master.m3u8');
      if (filePath !== HLS_DIR && !filePath.startsWith(`${HLS_DIR}${path.sep}`)) {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      const body = await fs.readFile(filePath);
      const type = mime[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, {
        'content-type': type,
        'content-length': body.length,
        'cache-control': 'no-cache'
      });
      res.end(body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(UP_PORT, '127.0.0.1', () => {
      upstreamServer = server;
      resolve({ server, counts });
    });
  });
}

async function writeIsolatedConfig(segmentCache = true) {
  await fs.rm(CONFIG_DIR, { recursive: true, force: true });
  await fs.mkdir(CONFIG_DIR, { recursive: true });

  const sourcesConfig = {
    server: {
      host: '127.0.0.1',
      port: WY_PORT,
      token: TOKEN,
      publicBase: WY_BASE,
      allowPrivate: true,
      timeout: 15000
    },
    allowPrivate: true,
    iptv: { enabled: true },
    // 深验只需要 IPTV 出口；关闭仓库/AI/订阅/猫源/模块/巡检等，避免额外端口、外部请求和写入。
    repo: { enabled: false },
    ai: { enabled: false },
    subscriptions: { enabled: false },
    catvod: { enabled: false },
    endpoints: { enabled: false },
    modules: { enabled: false },
    automation: { enabled: false },
    patrol: { enabled: false }
  };
  await fs.writeFile(path.join(CONFIG_DIR, 'sources.json'), `${JSON.stringify(sourcesConfig, null, 2)}\n`);

  const now = new Date().toISOString();
  const iptvState = {
    version: 2,
    sources: [{
      id: 'hls-deep-local',
      name: 'HLS深验本机源',
      url: UP_MASTER,
      enabled: true,
      kind: 'm3u',
      lastSync: now,
      checkedAt: Date.now(),
      etag: '',
      lastModified: '',
      hash: 'hls-deep-fixed',
      error: '',
      errorAt: 0,
      failCount: 0,
      nextRetryAt: 0,
      history: [],
      items: [{
        name: 'HLS深验频道',
        group: '验证组',
        url: UP_MASTER,
        logo: '',
        tvgId: '',
        catchup: null
      }]
    }],
    probes: {},
    overrides: {},
    proxy: {
      mode: 'rewrite',
      segmentCache,
      cacheTtlMs: 60_000,
      cacheMaxBytes: 64 * 1024 * 1024,
      cacheMaxEntries: 256,
      maxSegmentBytes: 32 * 1024 * 1024,
      maxPlaylistBytes: 4 * 1024 * 1024,
      timeoutMs: 30_000,
      maxConcurrency: 8,
      signTtlMs: 7 * 24 * 3600 * 1000
    },
    proxySecret: crypto.randomBytes(32).toString('hex')
  };
  await fs.writeFile(path.join(CONFIG_DIR, 'iptv.json'), `${JSON.stringify(iptvState, null, 2)}\n`);
}

async function startWanyuan() {
  const logHandle = await fs.open(SERVER_LOG, 'w');
  serverLogHandle = logHandle;
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.js'), 'serve'], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      WANYUAN_CONFIG: CONFIG_DIR,
      WANYUAN_PORT: String(WY_PORT),
      WANYUAN_TOKEN: TOKEN
    },
    stdio: ['ignore', logHandle.fd, logHandle.fd]
  });
  serverProcess = child;
  await fs.writeFile(PID_FILE, String(child.pid));

  child.on('error', (err) => {
    console.error('Wanyuan 启动进程错误：', err);
  });

  const deadline = Date.now() + 45_000;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${WY_BASE}/healthz`);
      if (res.status === 204 || res.ok) return;
      lastError = `healthz status=${res.status}`;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    if (child.exitCode !== null) {
      const log = await readTextIfExists(SERVER_LOG);
      throw new Error(`Wanyuan 提前退出 code=${child.exitCode}\n${log}`);
    }
    await sleep(300);
  }
  const log = await readTextIfExists(SERVER_LOG);
  throw new Error(`Wanyuan 45s 内未就绪：${lastError}\n${log}`);
}

async function stopWanyuan() {
  if (!serverProcess) return;
  const pid = serverProcess.pid;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try { serverProcess.kill('SIGTERM'); } catch { /* already gone */ }
  }
  const exited = once(serverProcess, 'exit').catch(() => {});
  await Promise.race([
    exited,
    sleep(5_000)
  ]);
  if (serverProcess.exitCode === null) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  }
  if (serverLogHandle) {
    try { await serverLogHandle.close(); } catch { /* ignore */ }
  }
  serverProcess = null;
}

function withToken(url) {
  const u = new URL(url);
  u.searchParams.set('token', TOKEN);
  return u.toString();
}

function hlsProxyUrl(target, mode, { cache = true, token = false } = {}) {
  const u = new URL(`${WY_BASE}/tv/hls.m3u8`);
  u.searchParams.set('u', target);
  u.searchParams.set('m', mode);
  if (cache) u.searchParams.set('cache', '1');
  if (token) u.searchParams.set('token', TOKEN);
  return u.toString();
}

async function request(name, url, { token = false } = {}) {
  const finalUrl = token ? withToken(url) : url;
  const started = Date.now();
  const res = await fetch(finalUrl, { redirect: 'manual' });
  const body = Buffer.from(await res.arrayBuffer());
  const headerLines = [`HTTP/1.1 ${res.status} ${res.statusText}`.trim()];
  for (const [key, value] of res.headers.entries()) headerLines.push(`${key}: ${value}`);
  const raw = `${headerLines.join('\r\n')}\r\n\r\n`;
  await writeEvidence(`${name}.headers`, raw);
  await writeEvidence(`${name}.body`, body);
  const result = {
    name,
    url: finalUrl,
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body,
    text: body.toString('utf8'),
    durationMs: Date.now() - started
  };
  check(res.ok, `${name} HTTP 2xx`, `status=${res.status} body=${result.text.slice(0, 300)}`);
  return result;
}

function parseM3uUris(text) {
  const uris = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      for (const m of line.matchAll(/URI="([^"]*)"/gi)) {
        uris.push({ raw: m[1], tag: line.split(':', 1)[0], isTagUri: true });
      }
    } else {
      uris.push({ raw: line, tag: '', isTagUri: false });
    }
  }
  return uris;
}

function unwrapProxiedResource(absUrl) {
  // 代理地址自身路径是 /tv/hls.m3u8，但真实资源类型由查询参数 u 决定；
  // 不能用代理端点扩展名把 TS 分片误判成子清单。
  if (absUrl.pathname === '/tv/hls.m3u8') {
    const encodedUpstream = absUrl.searchParams.get('u');
    if (encodedUpstream) {
      try {
        return new URL(encodedUpstream, absUrl);
      } catch {
        /* 非法 u 时按原 URL 分类，后续请求会暴露错误。 */
      }
    }
  }
  return absUrl;
}

function isPlaylistUri(rawOrUrl, base) {
  try {
    const abs = typeof rawOrUrl === 'string' ? new URL(rawOrUrl, base) : rawOrUrl;
    const target = unwrapProxiedResource(abs);
    return /\.m3u8?$/i.test(target.pathname);
  } catch {
    return false;
  }
}

function resolveUri(raw, base) {
  return new URL(raw, base).toString();
}

function firstMediaUri(text, base) {
  const item = parseM3uUris(text).find((x) => !x.isTagUri && !isPlaylistUri(resolveUri(x.raw, base)));
  if (!item) throw new Error(`播放列表中找不到分片 URI：\n${text}`);
  return resolveUri(item.raw, base);
}

async function getCacheStats(name) {
  const res = await request(name, `${WY_BASE}/api/v1/iptv/proxy`, { token: true });
  const payload = JSON.parse(res.text);
  return payload?.data && typeof payload.data === 'object' ? payload.data : payload;
}

async function verifyPlaylistMode(mode, { segmentPath, firstSegmentUpstream }) {
  const masterUrl = hlsProxyUrl(UP_MASTER, mode, { cache: true, token: true });
  const master = await request(`${mode}-01-master`, masterUrl);
  check(master.headers['x-wanyuan-hls-mode'] === mode,
    `${mode} 主清单响应头 mode`, master.headers['x-wanyuan-hls-mode']);
  check(master.headers['x-wanyuan-hls-cache'] === 'MISS',
    `${mode} 主清单不命中分片缓存（清单每次回源）`, master.headers['x-wanyuan-hls-cache']);

  const masterUris = parseM3uUris(master.text);
  const childRaw = masterUris.find((x) => !x.isTagUri);
  check(Boolean(childRaw), `${mode} 主清单含子清单`);
  const childUrl = resolveUri(childRaw.raw, masterUrl);

  const info = { mode, masterUrl, master, childUrl, child: null, segments: [], firstSegmentUrl: '', firstSegmentBody: null };

  if (mode === 'direct') {
    check(!master.text.includes('/tv/hls.m3u8'), 'direct 主清单不出现代理路径', master.text);
    check(childUrl === UP_MEDIA, 'direct 子清单为上游绝对地址', childUrl);

    const childUpstream = await request(`${mode}-02-child-upstream`, UP_MEDIA);
    info.child = childUpstream;
    check(!childUpstream.headers['x-wanyuan-hls-mode'], 'direct 真实子清单直连上游，不带 Wanyuan 代理头');

    // 显式经过 Wanyuan 的 direct 代理仍必须返回 mode 头，便于排障。
    const explicitMedia = await request(
      `${mode}-03-media-proxy-meta`,
      hlsProxyUrl(UP_MEDIA, 'direct', { cache: true, token: true })
    );
    check(explicitMedia.headers['x-wanyuan-hls-mode'] === 'direct', 'direct 显式代理响应头');
    check(explicitMedia.headers['x-wanyuan-hls-cache'] === 'MISS', 'direct 清单缓存头为 MISS');

    const segmentUrl = firstSegmentUpstream;
    const seg1 = await request(`${mode}-04-segment-direct-1`, segmentUrl);
    const seg2 = await request(`${mode}-05-segment-direct-2`, segmentUrl);
    check(!seg1.headers['x-wanyuan-hls-cache'], 'direct 分片直连时无 Wanyuan 缓存头（代理未承载该请求）');
    check(seg1.body.equals(seg2.body), 'direct 两次分片字节一致');
    info.segments = [segmentUrl];
    info.firstSegmentUrl = segmentUrl;
    info.firstSegmentBody = seg1.body;
    return info;
  }

  const child = await request(`${mode}-02-child`, childUrl);
  info.child = child;
  check(child.headers['x-wanyuan-hls-mode'] === mode, `${mode} 子清单响应头 mode`, child.headers['x-wanyuan-hls-mode']);
  check(child.headers['x-wanyuan-hls-cache'] === 'MISS', `${mode} 子清单不命中分片缓存`, child.headers['x-wanyuan-hls-cache']);

  const childUris = parseM3uUris(child.text);
  const segmentItems = childUris.filter((x) => !x.isTagUri && !isPlaylistUri(resolveUri(x.raw, childUrl)));
  check(segmentItems.length >= 3, `${mode} 子清单至少 3 个分片`, `actual=${segmentItems.length}`);

  if (mode === 'rewrite') {
    check(!child.text.includes('/tv/hls.m3u8?'), 'rewrite 子清单中的分片不应被代理', child.text);
    for (const item of segmentItems) {
      const abs = resolveUri(item.raw, childUrl);
      check(abs.startsWith(UP_BASE), `rewrite 分片为上游绝对地址：${abs}`);
      check(!abs.includes('/tv/hls.m3u8'), `rewrite 分片不套代理：${abs}`);
    }
    const firstUrl = resolveUri(segmentItems[0].raw, childUrl);
    const direct1 = await request(`${mode}-03-segment-direct-1`, firstUrl);
    const direct2 = await request(`${mode}-04-segment-direct-2`, firstUrl);
    check(!direct1.headers['x-wanyuan-hls-cache'], 'rewrite 播放器直连分片时无 Wanyuan 缓存头');
    check(direct1.body.equals(direct2.body), 'rewrite 两次直连分片字节一致');

    // 语义上 rewrite 分片不经过代理；这里再显式调用代理并带 cache=1，
    // 证明即使请求级强制开缓存，rewrite 也不会写/读分片缓存。
    const proxyUrl = hlsProxyUrl(firstUrl, 'rewrite', { cache: true, token: true });
    const proxy1 = await request(`${mode}-05-proxy-segment-cache-1`, proxyUrl);
    const proxy2 = await request(`${mode}-06-proxy-segment-cache-2`, proxyUrl);
    check(proxy1.headers['x-wanyuan-hls-mode'] === 'rewrite', 'rewrite 显式分片代理 mode');
    check(proxy2.headers['x-wanyuan-hls-mode'] === 'rewrite', 'rewrite 显式分片代理 mode 第二次');
    check(proxy1.headers['x-wanyuan-hls-cache'] === 'MISS', 'rewrite 首次代理分片 MISS（不缓存）');
    check(proxy2.headers['x-wanyuan-hls-cache'] === 'MISS', 'rewrite 第二次代理分片仍 MISS（不缓存）');
    check(proxy1.body.equals(proxy2.body), 'rewrite 代理两次分片字节一致');

    info.segments = segmentItems.map((x) => resolveUri(x.raw, childUrl));
    info.firstSegmentUrl = firstUrl;
    info.firstSegmentBody = direct1.body;
    info.proxyCacheRequests = [proxy1, proxy2];
    return info;
  }

  // full
  for (const item of childUris) {
    const abs = resolveUri(item.raw, childUrl);
    check(abs.includes('/tv/hls.m3u8?u='), `full 清单 URI 必须代理：${item.raw}`);
    const u = new URL(abs);
    check(u.searchParams.get('m') === 'full', `full URI 携带 m=full：${abs}`);
    check(u.searchParams.get('cache') === '1', `full URI 携带 cache=1：${abs}`);
    check(u.searchParams.get('u'), `full URI 携带编码后的上游 u：${abs}`);
  }
  const firstProxyUrl = resolveUri(segmentItems[0].raw, childUrl);
  const seg1 = await request(`${mode}-03-segment-cache-1`, firstProxyUrl);
  const seg2 = await request(`${mode}-04-segment-cache-2`, firstProxyUrl);
  check(seg1.headers['x-wanyuan-hls-mode'] === 'full', 'full 分片响应 mode=full');
  check(seg2.headers['x-wanyuan-hls-mode'] === 'full', 'full 分片第二次响应 mode=full');
  check(seg1.headers['x-wanyuan-hls-cache'] === 'MISS', 'full 同一分片第一次 MISS');
  check(seg2.headers['x-wanyuan-hls-cache'] === 'HIT', 'full 同一分片第二次 HIT');
  check(seg1.body.equals(seg2.body), 'full MISS/HIT 两次分片字节一致');

  info.segments = segmentItems.map((x) => resolveUri(x.raw, childUrl));
  info.firstSegmentUrl = firstProxyUrl;
  info.firstSegmentBody = seg1.body;
  info.cacheRequests = [seg1, seg2];
  return info;
}

function ffmpegProbeAndDecode(label, segmentPath) {
  const probe = runSync('ffprobe', [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    segmentPath
  ]);
  writeEvidence(`${label}-ffprobe.stdout.json`, probe.stdout || '');
  writeEvidence(`${label}-ffprobe.stderr.txt`, probe.stderr || '');
  check(probe.status === 0, `${label} ffprobe 退出 0`, probe.stderr);

  let json;
  try {
    json = JSON.parse(probe.stdout);
  } catch (err) {
    throw new Error(`${label} ffprobe 输出不是 JSON：${err.message}`);
  }
  const formatName = String(json.format?.format_name || '');
  const video = (json.streams || []).find((s) => s.codec_type === 'video');
  const audio = (json.streams || []).find((s) => s.codec_type === 'audio');
  check(/mpegts/.test(formatName), `${label} 容器识别为 mpegts`, formatName);
  check(video?.codec_name === 'h264', `${label} 视频编码为 h264`, JSON.stringify(video));
  check(audio?.codec_name === 'aac', `${label} 音频编码为 aac`, JSON.stringify(audio));

  const decode = runSync('ffmpeg', [
    '-hide_banner', '-nostdin', '-y',
    '-i', segmentPath,
    '-t', '2',
    '-f', 'null', '-'
  ], { timeout: 60_000 });
  writeEvidence(`${label}-ffmpeg-decode.log`, [
    `$ ${decode.command}`,
    `status=${decode.status}`,
    `durationMs=${decode.durationMs}`,
    '--- stdout ---', decode.stdout,
    '--- stderr ---', decode.stderr
  ].join('\n'));
  check(decode.status === 0, `${label} ffmpeg -t 2 -f null 退出 0`, decode.stderr.slice(-3000));
  const frames = parseFrameCount(decode.stderr);
  check(frames > 0, `${label} 解出帧数 > 0`, `frames=${frames}`);
  return { formatName, video, audio, frames, decodeStatus: decode.status };
}

async function ffmpegNetworkPlay(label, url) {
  const result = await runAsync('ffmpeg', [
    '-hide_banner', '-nostdin', '-y',
    '-rw_timeout', '10000000',
    '-i', url,
    '-t', '2',
    '-f', 'null', '-'
  ], { timeoutMs: 75_000 });
  writeEvidence(`${label}-ffmpeg-network.log`, [
    `$ ${result.command}`,
    `status=${result.status}`,
    `durationMs=${result.durationMs}`,
    '--- stdout ---', result.stdout,
    '--- stderr ---', result.stderr
  ].join('\n'));
  check(result.status === 0, `${label} 网络 HLS 解码退出 0`, result.stderr.slice(-3000));
  const frames = parseFrameCount(result.stderr);
  check(frames > 0, `${label} 网络播放解出帧数 > 0`, `frames=${frames}`);
  return { frames, status: result.status, url };
}

async function verifyShellExports(results) {
  const txt = await request('shell-01-tv-all.txt', `${WY_BASE}/tv/all.txt`, { token: true });
  const txtLine = txt.text.split(/\r?\n/).find((line) => /^[^,]+,https?:\/\//.test(line));
  check(Boolean(txtLine), '/tv/all.txt 至少有一条直播线路', txt.text.slice(0, 500));
  const directLineUrl = txtLine.split(',').slice(1).join(',').trim();
  check(directLineUrl === UP_MASTER, '/tv/all.txt 线路指向本机真实 master', directLineUrl);

  const m3uFull = await request(
    'shell-02-tv-all-full.m3u',
    `${WY_BASE}/tv/all.m3u?m=full&cache=1`,
    { token: true }
  );
  const fullLine = m3uFull.text.split(/\r?\n/).find((line) => line.startsWith('http'));
  check(Boolean(fullLine), 'full 导出 M3U 含代理线路', m3uFull.text);
  const fullUrl = fullLine.trim();
  const fullParsed = new URL(fullUrl);
  check(fullParsed.pathname === '/tv/hls.m3u8', 'full 导出地址是 HLS 代理端点', fullUrl);
  check(fullParsed.searchParams.get('m') === 'full', 'full 导出线路 m=full', fullUrl);
  check(fullParsed.searchParams.get('u') === UP_MASTER, 'full 导出地址编码了原始 master', fullUrl);

  const m3uRewrite = await request(
    'shell-03-tv-all-rewrite.m3u',
    `${WY_BASE}/tv/all.m3u?m=rewrite&cache=1`,
    { token: true }
  );
  const rewriteLine = m3uRewrite.text.split(/\r?\n/).find((line) => line.startsWith('http'));
  check(Boolean(rewriteLine), 'rewrite 导出 M3U 含代理线路', m3uRewrite.text);
  const rewriteUrl = rewriteLine.trim();
  const rewriteParsed = new URL(rewriteUrl);
  check(rewriteParsed.pathname === '/tv/hls.m3u8', 'rewrite 导出地址是 HLS 代理端点', rewriteUrl);
  check(rewriteParsed.searchParams.get('m') === 'rewrite', 'rewrite 导出线路 m=rewrite', rewriteUrl);

  const t4 = await request('shell-04-t4.json', `${WY_BASE}/t4.json`, { token: true });
  let t4Json;
  try {
    t4Json = JSON.parse(t4.text);
  } catch (err) {
    throw new Error(`/t4.json 不是合法 JSON：${err.message}`);
  }
  check(Array.isArray(t4Json.lives), 'T4 JSON 含 lives 数组', JSON.stringify(t4Json.lives));
  const firstLive = t4Json.lives[0] || {};
  check(firstLive.url === `${WY_BASE}/tv/all.txt`, 'T4 lives[0].url 指向 /tv/all.txt', firstLive.url);
  check(firstLive.type === 0, 'T4 lives type=0（DIYP/txt 口径）', String(firstLive.type));
  check(firstLive.playerType === 1, 'T4 lives playerType=1（播放器直连）', String(firstLive.playerType));
  await writeJsonEvidence('shell-05-t4-parsed.json', {
    sitesCount: Array.isArray(t4Json.sites) ? t4Json.sites.length : null,
    lives: t4Json.lives,
    firstLiveUrl: firstLive.url || '',
    hasVodPlayUrl: false,
    vodPlayUrlNote: '本次隔离实例未导入点播视频源；T4 点播 vod_play_url 不在本直播 HLS 深验覆盖内。'
  });

  const plugin = await request('shell-06-tv-plugin.json', `${WY_BASE}/tv/plugin.json`, { token: true });
  const pluginJson = JSON.parse(plugin.text);
  check(Array.isArray(pluginJson.lives) && pluginJson.lives[0]?.url === `${WY_BASE}/tv/all.txt`,
    '/tv/plugin.json 含同一直播表地址');

  const playback = {
    tvTxtDirect: await ffmpegNetworkPlay('shell-play-01-tv-txt-direct', directLineUrl),
    tvM3uFull: await ffmpegNetworkPlay('shell-play-02-tv-m3u-full', fullUrl),
    tvM3uRewrite: await ffmpegNetworkPlay('shell-play-03-tv-m3u-rewrite', rewriteUrl)
  };

  return {
    txtLine,
    directLineUrl,
    fullUrl,
    rewriteUrl,
    t4Json,
    pluginJson,
    playback
  };
}

async function main() {
  await fs.mkdir(EVIDENCE_DIR, { recursive: true });
  await fs.mkdir(RUNTIME_DIR, { recursive: true });

  const versions = {
    node: process.version,
    ffmpeg: runSync('ffmpeg', ['-version']).stdout.split(/\r?\n/)[0],
    ffprobe: runSync('ffprobe', ['-version']).stdout.split(/\r?\n/)[0]
  };
  await writeJsonEvidence('environment.json', versions);

  await killStaleWanyuan(WY_PORT);
  check(await isPortFree(UP_PORT), `上游端口 ${UP_PORT} 空闲`);

  const generated = await generateRealHls();
  const upstream = await startUpstream();
  await writeJsonEvidence('upstream-request-counts-before.json', upstream.counts);

  await writeIsolatedConfig(true);
  await startWanyuan();

  const initialStats = await getCacheStats('cache-stats-00-initial');
  check(initialStats.segmentCache === true, '隔离 IPTV 配置开启分片缓存');
  check(initialStats.segmentCacheStats?.hits === 0, '新进程初始缓存命中为 0', JSON.stringify(initialStats.segmentCacheStats));

  const direct = await verifyPlaylistMode('direct', {
    segmentPath: path.join(HLS_DIR, generated.segments[0]),
    firstSegmentUpstream: `${UP_BASE}/${generated.segments[0]}`
  });
  const rewrite = await verifyPlaylistMode('rewrite', {
    segmentPath: path.join(HLS_DIR, generated.segments[0]),
    firstSegmentUpstream: `${UP_BASE}/${generated.segments[0]}`
  });

  const beforeFullCounts = { ...upstream.counts };
  const beforeFullStats = await getCacheStats('cache-stats-01-before-full-hit');
  const full = await verifyPlaylistMode('full', {
    segmentPath: path.join(HLS_DIR, generated.segments[0]),
    firstSegmentUpstream: `${UP_BASE}/${generated.segments[0]}`
  });
  const afterFullCounts = { ...upstream.counts };
  const afterFullStats = await getCacheStats('cache-stats-02-after-full-hit');
  await writeJsonEvidence('upstream-request-counts-after.json', upstream.counts);

  const segmentName = generated.segments[0];
  const segmentPath = path.join(HLS_DIR, segmentName);
  await fs.writeFile(path.join(EVIDENCE_DIR, `rewrite-${segmentName}`), rewrite.firstSegmentBody);
  await fs.writeFile(path.join(EVIDENCE_DIR, `full-${segmentName}`), full.firstSegmentBody);

  const localProbe = {
    rewrite: ffmpegProbeAndDecode('decode-rewrite', path.join(EVIDENCE_DIR, `rewrite-${segmentName}`)),
    full: ffmpegProbeAndDecode('decode-full', path.join(EVIDENCE_DIR, `full-${segmentName}`))
  };

  const shell = await verifyShellExports({ direct, rewrite, full });

  const cacheEvidence = {
    segment: segmentName,
    upstreamPath: `/${segmentName}`,
    upstreamRequestsBeforeFull: beforeFullCounts[`/${segmentName}`] || 0,
    upstreamRequestsAfterFull: afterFullCounts[`/${segmentName}`] || 0,
    fullFirst: {
      status: full.cacheRequests[0].status,
      cache: full.cacheRequests[0].headers['x-wanyuan-hls-cache'],
      mode: full.cacheRequests[0].headers['x-wanyuan-hls-mode'],
      sha256: sha256(full.cacheRequests[0].body)
    },
    fullSecond: {
      status: full.cacheRequests[1].status,
      cache: full.cacheRequests[1].headers['x-wanyuan-hls-cache'],
      mode: full.cacheRequests[1].headers['x-wanyuan-hls-mode'],
      sha256: sha256(full.cacheRequests[1].body)
    },
    rewriteProxy: rewrite.proxyCacheRequests.map((r, i) => ({
      request: i + 1,
      status: r.status,
      cache: r.headers['x-wanyuan-hls-cache'],
      mode: r.headers['x-wanyuan-hls-mode'],
      sha256: sha256(r.body)
    })),
    cacheStatsBefore: beforeFullStats.segmentCacheStats,
    cacheStatsAfter: afterFullStats.segmentCacheStats
  };
  check(
    cacheEvidence.upstreamRequestsAfterFull - cacheEvidence.upstreamRequestsBeforeFull === 1,
    'full 同一分片第二次命中时上游只回源一次',
    JSON.stringify(cacheEvidence)
  );
  check(
    afterFullStats.segmentCacheStats.hits > beforeFullStats.segmentCacheStats.hits,
    '共享 SegmentCache.hits 增加',
    `${beforeFullStats.segmentCacheStats.hits} -> ${afterFullStats.segmentCacheStats.hits}`
  );
  await writeJsonEvidence('cache-hit-evidence.json', cacheEvidence);

  const summary = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    environment: versions,
    ports: { wanyuan: WY_PORT, upstream: UP_PORT },
    paths: { configDir: CONFIG_DIR, hlsDir: HLS_DIR, evidenceDir: EVIDENCE_DIR },
    checks,
    cacheEvidence,
    localDecode: localProbe,
    shellExports: {
      txtLine: shell.txtLine,
      directLineUrl: shell.directLineUrl,
      fullUrl: shell.fullUrl,
      rewriteUrl: shell.rewriteUrl,
      t4: {
        lives: shell.t4Json.lives,
        sitesCount: Array.isArray(shell.t4Json.sites) ? shell.t4Json.sites.length : 0,
        firstLiveUrl: shell.t4Json.lives?.[0]?.url || ''
      },
      plugin: shell.pluginJson,
      playback: shell.playback
    },
    upstreamRequestCounts: upstream.counts,
    evidenceFiles
  };
  await writeJsonEvidence('summary.json', summary);

  const commandLog = commands.map((c) => [
    `## ${c.command}`,
    `status=${c.status ?? 'null'} durationMs=${c.durationMs}`,
    c.error ? `error=${c.error}` : '',
    '```text',
    c.stdout || '',
    c.stderr || '',
    '```'
  ].filter(Boolean).join('\n')).join('\n\n');
  await writeEvidence('command-log.md', `# V55 命令执行记录\n\n${commandLog}\n`);

  console.log(`[V55] PASS ${checks.length} checks; evidence: ${EVIDENCE_DIR}`);
  return summary;
}

main()
  .catch(async (err) => {
    const failure = {
      generatedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      error: {
        name: err?.name || 'Error',
        message: err?.message || String(err),
        stack: err?.stack || ''
      },
      checks,
      commands
    };
    try {
      await writeJsonEvidence('failure.json', failure);
      await writeEvidence('run-error.log', err?.stack || String(err));
    } catch { /* evidence dir may be unavailable */ }
    console.error('[V55] FAIL:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (upstreamServer) await new Promise((resolve) => upstreamServer.close(resolve));
    } catch { /* ignore */ }
    await stopWanyuan();
  });
