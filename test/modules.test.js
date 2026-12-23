/**
 * 模块化内核的回归测试。
 *
 * 这一层最容易悄悄坏掉的地方不是「功能没写」，而是几条边界：
 *   1. 成人源漏进纯净出口（事故级）
 *   2. 卸载之后源还留在表里（以为卸了其实没卸）
 *   3. 重装之后源回不来（导入标记没有跟着清）
 * 所以测试刻意围绕这三件事写，而不是把每个函数都测一遍。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CHANNEL, ChannelService, classifyChannel, looksAdult, isAdultHost } from '../src/kernel/channel.js';
import { normalizeManifest } from '../src/kernel/manifest.js';
import { renderServiceIndex } from '../src/kernel/module.js';
import { importSourcePack, describePack } from '../src/kernel/pack.js';
import { ModuleHost } from '../src/kernel/host.js';
import { SourceRegistry } from '../src/core/registry.js';
import { buildT4Config } from '../src/server/t4.js';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

async function tmpdir(tag) {
  return fs.mkdtemp(path.join(os.tmpdir(), `wy-${tag}-`));
}

async function write(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf8');
}

/** 一个能跑的最小 ctx：注册表 + 假网关（只需要 invalidate）。 */
async function makeCtx(root) {
  const configDir = path.join(root, 'config');
  await fs.mkdir(configDir, { recursive: true });
  const registry = new SourceRegistry({ configDir, logger, persist: true });
  await registry.load();
  const gateway = { invalidate() {}, registry };
  return { configDir, registry, gateway, logger };
}

test('频道判定：英文走词边界，不能把 javascript 当成 jav', () => {
  assert.equal(looksAdult('javascript 逆向教程'), false);
  assert.equal(looksAdult('Java 书源'), false);
  assert.equal(looksAdult('JAVBUS 合集'), true);
  assert.equal(looksAdult('成人动漫'), true);
  assert.equal(looksAdult('🔞禁漫天堂'), true);
});

test('频道判定：域名优先，名称其次，覆盖表最高', () => {
  assert.equal(isAdultHost('www.missav.com'), true);
  assert.equal(isAdultHost('www.missavv.com'), false);
  assert.equal(isAdultHost('jmtt1.net'), true);
  assert.equal(classifyChannel({ name: '世界名著网', url: 'https://www.shijiemingzhu.com' }), CHANNEL.PURE);
  assert.equal(classifyChannel({ name: '某某站', url: 'https://javdb.com/api' }), CHANNEL.ADULT);
  assert.equal(classifyChannel({ name: '🔞合集' }), CHANNEL.ADULT);
  // 导入器默认打的 pure 章不能压过硬信号；否则禁漫/黄色仓库会漏进纯净 T4
  assert.equal(classifyChannel({ name: '禁漫天堂', url: 'https://jmtt1.net', channel: 'pure' }), CHANNEL.ADULT);
  assert.equal(classifyChannel({ name: '某站', url: 'https://wnacg.btbox.cc', channel: 'pure' }), CHANNEL.ADULT);
  assert.equal(classifyChannel({ name: '黄色仓库资源', channel: 'pure' }), CHANNEL.ADULT);
  assert.equal(classifyChannel({ name: '普通书源', channel: 'pure' }), CHANNEL.PURE);
  assert.equal(classifyChannel({ name: '普通源', channel: 'adult' }), CHANNEL.ADULT);
  // 人工改判压过一切自动判定
  assert.equal(classifyChannel({ id: 'x', name: '🔞合集' }, { overrides: { x: 'pure' } }), CHANNEL.PURE);
});

test('频道服务：成人出口关着时 assertOpen 直接 403', async () => {
  const root = await tmpdir('channel');
  const channels = new ChannelService({ configDir: path.join(root, 'config'), logger });
  await channels.load();
  assert.equal(channels.isOpen('adult'), false);
  assert.throws(() => channels.assertOpen('adult'), (err) => err.status === 403 || err.code === 'FORBIDDEN');
  await channels.setAdult(true, '测试');
  assert.ok(channels.isOpen('adult'));
  channels.assertOpen('adult');
  const stats = channels.stats([
    { id: 'a', name: '纯净源' },
    { id: 'b', name: '🔞成人源' }
  ]);
  assert.equal(stats.pure, 1);
  assert.equal(stats.adult, 1);
});

