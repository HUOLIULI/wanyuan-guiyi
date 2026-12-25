import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EpgManager } from '../src/iptv/epg.js';
import { IptvManager } from '../src/iptv/store.js';

function headers(map = {}) {
  const lower = new Map(Object.entries(map).map(([k, v]) => [k.toLowerCase(), v]));
  return { get: (name) => lower.get(String(name).toLowerCase()) || null };
}

function response({ status = 200, body = '', etag = '', lastModified = '', url = '' } = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  return {
    status,
    buffer,
    text: buffer.toString('utf8'),
    url,
    headers: headers({ etag, 'last-modified': lastModified })
  };
}

function xmltvTime(ms) {
  const d = new Date(ms + 8 * 3600_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())} +0800`;
}

function xmltv({ secondChannel = false } = {}) {
  const now = Date.now();
  return `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="c1"><display-name>CCTV-1</display-name></channel>
  ${secondChannel ? '<channel id="c2"><display-name>CCTV-2</display-name></channel>' : ''}
  <programme channel="c1" start="${xmltvTime(now - 3600_000)}" stop="${xmltvTime(now + 3600_000)}"><title>新闻</title></programme>
  ${secondChannel ? `<programme channel="c2" start="${xmltvTime(now)}" stop="${xmltvTime(now + 7200_000)}"><title>财经</title></programme>` : ''}
</tv>`;
}

function m3u(count, tag = 'v1') {
  const rows = ['#EXTM3U'];
  for (let i = 1; i <= count; i += 1) {
    rows.push(`#EXTINF:-1 group-title="测试",频道 ${i}`);
    rows.push(`https://media.example.com/${tag}/${i}.m3u8`);
  }
  return rows.join('\n');
}

async function tmpDir(name) {
  return fs.mkdtemp(path.join(os.tmpdir(), `wy-${name}-`));
}

test('EPG 条件刷新：304 与同内容都不重解析，真变化才换缓存', async () => {
  const dir = await tmpDir('epg-304');
  const calls = [];
  let mode = 'first';
  const first = xmltv();
  const fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (mode === 'first') return response({ body: first, etag: '"a"', url });
    if (mode === '304') return response({ status: 304, url });
    if (mode === 'same') return response({ body: first, etag: '"b"', url });
    return response({ body: xmltv({ secondChannel: true }), etag: '"c"', url });
  };
  const epg = new EpgManager({ configDir: dir, fetch });
  await epg.load();
  const added = await epg.addSource({ url: 'https://example.com/epg.xml' });
  assert.equal(added.channels, 1);
  assert.equal(added.history.at(-1).result, 'changed');
  assert.equal(added.history.at(-1).channels, 1);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'epg.json'), 'utf8'));
  assert.equal(saved.sources[0].etag, '"a"');
  assert.ok(saved.sources[0].checkedAt > 0);

  mode = '304';
  const notModified = await epg.refresh(added.id);
  assert.equal(notModified.notModified, true);
  assert.equal(notModified.channels, 1);
  assert.equal(notModified.history.at(-1).result, 'unchanged');
  assert.equal(notModified.failCount, 0);
  assert.equal(calls.at(-1).headers['If-None-Match'], '"a"');

  mode = 'same';
  const same = await epg.refresh(added.id);
  assert.equal(same.notModified, true);
  assert.equal(same.channels, 1);

  mode = 'changed';
  const changed = await epg.refresh(added.id);
  assert.equal(changed.notModified, false);
  assert.equal(changed.channels, 2);
});

test('IPTV 条件刷新：304/同内容不覆盖频道，频道骤减保留旧表', async () => {
  const dir = await tmpDir('iptv-304');
  const calls = [];
  let mode = 'first';
  const first = m3u(25);
  const fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (mode === 'first') return response({ body: first, etag: '"a"', url });
    if (mode === '304') return response({ status: 304, url });
    if (mode === 'same') return response({ body: first, etag: '"b"', url });
    if (mode === 'shrink') return response({ body: m3u(2, 'bad'), etag: '"c"', url });
    return response({ body: m3u(30, 'v2'), etag: '"d"', url });
  };
  const iptv = new IptvManager({ configDir: dir, fetch });
  await iptv.load();
  const added = await iptv.addSource({ url: 'https://example.com/list.m3u' });
  assert.equal(added.lines, 25);
  assert.equal(added.history.at(-1).result, 'changed');

  mode = '304';
  const notModified = await iptv.refresh(added.id);
  assert.equal(notModified.notModified, true);
  assert.equal(notModified.lines, 25);
  assert.equal(calls.at(-1).headers['If-None-Match'], '"a"');

  mode = 'same';
  const same = await iptv.refresh(added.id);
  assert.equal(same.notModified, true);
  assert.equal(same.lines, 25);

  mode = 'shrink';
  await assert.rejects(() => iptv.refresh(added.id), /骤减/);
  const afterShrink = iptv.sourceSummary(iptv.find(added.id));
  assert.equal(afterShrink.lines, 25, '骤减不能覆盖旧频道表');
  assert.match(afterShrink.error, /骤减/);
  assert.equal(afterShrink.failCount, 1);
  assert.ok(afterShrink.nextRetryAt > Date.now(), '失败后要进入退避');
  assert.equal(afterShrink.backoff, true);
  assert.equal(afterShrink.history.at(-1).result, 'failed');

  mode = 'grow';
  const changed = await iptv.refresh(added.id);
  assert.equal(changed.notModified, false);
  assert.equal(changed.lines, 30);
  assert.equal(changed.failCount, 0);
  assert.equal(changed.backoff, false);
  assert.equal(changed.history.at(-1).result, 'changed');
});
