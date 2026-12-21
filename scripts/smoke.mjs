#!/usr/bin/env node
/**
 * 运行态冒烟：验证“真正对外承诺的入口”，不是只跑单元测试。
 *
 * 用法：
 *   WANYUAN_TOKEN=wy-xxx npm run smoke
 *   WANYUAN_SMOKE_BASE=http://127.0.0.1:7788 WANYUAN_TOKEN=wy-xxx node scripts/smoke.mjs --search
 *
 * 默认只跑稳定入口（页面、T4、兼容出口、核心 API、书架、模块、AI 配置）。
 * --search 额外跑一次真实聚合搜索，耗时取决于源站，不计入必过项。
 */
const BASE = (process.env.WANYUAN_SMOKE_BASE || 'http://127.0.0.1:7788').replace(/\/$/, '');
const TOKEN = process.env.WANYUAN_SMOKE_TOKEN || process.env.WANYUAN_TOKEN || '';
const WITH_SEARCH = process.argv.includes('--search');

function url(path) {
  const u = new URL(path, BASE);
  if (TOKEN && !u.searchParams.has('pwd')) u.searchParams.set('pwd', TOKEN);
  return u;
}

async function get(path, { timeout = 15000 } = {}) {
  const res = await fetch(url(path), { signal: AbortSignal.timeout(timeout), redirect: 'follow' });
  const body = await res.text();
  return { status: res.status, type: res.headers.get('content-type') || '', body };
}

let passed = 0;
let failed = 0;
const rows = [];

function ok(name, detail) {
  passed += 1;
  rows.push({ name, result: 'PASS', detail });
}

function bad(name, detail) {
  failed += 1;
  rows.push({ name, result: 'FAIL', detail });
}

async function check(name, fn) {
  try {
    const detail = await fn();
    ok(name, detail);
  } catch (error) {
    bad(name, error?.message || String(error));
  }
}

function must(cond, message) {
  if (!cond) throw new Error(message);
}

await check('健康探针 /healthz', async () => {
  const r = await get('/healthz');
  must(r.status === 204, `HTTP ${r.status}`);
  return '204';
});

await check('管理台 /', async () => {
  const r = await get('/');
  must(r.status === 200, `HTTP ${r.status}`);
  must(r.body.includes('万源归一'), '页面没有产品名');
  const v = r.body.match(/class="brand">[\s\S]*?<em>v(\d+\.\d+\.\d+)<\/em>/)?.[1];
  must(v, '页面没有版本号');
  return `v${v}`;
});

await check('新手说明 /guide', async () => {
  const r = await get('/guide');
  must(r.status === 200, `HTTP ${r.status}`);
  must(r.body.includes('先把它跑起来'), '缺少新手引导正文');
  must(!r.body.includes('__VERSION__') && !r.body.includes('__PORT__'), '模板占位符残留');
  return '可离线阅读，不要求 token';
});

await check('网页前端 /app/', async () => {
  const r = await get('/app/');
  must(r.status === 200, `HTTP ${r.status}`);
  must(/音乐/.test(r.body) && /MV/.test(r.body), '前端骨架为空');
  must(!/id="view-read"/.test(r.body), '阅读前端应已移除');
  return '音乐 / MV 入口存在';
});

await check('T4 出口 /t4.json', async () => {
  const r = await get('/t4.json');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(Array.isArray(j.sites) && j.sites.length > 0, 'sites 为空');
  must(j.sites.every((s) => s.key && s.name && s.api), '存在缺 key/name/api 的站点');
  must(Array.isArray(j.parses), 'parses 不是数组');
  return `${j.sites.length} 个站点 / ${j.parses.length} 条解析 / ${j.lives?.length ?? 0} 个直播`;
});

await check('Legado 兼容出口 /json/pure.json', async () => {
  const r = await get('/json/pure.json');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(Array.isArray(j.sites) && j.sites.length > 0, 'sites 为空');
  return `${j.sites.length} 个站点`;
});

await check('CMS 兼容出口 /api.php', async () => {
  const r = await get('/api.php/provide/vod?ac=list', { timeout: 45000 });
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(Array.isArray(j.class) && j.class.length > 0, 'class 为空');
  return `${j.class.length} 个分类`;
});

await check('单端口 API /api/v1/ping', async () => {
  const r = await get('/api/v1/ping');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(j.code === 0 && j.data?.pong === true, 'pong 不为 true');
  return j.data.time;
});

await check('源清单 /api/v1/sources', async () => {
  const r = await get('/api/v1/sources?limit=1');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(j.code === 0 && Array.isArray(j.data), 'data 不是数组');
  must(j.data.length > 0, '一条源都没有');
  return `${j.data[0].name} / ${j.data[0].engine}`;
});

await check('书架 /api/v1/shelf', async () => {
  const r = await get('/api/v1/shelf');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(j.code === 0 && Array.isArray(j.data?.items), 'items 不是数组');
  return `${j.data.items.length} 本`;
});

await check('模块状态 /api/v1/modules', async () => {
  const r = await get('/api/v1/modules');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(j.code === 0 && j.data?.summary, '缺少 summary');
  return `${j.data.summary.total} 个 / 运行 ${j.data.summary.running} / 错误 ${j.data.summary.error}`;
});

await check('AI 配置 /api/v1/ai', async () => {
  const r = await get('/api/v1/ai');
  must(r.status === 200, `HTTP ${r.status}`);
  const j = JSON.parse(r.body);
  must(j.code === 0 && j.data?.llm, '缺少 llm 状态');
  return `enabled=${j.data.llm.enabled} model=${j.data.llm.model || '-'} key=${j.data.llm.hasKey ? '已配置' : '未配置'}`;
});

await check('直播出口 /tv/all.txt', async () => {
  const r = await get('/tv/all.txt');
  must(r.status === 200, `HTTP ${r.status}`);
  must(r.body.includes('#genre#'), '不是 DIYP 分组格式');
  return `${r.body.split('\n').filter((l) => l.includes(',http')).length} 条线路`;
});

await check('音乐模块 /m/musicbox/', async () => {
  const r = await get('/m/musicbox/', { timeout: 20000 });
  must(r.status === 200, `HTTP ${r.status}`);
  return `${Math.round(r.body.length / 1024)} KB 页面`;
});

if (WITH_SEARCH) {
  await check('真实聚合搜索（可选）', async () => {
    const r = await get('/api/v1/search?wd=%E5%89%91%E6%9D%A5&limit=2', { timeout: 60000 });
    must(r.status === 200, `HTTP ${r.status}`);
    const j = JSON.parse(r.body);
    must(j.code === 0 && Array.isArray(j.data?.items), 'items 不是数组');
    must(j.data.items.length > 0, '没有搜到结果');
    return `${j.data.items.length} 条 / 总命中 ${j.data.total} / 覆盖 ${j.data.sources?.length ?? '?'} 源`;
  });
}

for (const row of rows) {
  console.log(`${row.result === 'PASS' ? '✓' : '✗'} ${row.name}  ${row.detail}`);
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