test('清单校验：字段不合法就报错，相对路径按清单目录解析', () => {
  const dir = '/tmp/mod-x';
  const m = normalizeManifest({ id: 'jdd', kind: 'service', service: { cwd: '../../vendor/x', entry: 'index.js', port: 7790 } }, { dir, origin: 'builtin' });
  assert.equal(m.kind, 'service');
  assert.equal(m.channel, 'pure');
  assert.equal(m.service.cwd, path.resolve(dir, '../../vendor/x'));
  assert.equal(m.service.entry, 'index.js');
  assert.throws(() => normalizeManifest({ id: 'Bad_ID' }, { dir }), /id 只能/);
  assert.throws(() => normalizeManifest({ id: 'ok', kind: 'plugin' }, { dir }), /kind 只能是/);
});

test('源包导入：JSON 批量 + 脚本源 + 跳过集合索引文件', async () => {
  const root = await tmpdir('pack');
  const { registry } = await makeCtx(root);
  const packDir = path.join(root, 'pack');
  await write(path.join(packDir, 'a.json'), {
    sources: [
      { bookSourceName: '普通书源', bookSourceUrl: 'https://a.example.com', ruleSearch: {} },
      { bookSourceName: '🔞成人书源', bookSourceUrl: 'https://b.example.com', ruleSearch: {} }
    ]
  });
  await write(path.join(packDir, 'b.js'), 'var rule = { title: "示例", host: "https://c.example.com", url: "/search/f/1" };');
  await write(path.join(packDir, 'sources.json (1).txt'), { sources: [{ file: 'a.json' }] });

  const res = await importSourcePack({ dir: packDir, registry, channel: 'pure', moduleId: 'demo', logger });
  assert.equal(res.imported, 3, '两个 JSON 源 + 一个脚本源');
  assert.equal(res.failed.length, 1, '集合索引文件要被跳过');
  assert.match(res.failed[0].error, /索引/);

  const list = registry.list();
  assert.equal(list.length, 3);
  assert.ok(list.every((e) => e.module === 'demo'));
  // 包级频道只是默认，源自身的成人信号优先
  assert.equal(list.find((e) => e.name.includes('成人')).channel, CHANNEL.ADULT);
  assert.equal(list.find((e) => e.name === '普通书源').channel, CHANNEL.PURE);

  const desc = await describePack(packDir);
  assert.ok(desc.files >= 3);
});

test('模块宿主：启用 → 自动导入 → 卸载摘源 → 重装再导回来', async () => {
  const root = await tmpdir('host');
  const ctx = await makeCtx(root);
  const mods = path.join(root, 'mods');
  const dataRoot = path.join(root, 'data');

  await write(path.join(mods, 'suite', 'manifest.json'), {
    id: 'suite', name: '套件', kind: 'native', system: true, order: 1
  });
  // 模块目录是平级的（和 src/modules/builtin 一样），父子关系由 manifest.parent 表达
  await write(path.join(mods, 'demo', 'manifest.json'), {
    id: 'demo', name: '示例子模块', parent: 'suite', kind: 'native', order: 10,
    packs: [{ id: 'p', label: '包', path: './pack', auto: true }]
  });
  await write(path.join(mods, 'demo', 'pack', 'x.json'), {
    sources: [{ bookSourceName: '甲', bookSourceUrl: 'https://a.example.com', ruleSearch: {} }]
  });

  const host = new ModuleHost({
    ctx,
    configDir: ctx.configDir,
    dataRoot,
    roots: [{ path: mods, scope: 'builtin' }],
    logger,
    channels: new ChannelService({ configDir: ctx.configDir, logger })
  });
  await host.load();
  assert.equal(host.list().length, 2);

  await host.enable('suite');
  assert.equal(ctx.registry.list().filter((e) => e.module === 'demo').length, 1, 'auto=true 的包应在启用时导入');

  const removed = await host.uninstall('demo');
  assert.equal(removed.sources.length, 1);
  assert.equal(ctx.registry.list().filter((e) => e.module === 'demo').length, 0, '卸载必须把源摘干净');

  await host.install({ id: 'demo' });
  await host.enable('demo');
  assert.equal(ctx.registry.list().filter((e) => e.module === 'demo').length, 1, '重装后源要能回来');
});

