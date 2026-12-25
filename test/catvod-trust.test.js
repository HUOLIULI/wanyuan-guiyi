/**
 * 猫源宿主信任闸门测试：
 *   1. 首次成功下载后 TOFU 钉住 sha256（含 md5/size/urlHost/pinnedAt/history）；
 *   2. 之后下载摘要不一致时拒绝落盘/加载，同源 md5 不能放行；
 *   3. 显式 approve 必须带 reason，旧→新摘要与时间/原因写入 history；
 *   4. blockedHosts 优先于 allowedHosts，allowedHosts 未命中也拒绝；
 *   5. 主机名匹配支持精确、子域、*.example.com。
 *
 * 上游全部由本机 http.createServer(127.0.0.1:0) 模拟，不访问外网；
 * 猫源下载默认拦私网，测试通过 allowPrivate=true 显式打开回环。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CatVodStore, sha256, hostMatches, urlHostOf } from '../src/catvod/store.js';
import { Router } from '../src/server/http.js';
import { registerCat } from '../src/server/catvod.js';

// 超过 store 缓存命中的 1024 字节下限，避免被当成异常短脚本重新下载。
const V1 = Buffer.from(`module.exports = { start(){ return 1; } }; // v1-${'x'.repeat(2000)}`, 'utf8');
const V2 = Buffer.from(`module.exports = { start(){ return 2; } }; // v2-${'y'.repeat(2000)}`, 'utf8');

function md5(buf) {
  return crypto.createHash('md5').update(buf).digest('hex');
}

async function makeUpstream() {
  let current = V1;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/index.js.md5') {
      res.setHeader('content-type', 'text/plain');
      res.end(md5(current));
      return;
    }
    if (url.pathname === '/index.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(current);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    setBody(buf) { current = buf; },
    close() { return new Promise((r) => server.close(r)); }
  };
}

async function makeStore(t, { config = {}, id = 'cat-trust' } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-cat-trust-'));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const store = new CatVodStore({
    configDir: dir,
    logger: { info() {}, warn() {}, error() {} },
    config: { catvod: config },
    allowPrivate: true
  });
  await store.load();
  return { dir, store, trustFile: path.join(dir, 'catvod-trust.json'), bundle: path.join(dir, 'catvod', `${id}.cjs`) };
}

test('首次下载建立 TOFU 信任记录，缓存命中不再下载且摘要不变', async (t) => {
  const up = await makeUpstream();
  t.after(() => up.close());
  const { store, trustFile, bundle } = await makeStore(t, { id: 'tofu' });

  const host = await store.upsert({
    id: 'tofu',
    name: 'TOFU 源',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  assert.equal(host.sourceHost, '127.0.0.1');
  assert.ok(host.firstSourceAt, 'upsert 必须记录首次来源时间');

  const r1 = await store.ensureBundle(host);
  assert.equal(r1.cached, false);
  assert.equal(r1.sha256, sha256(V1));
  assert.equal(r1.md5, md5(V1));
  assert.equal(r1.size, V1.length);
  assert.ok(await fs.stat(bundle).then((s) => s.isFile()));

  const trust = JSON.parse(await fs.readFile(trustFile, 'utf8'));
  const rec = trust.hosts['tofu'];
  assert.ok(rec, '信任库必须按 hostId 建记录');
  assert.equal(rec.hostId, 'tofu');
  assert.equal(rec.urlHost, '127.0.0.1');
  assert.equal(rec.sha256, sha256(V1));
  assert.equal(rec.md5, md5(V1));
  assert.equal(rec.size, V1.length);
  assert.ok(rec.pinnedAt, '必须有首次钉住时间');
  assert.deepEqual(rec.history, [], '首次钉住不应产生放行历史');

  const r2 = await store.ensureBundle(host);
  assert.equal(r2.cached, true);
  assert.equal(r2.sha256, sha256(V1));
  const trust2 = JSON.parse(await fs.readFile(trustFile, 'utf8'));
  assert.equal(trust2.hosts['tofu'].sha256, sha256(V1));
});

test('摘要变更且未放行：拒绝加载、不覆盖旧缓存、不写新钉值，并给出可行动错误', async (t) => {
  const up = await makeUpstream();
  t.after(() => up.close());
  const { store, trustFile, bundle } = await makeStore(t, { id: 'change' });

  const host = await store.upsert({
    id: 'change',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  await store.ensureBundle(host);

  up.setBody(V2);
  const err = await store.ensureBundle(host, { force: true }).then(
    () => { throw new Error('摘要变更时不应成功'); },
    (e) => e
  );
  assert.equal(err.status, 409);
  assert.equal(err.code, 'CONFLICT');
  assert.equal(err.extra?.code, 'CAT_TRUST_MISMATCH');
  assert.match(err.message, /摘要/);
  assert.match(err.message, /trust\/approve/);
  assert.match(err.message, /同源 index\.js\.md5 不是信任锚/);
  assert.equal(err.extra.expectedSha256, sha256(V1));
  assert.equal(err.extra.actualSha256, sha256(V2));

  // 磁盘上仍是首次放行的 V1，信任库也没有被 V2 覆盖。
  assert.equal(await fs.readFile(bundle, 'utf8'), V1.toString('utf8'));
  const trust = JSON.parse(await fs.readFile(trustFile, 'utf8'));
  assert.equal(trust.hosts.change.sha256, sha256(V1));
  assert.equal(trust.hosts.change.history.length, 0);

  const summary = store.trustSummary('change');
  assert.equal(summary.pending?.actualSha256, sha256(V2));
  assert.equal(summary.pending?.expectedSha256, sha256(V1));
});

test('显式 approve 必须有原因；放行后旧→新摘要、时间、原因、操作人进入 history', async (t) => {
  const up = await makeUpstream();
  t.after(() => up.close());
  const { store, trustFile } = await makeStore(t, { id: 'approve' });

  const host = await store.upsert({
    id: 'approve',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  await store.ensureBundle(host);
  up.setBody(V2);
  await assert.rejects(
    () => store.ensureBundle(host, { force: true }),
    (e) => e.status === 409
  );

  // 无原因直接拒绝，且不产生历史。
  await assert.rejects(
    () => store.approveBundle('approve', { reason: '   ', by: 'tester' }),
    (e) => e.status === 400 && /原因/.test(e.message)
  );

  const before = new Date();
  const result = await store.approveBundle('approve', { reason: '作者更新，人工核对后放行', by: 'tester' });
  assert.equal(result.approved, true);
  assert.equal(result.changed, true);
  assert.equal(result.sha256, sha256(V2));

  const trust = JSON.parse(await fs.readFile(trustFile, 'utf8'));
  const rec = trust.hosts.approve;
  assert.equal(rec.sha256, sha256(V2));
  assert.equal(rec.md5, md5(V2));
  assert.equal(rec.size, V2.length);
  assert.ok(rec.pinnedAt, '首次钉住时间必须保留');
  assert.ok(new Date(rec.updatedAt) >= before);
  assert.equal(rec.history.length, 1);
  const h = rec.history[0];
  assert.equal(h.fromSha256, sha256(V1));
  assert.equal(h.toSha256, sha256(V2));
  assert.equal(h.fromMd5, md5(V1));
  assert.equal(h.toMd5, md5(V2));
  assert.equal(h.reason, '作者更新，人工核对后放行');
  assert.equal(h.by, 'tester');
  assert.ok(h.at);

  // 已放行后再次强制下载同版本：不再报冲突，也不追加无意义历史。
  const again = await store.ensureBundle(host, { force: true });
  assert.equal(again.sha256, sha256(V2));
  const trust2 = JSON.parse(await fs.readFile(trustFile, 'utf8'));
  assert.equal(trust2.hosts.approve.history.length, 1);
});

test('blockedHosts 优先于 allowedHosts；仅命中 allowedHosts 时放行；未在允许名单的主机被拒', async (t) => {
  const up = await makeUpstream();
  t.after(() => up.close());

  // 同一主机同时出现在允许/拒绝名单：拒绝优先。
  const blocked = await makeStore(t, {
    id: 'blocked',
    config: { allowedHosts: ['127.0.0.1'], blockedHosts: ['127.0.0.1'] }
  });
  const hb = await blocked.store.upsert({
    id: 'blocked',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  await assert.rejects(
    () => blocked.store.ensureBundle(hb),
    (e) => e.status === 403 && e.extra?.code === 'CAT_HOST_BLOCKED' && /拒绝名单/.test(e.message)
  );
  assert.equal(blocked.store.trustSummary('blocked').pinned, false);

  // 只配允许名单、来源主机不匹配：在发请求前拒绝（这里用不可解析域名也不会发起 DNS）。
  const allowedOnly = await makeStore(t, {
    id: 'notallowed',
    config: { allowedHosts: ['allowed.example.com'] }
  });
  const ha = await allowedOnly.store.upsert({
    id: 'notallowed',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  await assert.rejects(
    () => allowedOnly.store.ensureBundle(ha),
    (e) => e.status === 403 && /允许名单/.test(e.message)
  );

  // 允许名单命中（含子域）时不被主机策略拦截；随后正常下载建立信任。
  const ok = await makeStore(t, {
    id: 'allowed',
    config: { allowedHosts: ['127.0.0.1'] }
  });
  const ho = await ok.store.upsert({
    id: 'allowed',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  const r = await ok.store.ensureBundle(ho);
  assert.equal(r.sha256, sha256(V1));
  assert.equal(ok.store.hostPolicySummary('allowed').allowed, true);
});

test('主机名匹配：精确、子域、*. 前缀、后缀仿冒均正确', () => {
  assert.equal(hostMatches('example.com', 'example.com'), true);
  assert.equal(hostMatches('a.example.com', 'example.com'), true);
  assert.equal(hostMatches('a.b.example.com', '.example.com'), true);
  assert.equal(hostMatches('a.example.com', '*.example.com'), true);
  assert.equal(hostMatches('evil-example.com', 'example.com'), false);
  assert.equal(hostMatches('example.com.evil.test', 'example.com'), false);
  assert.equal(hostMatches('', 'example.com'), false);
  assert.equal(urlHostOf('http://user:pass@127.0.0.1:9301/a/index.js.md5'), '127.0.0.1');
  assert.equal(urlHostOf('not a url'), '');
});

test('HTTP 路由：GET /api/v1/cat 带信任摘要；POST .../trust/approve 校验原因并放行', async (t) => {
  const up = await makeUpstream();
  t.after(() => up.close());
  const { store } = await makeStore(t, { id: 'http-approve' });
  const host = await store.upsert({
    id: 'http-approve',
    url: `http://127.0.0.1:${up.port}/index.js.md5`
  });
  await store.ensureBundle(host);

  // 不拉起真实子进程：放行后只验证 stop/ensure 被调用且路由返回宿主状态。
  let restarted = 0;
  const fakeHost = {
    ready: false,
    stop: async () => {},
    ensure: async () => { restarted += 1; fakeHost.ready = true; },
    status: () => ({ id: 'http-approve', running: true, ready: true })
  };
  const cat = {
    store,
    status: () => [{
      id: 'http-approve', name: 'HTTP 源', url: host.url, enabled: true,
      running: false, port: 0, sites: 0
    }],
    sitesCache: { list: [] },
    host: () => fakeHost
  };
  const router = new Router();
  registerCat(router, { catvod: cat, logger: { info() {}, warn() {}, error() {} } });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const hit = router.match(req.method, url.pathname);
    if (!hit) { res.statusCode = 404; res.end(); return; }
    try {
      const data = await hit.route.handler(req, url, hit.params);
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(data));
    } catch (err) {
      res.statusCode = err.status || 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ code: err.code || 'ERROR', msg: err.message }));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, json: await res.json() };
  };

  const list = await call('GET', '/api/v1/cat');
  assert.equal(list.status, 200);
  const row = list.json.hosts.find((x) => x.id === 'http-approve');
  assert.ok(row);
  assert.equal(row.trust.pinned, true);
  assert.equal(row.sourceHost, '127.0.0.1');

  up.setBody(V2);
  const noReason = await call('POST', '/api/v1/cat/hosts/http-approve/trust/approve', { reason: '' });
  assert.equal(noReason.status, 400);
  assert.equal(restarted, 0, '参数非法时不应重启宿主');

  const approved = await call('POST', '/api/v1/cat/hosts/http-approve/trust/approve', {
    reason: '路由级放行测试', by: 'tester'
  });
  assert.equal(approved.status, 200, approved.json.msg || '');
  assert.equal(approved.json.changed, true);
  assert.equal(approved.json.trust.history.length, 1);
  assert.equal(approved.json.trust.history[0].reason, '路由级放行测试');
  assert.equal(restarted, 1, '已启用宿主放行后应重启加载新摘要');
});
