import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SelfUpdateManager } from '../src/server/self-update.js';
import { makeZip } from './fixtures/zip-writer.js';

const PKG = (version) => `${JSON.stringify({ name: 'wanyuan', version }, null, 2)}\n`;

function releasePayload(version, zip, flavor = 'green') {
  return {
    tag_name: `v${version}`,
    name: `v${version}`,
    published_at: '2026-12-20T00:00:00Z',
    html_url: `https://example.test/releases/v${version}`,
    body: 'test',
    assets: [{
      name: `wanyuan-${version}-${flavor}.zip`,
      size: zip.length,
      digest: `sha256:${crypto.createHash('sha256').update(zip).digest('hex')}`,
      updated_at: '2026-12-20T00:00:00Z',
      browser_download_url: `https://example.test/wanyuan-${version}-${flavor}.zip`
    }]
  };
}

async function setup(version = '1.0.0', flavor = 'green') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-selfup-'));
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.mkdir(path.join(root, 'vendor/collections'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), PKG(version));
  await fs.writeFile(path.join(root, 'config/self-update.json'), JSON.stringify({ flavor, autoCheck: false }));
  return root;
}

async function waitPhase(m, wanted, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = await m.summary();
    if (wanted.includes(s.job?.phase)) return s;
    await new Promise((r) => setTimeout(r, 40));
  }
  return m.summary();
}

