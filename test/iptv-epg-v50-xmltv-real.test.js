/**
 * V50 真实 XMLTV 兼容与 EPG 退避分类回归（仅 EPG 专属）。
 * 覆盖：
 *  - ISO8601 绝对时间（+08:00 / Z / 无时区默认 +0800）与紧凑格式等价；
 *  - EpgManager 从隔离 sources.json 解析 allowPrivate，并透传给 fetchText；
 *  - refresh 把真实上游 HTTP 状态喂给 refresh-history：
 *    404=gone（不计数/不退避）、400=blocked、403=transient(30m)、500=12h、网络错误=0 走阶梯；
 *  - 304 与同哈希 200 都不重写节目缓存，旧数据不丢。
 * 不发起任何真实网络请求；fetch 为注入桩。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EpgManager, parseXmltv, parseXmltvTime } from '../src/iptv/epg.js';
import { contentHash } from '../src/core/http-cache.js';

const HOUR = 3600_000;
const MIN = 60_000;
const NOW = Date.parse('2026-12-25T08:30:00+08:00');
const xmlWithCurrent = (startMs, stopMs) => {
  const fmt = (ms) => {
    const d = new Date(ms + 8 * HOUR);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0800`;
  };
  return `<?xml version="1.0" encoding="UTF-8"?>
<tv><channel id="c1"><display-name>CCTV1</display-name></channel>
<programme channel="c1" start="${fmt(startMs)}" stop="${fmt(stopMs)}"><title>正在播</title><desc>中文 &amp; 特殊字符</desc>
<episode-num system="xmltv_ns">0 . 0 . 0/1</episode-num></programme></tv>`;
};

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wy-epg-v50-'));
}

function jsonHeaders(obj = {}) {
  return new Map(Object.entries(obj));
}

function makeManager({ dir, fetchImpl, allowPrivate = null, sourcesJson = null } = {}) {
  const configDir = dir || tmpDir();
  if (sourcesJson) fs.writeFileSync(path.join(configDir, 'sources.json'), JSON.stringify(sourcesJson));
  const m = new EpgManager({ configDir, fetch: fetchImpl, allowPrivate });
  return { m, configDir };
}

async function refreshWithStatus(status, { failCount = 0, oldCache = true, fetchThrows = null } = {}) {
  const dir = tmpDir();
  const current = xmlWithCurrent(NOW - 10 * MIN, NOW + 20 * MIN);
  const fetchImpl = async () => {
    if (fetchThrows) throw fetchThrows;
    return { status, headers: jsonHeaders(), buffer: Buffer.from('') };
  };
  const { m } = makeManager({ dir, fetchImpl });
  m.state.sources = [{
    id: 's1', name: 'x', url: 'http://127.0.0.1:18099/e.xml', enabled: true,
    etag: '', lastModified: '', hash: 'oldhash', failCount, nextRetryAt: 0, history: []
  }];
  if (oldCache) {
    m.cache.sources.s1 = { channels: [{ id: 'c1', names: ['CCTV1'] }], programmes: [{ channel: 'c1', start: 1, stop: 2, title: '旧节目' }], updatedAt: 111 };
  }
  let thrown = null;
  try { await m.refresh('s1'); } catch (e) { thrown = e; }
  return { m, thrown, rec: m.state.sources[0], cache: m.cache.sources.s1, dir };
}

test('ISO8601 绝对时间与紧凑 XMLTV 时间等价；Z 与缺省时区正确', () => {
  assert.equal(parseXmltvTime('2026-12-25T08:00:00+08:00'), Date.parse('2026-12-25T08:00:00+08:00'));
  assert.equal(parseXmltvTime('2026-12-25T00:00:00Z'), Date.parse('2026-12-25T00:00:00Z'));
  // 无时区的 ISO 日期时间按 +0800 兜底（与紧凑格式缺省口径一致）
  assert.equal(parseXmltvTime('2026-12-25T08:00:00'), Date.parse('2026-12-25T08:00:00+08:00'));
  // 紧凑格式回归
  assert.equal(parseXmltvTime('20261225080000 +0800'), Date.parse('2026-12-25T08:00:00+08:00'));
  // 带毫秒也能解析（毫秒不进 epoch，精度到秒）
  assert.equal(parseXmltvTime('2026-12-25T08:00:00.500+08:00'), Date.parse('2026-12-25T08:00:00+08:00'));

  const r = parseXmltv(xmlWithCurrent(NOW - 10 * MIN, NOW + 20 * MIN), { now: NOW });
  assert.equal(r.programmes.length, 1);
  assert.equal(r.programmes[0].title, '正在播');
  assert.equal(r.programmes[0].desc, '中文 & 特殊字符');
});

test('ISO 格式时间的节目不会因解析为 0 而被丢弃（端到端）', () => {
  const isoXml = `<?xml version="1.0" encoding="UTF-8"?>
<tv><channel id="d"><display-name>东方卫视</display-name></channel>
<programme channel="d" start="2026-12-25T07:50:00+08:00" stop="2026-12-25T08:20:00+08:00">
<title>ISO 当前档</title><desc>含 &amp; 符号</desc></programme></tv>`;
  const r = parseXmltv(isoXml, { now: NOW });
  assert.equal(r.channels.length, 1);
  assert.equal(r.programmes.length, 1);
  assert.equal(r.programmes[0].start, Date.parse('2026-12-25T07:50:00+08:00'));
  assert.equal(r.programmes[0].title, 'ISO 当前档');
});

test('allowPrivate：显式注入与隔离 sources.json 都能透传给 fetch；缺省不放行', async () => {
  const xml = xmlWithCurrent(NOW - 10 * MIN, NOW + 20 * MIN);
  const captured = [];
  const fetchImpl = async (url, opts) => {
    captured.push({ url, allowPrivate: opts.allowPrivate });
    return { status: 200, headers: jsonHeaders({ 'last-modified': 'x', etag: 'y' }), buffer: Buffer.from(xml) };
  };

  const a = makeManager({ fetchImpl, allowPrivate: true });
  await a.m.addSource({ url: 'http://127.0.0.1:18099/epg.xml' });
  assert.equal(captured.at(-1).allowPrivate, true);

  const b = makeManager({ fetchImpl, sourcesJson: { allowPrivate: true } });
  await b.m.addSource({ url: 'http://127.0.0.1:18099/epg.xml' });
  assert.equal(captured.at(-1).allowPrivate, true);

  const c = makeManager({ fetchImpl }); // 无 sources.json，默认 false（SSRF 安全）
  await c.m.addSource({ url: 'http://127.0.0.1:18099/epg.xml' });
  assert.equal(captured.at(-1).allowPrivate, false);

  // 兼容 server.allowPrivate 与 JSON 字符串形式的 server
  const d = makeManager({ fetchImpl, sourcesJson: { server: JSON.stringify({ allowPrivate: true }) } });
  await d.m.addSource({ url: 'http://127.0.0.1:18099/epg.xml' });
  assert.equal(captured.at(-1).allowPrivate, true);
});

test('刷新 404 -> gone：不计失败、不进退避、保留缓存、历史带 httpStatus', async () => {
  const { rec, cache, thrown } = await refreshWithStatus(404);
  assert.ok(thrown, '404 应抛出以便路由返回错误');
  assert.match(thrown.message, /HTTP 404/);
  assert.equal(rec.clientKind, 'gone');
  assert.equal(rec.httpStatus, 404);
  assert.equal(rec.clientError, true);
  assert.equal(rec.failCount, 0);
  assert.equal(rec.nextRetryAt, 0);
  assert.equal(rec.history.at(-1).result, 'gone');
  assert.equal(rec.history.at(-1).httpStatus, 404);
  assert.equal(cache.programmes[0].title, '旧节目', '失败时不得清空旧缓存');
});

test('刷新 400 -> blocked：其它 4xx 不进退避', async () => {
  const { rec } = await refreshWithStatus(400);
  assert.equal(rec.clientKind, 'blocked');
  assert.equal(rec.failCount, 0);
  assert.equal(rec.nextRetryAt, 0);
  assert.equal(rec.history.at(-1).result, 'blocked');
});

test('刷新 403 -> transient：30 分钟短退避、失败计数 +1', async () => {
  const before = Date.now();
  const { rec } = await refreshWithStatus(403);
  assert.equal(rec.clientKind, 'transient');
  assert.equal(rec.failCount, 1);
  assert.ok(Math.abs((rec.nextRetryAt - before) - 30 * MIN) < 5000, `nextRetry=${rec.nextRetryAt}`);
  assert.equal(rec.history.at(-1).shortBackoff, true);
});

test('刷新 500 -> 5xx：失败计数 +1、约 12h 退避、无 4xx 客户端标记', async () => {
  const before = Date.now();
  const { rec } = await refreshWithStatus(500);
  assert.equal(rec.clientKind, '');
  assert.equal(rec.httpStatus, 500);
  // 注意：refresh-history 当前只在 4xx 时把 clientError 置 true，5xx 不会显式置 false；
  // 新源为 undefined（falsy）。这是已知的“4xx 后连续 5xx 残留 true”边界，建议在禁改文件修。
  assert.notEqual(rec.clientError, true);
  assert.equal(rec.failCount, 1);
  assert.ok(Math.abs((rec.nextRetryAt - before) - 12 * HOUR) < 5000);
  assert.equal(rec.history.at(-1).result, 'failed');
});

test('网络/DNS 错误（无 HTTP 状态）按 0 走普通失败阶梯', async () => {
  const before = Date.now();
  const { rec } = await refreshWithStatus(0, { fetchThrows: new Error('fetch failed') });
  // 状态 0（网络/DNS）不写原始 httpStatus 字段；refreshSummary 对外归一为 0。
  assert.equal(Number(rec.httpStatus) || 0, 0);
  assert.equal(rec.clientKind, '');
  assert.equal(rec.failCount, 1);
  assert.ok(Math.abs((rec.nextRetryAt - before) - 12 * HOUR) < 5000);
});

test('304 未变更：携带 ETag/Last-Modified 条件头；notModified/unchanged，缓存不重写', async () => {
  const dir = tmpDir();
  const captured = [];
  const fetchImpl = async (url, opts) => {
    captured.push(opts.headers);
    return { status: 304, headers: jsonHeaders(), buffer: Buffer.alloc(0) };
  };
  const { m } = makeManager({ dir, fetchImpl });
  m.state.sources = [{ id: 's1', url: 'http://x/e.xml', enabled: true, etag: 'W/"v1"', lastModified: 'Fri, 25 Dec 2026 00:00:00 GMT', hash: 'h', failCount: 0, nextRetryAt: 0, history: [] }];
  m.cache.sources.s1 = { channels: [], programmes: [{ title: '旧' }], updatedAt: 123456 };
  const out = await m.refresh('s1');
  assert.equal(captured[0]['If-None-Match'], 'W/"v1"');
  assert.equal(captured[0]['If-Modified-Since'], 'Fri, 25 Dec 2026 00:00:00 GMT');
  assert.equal(out.notModified, true);
  assert.equal(m.cache.sources.s1.updatedAt, 123456);
  assert.equal(m.cache.sources.s1.programmes[0].title, '旧');
  assert.equal(m.state.sources[0].history.at(-1).result, 'unchanged');
});

test('200 但内容哈希相同：同样只更新确认时间，不重写节目缓存', async () => {
  const dir = tmpDir();
  const xml = xmlWithCurrent(NOW - 10 * MIN, NOW + 20 * MIN);
  const hash = contentHash(Buffer.from(xml));
  const fetchImpl = async () => ({ status: 200, headers: jsonHeaders(), buffer: Buffer.from(xml) });
  const { m } = makeManager({ dir, fetchImpl });
  m.state.sources = [{ id: 's1', url: 'http://x/e.xml', enabled: true, etag: '', lastModified: '', hash, failCount: 0, nextRetryAt: 0, history: [] }];
  m.cache.sources.s1 = { channels: [], programmes: [{ title: '旧缓存' }], updatedAt: 123456 };
  const out = await m.refresh('s1');
  assert.equal(out.notModified, true);
  assert.equal(m.cache.sources.s1.updatedAt, 123456);
  assert.equal(m.cache.sources.s1.programmes[0].title, '旧缓存');
});
