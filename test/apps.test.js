import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildAppManifest, parseStartScript, toAppId } from '../src/kernel/apps.js';
import { normalizeManifest } from '../src/kernel/manifest.js';
import { Supervisor } from '../src/kernel/supervisor.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

test('应用识别：目录名归一成合法 id，npm start 能抠出入口和参数', () => {
  assert.equal(toAppId('My_Node.App'), 'my-node-app');
  assert.equal(toAppId('123abc'), 'app-123abc');
  assert.deepEqual(parseStartScript('node server.cjs --port 3000'), {
    entry: 'server.cjs',
    args: ['--port', '3000']
  });
  assert.equal(parseStartScript('npm run build'), null);
});

test('应用清单：app.json 的 dir/entry/env 被解析成 service，默认给别名', async () => {
  const dir = path.join(HERE, 'fixtures', 'app-conf');
  const manifest = normalizeManifest(await buildAppManifest(dir), { dir, origin: 'builtin' });
  assert.equal(manifest.id, 'demo-app');
  assert.equal(manifest.kind, 'service');
  assert.equal(manifest.service.cwd, dir);
  assert.equal(manifest.service.entry, 'server.cjs');
  assert.equal(manifest.service.shim, true);
  assert.equal(manifest.webAlias, '/__demo-app');
  assert.equal(manifest.service.env.DEMO, '1');
});

test('应用清单：没有 app.json 时按 package.json 推断入口', async () => {
  const dir = path.join(ROOT, 'vendor', 'projects', 'lx-music-sync-server');
  const manifest = normalizeManifest(await buildAppManifest(dir), { dir, origin: 'app' });
  assert.equal(manifest.service.entry, 'index.js');
  assert.equal(manifest.service.cwd, dir);
  assert.ok(manifest.webAlias.startsWith('/__'));
});

test('端口收口：写死 19999 + 0.0.0.0 的原包也会被 shim 改到分配端口', async () => {
  const cwd = path.join(HERE, 'fixtures', 'hardcoded-port');
  const shim = path.join(ROOT, 'src', 'kernel', 'listen-shim.cjs');
  const sup = new Supervisor({
    id: 'shim-demo',
    cwd,
    entry: 'server.cjs',
    shim,
    port: 0,
    healthPath: '/',
    startMs: 10_000,
    logDir: path.join(cwd, '.logs')
  });
  const info = await sup.start();
  try {
    assert.equal(info.status, 'running', info.error);
    assert.notEqual(info.port, 19999);
    const res = await fetch(`http://127.0.0.1:${info.port}/ping`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /ok \/ping/);
  } finally {
    await sup.stop({ silent: true });
  }
});

test('内置应用：音乐只保留自有前端，hghubx 模块已彻底移除', async () => {
  const { buildAppManifest } = await import('../src/kernel/apps.js');
  const { normalizeManifest } = await import('../src/kernel/manifest.js');
  for (const [id, expectWeb] of [['music', ''], ['musicbox', '']]) {
    const dir = path.join(ROOT, 'apps', 'builtin', id);
    const manifest = normalizeManifest(await buildAppManifest(dir), { dir, origin: 'builtin' });
    assert.equal(manifest.webEntry, expectWeb);
    assert.ok(manifest.service.cwd.endsWith(path.basename(manifest.service.cwd)));
  }
  // 上游 115 源长期 401/503，源已归档删除；模块代码也一并移除，避免留下空壳。
  await assert.rejects(buildAppManifest(path.join(ROOT, 'apps', 'builtin', 'hghubx')));
});

test('模块桥：脚本里的根路径也改到前缀下，且不重复加前缀', async () => {
  const { rewriteRootPaths, rewriteModuleHtml } = await import('../src/kernel/bridge.js');
  assert.equal(rewriteRootPaths("fetch('/api/status')", '/m/music'), "fetch('/m/music/api/status')");
  assert.equal(rewriteRootPaths('url("/assets/a.png")', '/m/lx'), 'url("/m/lx/assets/a.png")');
  assert.equal(rewriteRootPaths("fetch('/m/music/api/status')", '/m/music'), "fetch('/m/music/api/status')");
  assert.equal(rewriteRootPaths("fetch('//cdn.example/a.js')", '/m/lx'), "fetch('//cdn.example/a.js')");
  // 拼接片段不能被当成根路径，否则 iframe 会拼成 .../m/jdd/
  assert.equal(rewriteRootPaths("frame.src='/__jdd/frame/' + k + '/?t=' + t", '/m/jdd'), "frame.src='/m/jdd/__jdd/frame/' + k + '/?t=' + t");
  // 根段白名单：只改站点根路径，接口片段留给前端自己拼
  assert.equal(
    rewriteRootPaths("fetch('/web/api' + '/feed')", '/m/jdd', ['web', '__jdd', 'media']),
    "fetch('/m/jdd/web/api' + '/feed')",
  );
  const html = rewriteModuleHtml('<head></head><body><a href="/x">x</a></body>', '/m/lx');
  assert.match(html, /<base href="\/m\/lx\/">/);
  assert.match(html, /href="\/m\/lx\/x"/);
  // 第三方页面的手机兜底：表格包横滑壳、补 viewport、不重复注入
  assert.match(html, /wy-mobile-shell/);
  assert.match(html, /wy-table-scroll/);
  assert.match(html, /name="viewport"/);
  assert.equal((rewriteModuleHtml(html, '/m/lx').match(/wy-mobile-shell/g) || []).length, 1);
});

test('增强应用按逻辑分组：短剧 / 音乐 / 播放，底层仍是独立模块', async () => {
  const want = { jdd: 'drama', hongguo: 'drama', music: 'music', musicbox: 'music', danmu: 'playback' };
  for (const [id, group] of Object.entries(want)) {
    const dir = path.join(ROOT, 'apps', 'builtin', id);
    const manifest = normalizeManifest(await buildAppManifest(dir), { dir, origin: 'builtin' });
    assert.equal(manifest.group, group, `${id} 应归到 ${group}`);
  }
});
