import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'vendor/projects/pikpak-t4/server.mjs');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitHealth(base, child, timeout = 15_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`PikPak 进程提前退出：${child.exitCode}`);
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return await r.json();
      last = `HTTP ${r.status}`;
    } catch (err) {
      last = err.message;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`等待 PikPak 超时：${last}`);
}

test('PikPak T4：列表 / 详情 / 搜索 / 跳转 / TVBox / 页面转义', async () => {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikpak-test-'));
  const child = spawn(process.execPath, [SERVER, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, PIKPAK_CACHE: path.join(dataDir, 'data.json'), PIKPAK_PUBLIC_PREFIX: '/m/pikpak', PIKPAK_REFRESH_ON_START: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errText = '';
  child.stderr.on('data', (d) => { errText += d; });
  try {
    const health = await waitHealth(base, child);
    assert.equal(health.ok, true);
    assert.equal(health.count, 4217);

    const list = await (await fetch(`${base}/api.php/provide/vod/?ac=list&limit=2`)).json();
    assert.equal(list.total, 4217);
    assert.equal(list.list.length, 2);
    assert.equal(list.class.length, 8);

    const id = list.list[0].vod_id;
    const detail = await (await fetch(`${base}/api.php/provide/vod/?ac=detail&ids=${id}`)).json();
    assert.equal(detail.list.length, 1);
    assert.match(detail.list[0].vod_play_url, /https:\/\/mypikpak\.com/);

    const search = await (await fetch(`${base}/api.php/provide/vod/?ac=list&wd=${encodeURIComponent('琼明')}&limit=2`)).json();
    assert.ok(search.total >= 1);

    const go = await fetch(`${base}/go?id=${id}`, { redirect: 'manual' });
    assert.equal(go.status, 302);
    assert.match(go.headers.get('location') || '', /^https:\/\/mypikpak\.com/);

    const tvbox = await (await fetch(`${base}/tvbox`)).json();
    assert.match(tvbox.sites[0].api, /\/m\/pikpak\/api\.php\/provide\/vod\/$/);

    const page = await (await fetch(`${base}/?t=1`)).text();
    assert.match(page, /href="\/m\/pikpak\/go\?id=\d+"/);

    const html = await (await fetch(`${base}/?wd=${encodeURIComponent("'><script>")}`)).text();
    assert.match(html, /value="&#39;&gt;&lt;script&gt;"/);
    assert.doesNotMatch(html, /<script>alert/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  assert.equal(errText.trim(), '');
});
