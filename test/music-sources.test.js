import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MusicSourceManager } from '../src/server/music-sources.js';

const SOURCE = (version) => `
/** @name 星澜聚合音源 (StellarWave) @version v${version} @author 星澜团队 @license MIT */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, ({ source }) => ({ source, version: '${version}' }));
send(EVENT_NAMES.inited, { status: true, sources: { kg: {}, tx: {} } });
`;

async function makeRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-msrc-'));
  await fs.mkdir(path.join(root, 'vendor/projects/lx-music-sync-server/data/users/source'), { recursive: true });
  await fs.mkdir(path.join(root, 'apps/builtin/music/source'), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/念心音源.js'), '// placeholder');
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/星澜聚合音源.js'), SOURCE('1.0.0'));
  const dir = path.join(root, 'data/modules/music/lx/users/source/wanyuan');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '星澜聚合音源.js'), SOURCE('1.0.0'));
  await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify([{
    id: '星澜聚合音源.js',
    name: '星澜聚合音源',
    version: '1.0.0',
    enabled: false,
    supportedSources: ['kg', 'tx']
  }], null, 2));
  return root;
}

test('音乐音源：检查上游 → 下载校验 → 更新，保留 enabled 与旧版备份', async () => {
  const root = await makeRoot();
  const next = SOURCE('1.0.1');
  const digest = crypto.createHash('sha256').update(next).digest('hex');
  const fetchImpl = async (url) => {
    if (String(url).includes('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: '1.0.1',
        name: '1.0.1',
        published_at: '2026-12-20T00:00:00Z',
        html_url: 'https://example.test/release',
        assets: [{
          name: 'stellarwave-v1.0.1.js',
          size: Buffer.byteLength(next),
          digest: `sha256:${digest}`,
          browser_download_url: 'https://example.test/source.js'
        }]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(next, { status: 200, headers: { 'content-length': String(Buffer.byteLength(next)) } });
  };
  const m = await new MusicSourceManager({ root, configDir: path.join(root, 'config'), fetchImpl }).load();
  const checked = await m.check('星澜聚合音源.js');
  assert.equal(checked.results[0].ok, true);
  const before = (await m.list()).find((x) => x.id === '星澜聚合音源.js');
  assert.equal(before.upstream.updatable, true);

  const result = await m.update('星澜聚合音源.js');
  assert.equal(result.updated, true);
  assert.equal(result.version, '1.0.1');
  const after = (await m.list()).find((x) => x.id === '星澜聚合音源.js');
  assert.equal(after.version, '1.0.1');
  assert.equal(after.enabled, false, '更新不能把用户停用的源重新打开');
  assert.ok(after.backup, '必须留下旧版备份');
  assert.match(await fs.readFile(after.backup, 'utf8'), /1\.0\.0/);

  const rb = await m.rollback('星澜聚合音源.js');
  assert.equal(rb.version, '1.0.0');
  assert.equal((await m.list()).find((x) => x.id === '星澜聚合音源.js').version, '1.0.0');
  await fs.rm(root, { recursive: true, force: true });
});

test('音乐音源：SHA256 不匹配时拒绝写入', async () => {
  const root = await makeRoot();
  const next = SOURCE('1.0.1');
  const fetchImpl = async (url) => {
    if (String(url).includes('/releases/latest')) {
      return new Response(JSON.stringify({
        tag_name: '1.0.1',
        assets: [{
          name: 'stellarwave-v1.0.1.js',
          size: Buffer.byteLength(next),
          digest: `sha256:${'0'.repeat(64)}`,
          browser_download_url: 'https://example.test/source.js'
        }]
      }), { status: 200 });
    }
    return new Response(next, { status: 200 });
  };
  const m = await new MusicSourceManager({ root, configDir: path.join(root, 'config'), fetchImpl }).load();
  await assert.rejects(() => m.update('星澜聚合音源.js'), /SHA256/);
  const now = await fs.readFile(path.join(root, 'data/modules/music/lx/users/source/wanyuan/星澜聚合音源.js'), 'utf8');
  assert.match(now, /v1\.0\.0/);
  await fs.rm(root, { recursive: true, force: true });
});