test('自更新：检查选中当前形态的包，下载校验后进入待重启', async () => {
  const root = await setup();
  const next = makeZip([
    { name: 'wanyuan/package.json', data: PKG('1.0.1') },
    { name: 'wanyuan/src/index.js', data: 'export default 1;\n' }
  ]);
  const payload = releasePayload('1.0.1', next);
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) return new Response(JSON.stringify(payload), { status: 200 });
    return new Response(next, { status: 200, headers: { 'content-length': String(next.length) } });
  };
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  const checked = await m.check();
  assert.equal(checked.latest.version, '1.0.1');
  assert.equal(checked.latest.flavor, 'green');
  assert.equal(checked.updateAvailable, true);

  const applied = await m.apply();
  assert.equal(applied.accepted, true);
  const s = await waitPhase(m, ['ready', 'error', 'done']);
  assert.equal(s.job.phase, 'ready', s.job.error);
  assert.equal(s.job.version, '1.0.1');
  assert.equal(s.job.progress, 96);
  const stage = s.job.stageRoot;
  assert.equal(JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8')).version, '1.0.1');
  assert.ok(await fs.stat(path.join(stage, 'src/index.js')).then((x) => x.isFile()));
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：GitHub API 限流时用公开 Release 页兜底检查', async () => {
  const root = await setup();
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) {
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'content-type': 'application/json' }
      });
    }
    if (String(url).endsWith('/releases/latest')) {
      const r = new Response('', { status: 200 });
      Object.defineProperty(r, 'url', { value: 'https://github.com/HUOLIULI/wanyuan-guiyi/releases/tag/v1.0.1' });
      return r;
    }
    throw new Error(`unexpected ${url}`);
  };
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.check();
  assert.equal(s.latest.version, '1.0.1');
  assert.equal(s.latest.assetName, 'wanyuan-1.0.1-green.zip');
  assert.equal(s.latest.source, 'public');
  assert.equal(s.latest.digestMissing, true);
  assert.equal(s.updateAvailable, true);
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：公开 Release 资产页能补回官方 SHA256，限流时仍可校验安装', async () => {
  const root = await setup();
  const digest = `sha256:${'a'.repeat(64)}`;
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) {
      return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'content-type': 'application/json' }
      });
    }
    if (String(url).endsWith('/releases/latest')) {
      const r = new Response('', { status: 200 });
      Object.defineProperty(r, 'url', { value: 'https://github.com/HUOLIULI/wanyuan-guiyi/releases/tag/v1.0.1' });
      return r;
    }
    if (String(url).includes('/releases/expanded_assets/')) {
      return new Response(`
        <a href="/HUOLIULI/wanyuan-guiyi/releases/download/v1.0.1/wanyuan-1.0.1-green.zip">green</a>
        <clipboard-copy aria-label="Copy to clipboard digest for wanyuan-1.0.1-green.zip" type="button" value="${digest}"></clipboard-copy>
        <relative-time datetime="2026-12-22T08:39:03Z">2026-12-22T08:39:03Z</relative-time>
      `, { status: 200 });
    }
    throw new Error(`unexpected ${url}`);
  };
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.check();
  assert.equal(s.latest.source, 'public');
  assert.equal(s.latest.digest, digest);
  assert.equal(s.latest.digestMissing, false);
  assert.equal(s.latest.assetUpdatedAt, '2026-12-22T08:39:03Z');
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：同版本新构建按资产时间判定可覆盖', async () => {
  const root = await setup('1.0.0');
  await fs.writeFile(path.join(root, 'build-info.json'), JSON.stringify({ version: '1.0.0', builtAt: '2026-12-20T00:00:00Z' }));
  await fs.writeFile(path.join(root, 'config/self-update.json'), JSON.stringify({
    flavor: 'green', autoCheck: false, installedAt: '2026-12-20T00:00:00Z'
  }));
  const next = makeZip([
    { name: 'wanyuan/package.json', data: PKG('1.0.0') },
    { name: 'wanyuan/build-info.json', data: JSON.stringify({ version: '1.0.0', builtAt: '2026-12-22T08:36:00Z' }) },
    { name: 'wanyuan/src/index.js', data: 'export default 2;\n' }
  ]);
  const payload = releasePayload('1.0.0', next);
  payload.assets[0].updated_at = '2026-12-22T08:39:03Z';
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) return new Response(JSON.stringify(payload), { status: 200 });
    return new Response(next, { status: 200, headers: { 'content-length': String(next.length) } });
  };
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  const checked = await m.check();
  assert.equal(checked.latestStatus, 'overwrite');
  assert.equal(checked.overwriteAvailable, true);
  assert.equal(checked.updateAvailable, true);
  assert.equal(Date.parse(checked.installedAt), Date.parse('2026-12-20T00:00:00Z'));

  const applied = await m.apply();
  assert.equal(applied.accepted, true);
  const s = await waitPhase(m, ['ready', 'error', 'done']);
  assert.equal(s.job.phase, 'ready', s.job.error);
  assert.equal(s.job.version, '1.0.0');
  assert.equal(s.job.assetUpdatedAt, '2026-12-22T08:39:03Z');
  assert.equal(JSON.parse(await fs.readFile(path.join(s.job.stageRoot, 'package.json'), 'utf8')).version, '1.0.0');
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：同版本但远端资产在宽限期内或更旧，不提示覆盖', async () => {
  const root = await setup('1.0.0');
  await fs.writeFile(path.join(root, 'build-info.json'), JSON.stringify({ version: '1.0.0', builtAt: '2026-12-22T08:35:00Z' }));
  await fs.writeFile(path.join(root, 'config/self-update.json'), JSON.stringify({
    flavor: 'green', autoCheck: false, installedAt: '2026-12-22T08:35:00Z'
  }));
  const payload = releasePayload('1.0.0', makeZip([{ name: 'wanyuan/package.json', data: PKG('1.0.0') }]));
  payload.assets[0].updated_at = '2026-12-22T08:39:03Z';
  const fetchImpl = async () => new Response(JSON.stringify(payload), { status: 200 });
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.check();
  assert.equal(s.latestStatus, 'same');
  assert.equal(s.overwriteAvailable, false);
  assert.equal(s.updateAvailable, false);
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：同版本重启但缺少本轮成功凭据时不冒充更新成功', async () => {
  const root = await setup('1.0.0');
  await fs.mkdir(path.join(root, '.runtime', 'updates'), { recursive: true });
  await fs.writeFile(path.join(root, 'config/self-update.json'), JSON.stringify({
    flavor: 'green',
    autoCheck: false,
    installedAt: '2026-12-20T00:00:00Z',
    job: { id: 'up-same-new', phase: 'restarting', fromVersion: '1.0.0', version: '1.0.0', assetUpdatedAt: '2026-12-22T08:39:03Z', progress: 98 },
    latest: { version: '1.0.0', assetUpdatedAt: '2026-12-22T08:39:03Z' }
  }));
  await fs.writeFile(path.join(root, '.runtime', 'updates', 'result.json'), JSON.stringify({
    jobId: 'up-old', ok: false, error: '上一轮失败'
  }));
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl: async () => new Response('{}'), config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.summary();
  assert.equal(s.job.phase, 'error');
  assert.match(s.job.error, /成功凭据/);
  assert.equal(s.lastResult.ok, false);
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：同版本覆盖重启后用资产时间推进安装基线', async () => {
  const root = await setup('1.0.0');
  await fs.mkdir(path.join(root, '.runtime', 'updates'), { recursive: true });
  await fs.writeFile(path.join(root, 'config/self-update.json'), JSON.stringify({
    flavor: 'green',
    autoCheck: false,
    installedAt: '2026-12-20T00:00:00Z',
    job: { id: 'up-same', phase: 'restarting', fromVersion: '1.0.0', version: '1.0.0', assetUpdatedAt: '2026-12-22T08:39:03Z', progress: 98 },
    latest: { version: '1.0.0', assetUpdatedAt: '2026-12-22T08:39:03Z' }
  }));
  await fs.writeFile(path.join(root, '.runtime', 'updates', 'result.json'), JSON.stringify({
    jobId: 'up-same', ok: true, version: '1.0.0', finishedAt: '2026-12-22T08:41:00Z'
  }));
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl: async () => new Response('{}'), config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.summary();
  assert.equal(s.job.phase, 'done');
  assert.equal(s.lastResult.ok, true);
  assert.ok(Date.parse(s.installedAt) >= Date.parse('2026-12-22T08:39:03Z'));
  assert.equal(s.updateAvailable, false);
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：摘要不符时失败且不进入重启', async () => {
  const root = await setup();
  const next = makeZip([
    { name: 'wanyuan/package.json', data: PKG('1.0.1') },
    { name: 'wanyuan/src/index.js', data: 'export default 1;\n' }
  ]);
  const payload = releasePayload('1.0.1', next);
  payload.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) return new Response(JSON.stringify(payload), { status: 200 });
    return new Response(next, { status: 200 });
  };
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  await m.check();
  await m.apply();
  const s = await waitPhase(m, ['error', 'ready', 'done']);
  assert.equal(s.job.phase, 'error');
  assert.match(s.job.error, /SHA256/);
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：GitHub 下载自动测速并选最快线路，镜像不带 GitHub Token', async () => {
  const root = await setup();
  const next = makeZip([
    { name: 'wanyuan/package.json', data: PKG('1.0.1') },
    { name: 'wanyuan/src/index.js', data: 'export default 1;\n' }
  ]);
  const payload = releasePayload('1.0.1', next);
  payload.assets[0].browser_download_url = 'https://github.com/HUOLIULI/wanyuan-guiyi/releases/download/v1.0.1/wanyuan-1.0.1-green.zip';
  const seen = [];
  const fetchImpl = async (url, opts = {}) => {
    if (String(url).includes('api.github.com')) return new Response(JSON.stringify(payload), { status: 200 });
    seen.push({ url: String(url), auth: opts.headers?.Authorization || '' });
    const delay = String(url).startsWith('https://fast.example/') ? 5
      : String(url).startsWith('https://slow.example/') ? 80 : 160;
    await new Promise((r) => setTimeout(r, delay));
    return new Response(next, { status: 206, headers: { 'content-length': String(next.length), 'content-type': 'application/zip' } });
  };
  const m = await new SelfUpdateManager({
    root,
    version: '1.0.0',
    fetchImpl,
    config: {
      selfUpdate: {
        autoCheck: false,
        mirrors: [
          { id: 'slow', label: 'slow', prefix: 'https://slow.example/' },
          { id: 'fast', label: 'fast', prefix: 'https://fast.example/' }
        ]
      }
    }
  }).load();
  await m.check();
  await m.apply();
  const s = await waitPhase(m, ['ready', 'error', 'done']);
  assert.equal(s.job.phase, 'ready', s.job.error);
  assert.equal(s.job.accelerator, 'fast');
  const mirrorCalls = seen.filter((x) => !x.url.startsWith('https://github.com/'));
  assert.ok(mirrorCalls.length > 0);
  assert.ok(mirrorCalls.every((x) => !x.auth), '第三方镜像不得携带 GitHub Token');
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：arm64 安装只接受 arm64 包', async () => {
  const root = await setup('1.0.0', 'arm64');
  const next = makeZip([
    { name: 'wanyuan/package.json', data: PKG('1.0.1') },
    { name: 'wanyuan/src/index.js', data: 'export default 1;\n' }
  ]);
  const payload = releasePayload('1.0.1', next, 'arm64');
  const fetchImpl = async () => new Response(JSON.stringify(payload), { status: 200 });
  const m = await new SelfUpdateManager({ root, version: '1.0.0', fetchImpl, config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.check();
  assert.equal(s.flavor, 'arm64');
  assert.equal(s.latest.assetName, 'wanyuan-1.0.1-arm64.zip');
  await fs.rm(root, { recursive: true, force: true });
});

test('自更新：重启后版本已变，不被上一轮 result 卡在 restarting', async () => {
  const root = await setup('1.0.1');
  await fs.mkdir(path.join(root, '.runtime', 'updates'), { recursive: true });
  await fs.writeFile(path.join(root, 'config/self-update.json'), JSON.stringify({
    flavor: 'green',
    autoCheck: false,
    job: { id: 'up-new', phase: 'restarting', fromVersion: '1.0.0', version: '1.0.1', progress: 98 },
    latest: { version: '1.0.1' }
  }));
  await fs.writeFile(path.join(root, '.runtime', 'updates', 'result.json'), JSON.stringify({
    jobId: 'up-old',
    ok: false,
    error: '上一轮失败'
  }));
  const m = await new SelfUpdateManager({ root, version: '1.0.1', fetchImpl: async () => new Response('{}'), config: { selfUpdate: { autoCheck: false } } }).load();
  const s = await m.summary();
  assert.equal(s.job.phase, 'done');
  assert.equal(s.lastResult.ok, true);
  await fs.rm(root, { recursive: true, force: true });
});
