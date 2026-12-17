#!/usr/bin/env node
/**
 * 一键演示：起一个本地 mock 站 + 网关，把 examples/sources 下的七种源全部注册进去。
 *
 *   npm run demo            # 默认 http://127.0.0.1:7788
 *   PORT=9000 npm run demo
 *
 * 演示服务会打印一组可直接点开的地址：管理页、T4 配置、聚合搜索、CMS 兼容接口。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockSite } from '../examples/mock-site.mjs';
import { boot } from '../src/index.js';
import { startServer } from '../src/server/app.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'examples', 'sources');

const site = await startMockSite();
const base = site.url;
const read = async (name) => (await fs.readFile(path.join(SRC, name), 'utf8')).replaceAll('__BASE__', base);
const readJson = async (name) => JSON.parse(await read(name));

const sources = [
  { id: 'demo-book', name: '示例·CSS 书源', engine: 'legado', mediaType: 'novel', raw: await readJson('legado-book.json') },
  { id: 'demo-json', name: '示例·JSON 书源', engine: 'legado', mediaType: 'novel', raw: await readJson('legado-json.json') },
  { id: 'demo-comic', name: '示例·漫画源', engine: 'legado', mediaType: 'comic', raw: await readJson('legado-comic.json') },
  { id: 'demo-rss', name: '示例·订阅源', engine: 'legado-rss', mediaType: 'rss', raw: await readJson('legado-rss.json') },
  { id: 'demo-dr3', name: '示例·drpy3 源', engine: 'drpy3', mediaType: 'video', raw: await read('drpy3-demo.js') },
  { id: 'demo-dr2', name: '示例·drpy2 源', engine: 'drpy2', mediaType: 'video', raw: await read('drpy2-demo.js') },
  {
    id: 'demo-py',
    name: '示例·Python 源',
    engine: 'tvbox-py',
    mediaType: 'video',
    raw: await read('py-demo.py'),
    extend: base
  }
];

// TVBox 聚合配置：一个配置展开成多个站点源
const tvbox = await readJson('tvbox-sites.json');
for (const s of tvbox.sites) {
  sources.push({
    id: s.key,
    name: s.name,
    engine: 'tvbox-json',
    mediaType: 'video',
    url: s.api,
    headers: s.header || {}
  });
}

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wanyuan-demo-'));
await fs.writeFile(
  path.join(dir, 'sources.json'),
  JSON.stringify({ server: { port: Number(process.env.PORT) || 7788, persist: false }, sources }, null, 2),
  'utf8'
);

const ctx = await boot({ configDir: dir });
ctx.config.persist = false;
const server = await startServer(ctx);
const port = server.address().port;

// 源仓库：把 mock 站的上游清单同步一遍（好源 / 镜像 / 死链）
let syncLine = '';
if (ctx.repo) {
  await ctx.repo.addUpstream({ url: `${base}/upstream/sources.json`, name: '演示上游' });
  const sync = await ctx.repo.sync({ keyword: '测试' });
  syncLine = `源仓库      拉取 ${sync.pulled} · 去重 ${sync.duplicated} · 不可用 ${sync.dead} · 入库 ${sync.imported}`;
}

// AI 造源：给首页地址，自动探测并自检（不重复入库）
let aiLine = '';
if (ctx.ai) {
  const made = await ctx.ai.make({ url: `${base}/`, keyword: '测试', register: false });
  const steps = made.report?.verify?.steps || {};
  aiLine = `AI 造源     ${made.ok ? '自检通过' : '自检未过'} · 搜索 ${steps.search ?? 0} 条 · 目录 ${steps.toc ?? 0} · 正文 ${steps.content ?? 0} 字`;
}

console.log(`\n演示源站点：${base}`);
console.log(`管理页      http://127.0.0.1:${port}/`);
console.log(`T4 配置     http://127.0.0.1:${port}/t4.json`);
console.log(`聚合搜索    http://127.0.0.1:${port}/api/v1/search?wd=${encodeURIComponent('测试')}`);
console.log(`CMS 兼容    http://127.0.0.1:${port}/api.php/provide/vod?ac=list`);
console.log(`健康检查    http://127.0.0.1:${port}/api/v1/health`);
console.log(`源仓库      http://127.0.0.1:${port}/api/v1/repo`);
console.log(`AI 助手     http://127.0.0.1:${port}/api/v1/ai`);
if (syncLine) console.log(`\n${syncLine}`);
if (aiLine) console.log(aiLine);
console.log('\nCtrl+C 退出\n');

const shutdown = async () => {
  server.close();
  for (const rt of ctx.gateway.runtimes.values()) await rt.adapter.dispose?.();
  await site.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
