#!/usr/bin/env node
/**
 * 绿色包发布闸门：不许「没测试也退出 0」。
 *
 * 用法：node scripts/check-release.mjs <已暂存的 wanyuan 目录>
 *
 * 这里跑的是对「真正要发出去的包」的断言，不是只看源仓库：
 *   - 包结构/依赖/出厂配置
 *   - T4 与 TVBox 两种配置的真实 api 形态
 *   - 导出路由表确实覆盖三条裸路由
 *   - 管理台不再把 7788 写死在可见文案里
 *   - 成人出口默认关闭，且导出闸门会拒绝
 * 断言数少于 10 也直接失败：防止脚本被改空后再次出现“假绿”。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const app = path.resolve(args.find((a) => !a.startsWith('--')) || '');
const allowNoDeps = args.includes('--allow-no-deps');
if (!app || !fs.existsSync(app)) {
  console.error('✗ 缺少待检查的包目录');
  process.exit(1);
}

let checks = 0;
async function check(name, fn) {
  try {
    const value = await fn();
    checks += 1;
    console.log(`✓ ${name}${value === undefined ? '' : `：${value}`}`);
  } catch (err) {
    console.error(`✗ ${name}：${err.message}`);
    process.exit(1);
  }
}

async function importApp(rel) {
  return import(pathToFileURL(path.join(app, rel)).href);
}

const pkg = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
await check('包版本与入口', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, '版本号格式不对');
  assert.ok(fs.existsSync(path.join(app, 'src/index.js')), '缺 src/index.js');
  return pkg.version;
});

await check('绿色包启动脚本', () => {
  for (const f of ['install/start.sh', 'install/install.sh']) {
    assert.ok(fs.existsSync(path.join(app, f)), `缺 ${f}`);
  }
  assert.ok(fs.existsSync(path.join(app, 'install/start.bat')), '缺 install/start.bat');
});

await check('出厂配置安全', () => {
  const conf = JSON.parse(fs.readFileSync(path.join(app, 'config/sources.json'), 'utf8'));
  assert.equal(conf.server?.token || '', '', '绿色包不应携带开发机 token');
  assert.equal(Number(conf.server?.port), 7788, '绿色包默认端口应为 7788');
  assert.equal(conf.server?.host, '127.0.0.1', '默认只监听回环');
});

await check('成人出口默认关闭', () => {
  const ch = JSON.parse(fs.readFileSync(path.join(app, 'config/channels.json'), 'utf8'));
  assert.equal(!!ch.adult?.enabled, false, '绿色包出厂必须关闭成人出口');
});

await check('生产依赖已随包', () => {
  if (allowNoDeps) return 'slim：跳过依赖';
  for (const dep of ['cheerio', 'jsonpath-plus', 'xpath', '@xmldom/xmldom', 'iconv-lite']) {
    assert.ok(fs.existsSync(path.join(app, 'node_modules', dep, 'package.json')), `缺依赖 ${dep}`);
  }
});

const { buildT4Config } = await importApp('src/server/t4.js');
const { buildDsConfig } = await importApp('src/server/site-api.js');
const entries = [
  { id: 'book-1', name: '测试书源', mediaType: 'novel', engine: 'legado', enabled: true, channel: 'pure', raw: { searchUrl: '/s?q=' } },
  { id: 'film-1', name: '测试影视', mediaType: 'video', engine: 'drpy3', enabled: true, channel: 'pure', raw: {} }
];
const fakeRegistry = { list: () => entries };

await check('T4 配置写 /t4/<token>/<key>', () => {
  const cfg = buildT4Config({ registry: fakeRegistry, baseUrl: 'http://127.0.0.1:7788', token: 'abc' });
  assert.equal(cfg.sites.length, 2);
  for (const s of cfg.sites) assert.match(s.api, /^http:\/\/127\.0\.0\.1:7788\/t4\/abc\/[0-9a-f]+$/);
  return cfg.sites.length;
});

await check('TVBox 配置写 /api/<token>/<key>', () => {
  const cfg = buildDsConfig({ registry: fakeRegistry, baseUrl: 'http://127.0.0.1:7788', token: 'abc' });
  assert.equal(cfg.sites.length, 2);
  for (const s of cfg.sites) {
    assert.match(s.api, /^http:\/\/127\.0\.0\.1:7788\/api\/abc\/[0-9a-f]+$/);
    assert.ok(!s.api.includes('/t4/'));
  }
  return cfg.sites.length;
});

await check('阅读源带书架标签', () => {
  const t4 = buildT4Config({ registry: fakeRegistry, baseUrl: 'http://x', token: '' });
  const book = t4.sites.find((s) => s.wanyuanId === 'book-1');
  assert.ok(book.name.includes('[书]'), 'T4 阅读源缺 [书] 标签');
  const ds = buildDsConfig({ registry: fakeRegistry, baseUrl: 'http://x', token: '' });
  assert.equal(ds.sites.find((s) => s.key === book.key)['类型'], '小说');
});

const exportMod = await importApp('src/server/export.js');
await check('三条裸导出路由真实存在', () => {
  for (const [p, kind] of [['/export/t4.json', 't4'], ['/export/tvbox.json', 'tvbox'], ['/export/legado.json', 'legado']]) {
    assert.equal(exportMod.EXPORT_ROUTES[p]?.kind, kind, `${p} 未注册`);
  }
});

await check('成人导出默认被闸门拒绝', async () => {
  let rejected = false;
  try {
    await exportMod.exportOptions(
      {
        registry: { list: () => entries },
        gateway: {},
        channels: { isOpen: () => false, assertOpen: () => { throw new Error('adult closed'); } },
        configDir: path.join(app, 'config')
      },
      new URLSearchParams('channel=adult'),
      { baseUrl: 'http://x' }
    );
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, '成人导出在出口关闭时仍可生成');
});

await check('管理台端口来自动态锚点', () => {
  const html = fs.readFileSync(path.join(app, 'src/server/admin/page.html'), 'utf8');
  for (const id of ['railPort', 'apiPortKicker', 'apiPortStat', 'apiPortCore', 'apiPortNote']) {
    assert.ok(html.includes(`id="${id}"`), `缺动态端口锚点 ${id}`);
  }
  assert.ok(!/>7788<\/b>/.test(html), '页面仍写死 7788');
});

if (checks < 10) {
  console.error(`✗ 只执行了 ${checks} 项断言，少于发布要求的 10 项`);
  process.exit(1);
}
console.log(`\n发布闸门通过：${checks} 项断言`);