test('模块宿主：卸载进回收站 → listTrash 可见 → 从回收站重装 round-trip', async () => {
  const root = await tmpdir('trash');
  const ctx = await makeCtx(root);
  const mods = path.join(root, 'mods');
  const dataRoot = path.join(root, 'data');
  await write(path.join(mods, 'suite', 'manifest.json'), {
    id: 'suite', name: '套件', kind: 'native', system: true, order: 1
  });
  await write(path.join(mods, 'demo', 'manifest.json'), {
    id: 'demo', name: '可重装模块', parent: 'suite', kind: 'native', order: 10
  });
  const host = new ModuleHost({
    ctx,
    configDir: ctx.configDir,
    dataRoot,
    roots: [{ path: mods, scope: 'local' }],
    logger,
    channels: new ChannelService({ configDir: ctx.configDir, logger })
  });
  await host.load();
  await host.uninstall('demo');
  assert.equal(host.get('demo'), null, '卸载后不再出现在运行树');
  const trash = host.listTrash();
  assert.equal(trash.length, 1);
  assert.equal(trash[0].id, 'demo');
  assert.equal(trash[0].name, '可重装模块');

  const restored = await host.install({ id: 'demo' });
  assert.equal(restored.id, 'demo');
  assert.ok(host.get('demo'), '安装后模块要回到运行树');
  assert.equal(host.listTrash().length, 0, '重装后回收站项应消失');
});

test('模块宿主：运行中扫描只登记新应用，不重启也不重复', async () => {  const root = await tmpdir('scan');
  const ctx = await makeCtx(root);
  const apps = path.join(root, 'apps');
  const host = new ModuleHost({
    ctx,
    configDir: ctx.configDir,
    dataRoot: path.join(root, 'data'),
    roots: [{ path: apps, scope: 'local', apps: true }],
    logger
  });
  await host.load();
  assert.equal(host.list().length, 0, '空目录不该凭空出现模块');

  // 只有 package.json + main：走自动推断，不需要 app.json
  await write(path.join(apps, 'my-app', 'package.json'), {
    name: 'my-app', version: '1.0.0', main: 'server.js'
  });
  await write(path.join(apps, 'my-app', 'server.js'), 'console.log("hi")');

  const first = await host.scanNew();
  assert.deepEqual(first.added.map((x) => x.id), ['my-app']);
  assert.equal(host.get('my-app').enabled, false, '扫描只登记，不自动启动');
  assert.equal(host.get('my-app').manifest.service.entry, 'server.js');

  const again = await host.scanNew();
  assert.equal(again.added.length, 0, '重复扫描不能生成第二份模块');
  assert.equal(host.list().length, 1);
});

test('双出口：T4 配置按频道切开，成人源不会出现在纯净配置里', async () => {
  const root = await tmpdir('outlet');
  const { registry } = await makeCtx(root);
  // raw 给全：不给 raw 的 legado 源会被当成「远程书源」去预拉取，测试不该碰网络
  await registry.register({
    name: '纯净源', engine: 'legado', mediaType: 'novel', channel: 'pure',
    raw: { bookSourceName: '纯净源', bookSourceUrl: 'https://a.example.com', ruleSearch: {} }
  });
  await registry.register({
    name: '成人源', engine: 'legado', mediaType: 'novel', channel: 'adult',
    raw: { bookSourceName: '成人源', bookSourceUrl: 'https://b.example.com', ruleSearch: {} }
  });

  const pure = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788', channel: 'pure' });
  const adult = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788', channel: 'adult' });
  assert.equal(pure.sites.length, 1);
  // T4 站点名会带媒体类型后缀（纯净源[书]），这里只校验「进的是哪个源」
  assert.match(pure.sites[0].name, /^纯净源/);
  assert.ok(!pure.sites.some((x) => x.name.includes('成人')));
  assert.equal(adult.sites.length, 1);
  assert.match(adult.sites[0].name, /^成人源/);
});


test('纯 API 子服务：清单保留 infoRoot/apiIndex，索引页列出接口且不吐原始 HTML', () => {
  const dir = path.join(os.tmpdir(), 'wy-index');
  const m = normalizeManifest(
    {
      id: 'api-only', name: '纯接口<服务>', kind: 'service', infoRoot: true,
      apiIndex: [{ path: '/api/home', desc: '首页' }, { path: '<script>x</script>', desc: '坏路径' }],
      service: { cwd: '.', entry: 'index.js', port: 7801, seedFiles: { 'teen.txt': '0' } }
    },
    dir
  );
  assert.equal(m.infoRoot, true);
  assert.equal(m.apiIndex.length, 2, '接口清单要活着穿过归一化');
  assert.equal(m.service.seedFiles['teen.txt'], '0', '首次启动的初始文件要保留');
  const html = renderServiceIndex({ id: 'api-only', status: 'running', manifest: m });
  assert.match(html, /纯接口&lt;服务&gt;/, '名字要转义');
  assert.match(html, /\/api\/home/);
  assert.match(html, /&lt;script&gt;/, '路径里的标签必须转义');
  assert.ok(!html.includes('<script>x</script>'));
  assert.match(html, /统一出口/);
});
