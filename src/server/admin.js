import { escapeHtml as esc } from '../core/text.js';
/**
 * 管理台：源清单 + 导入 + 启停 + 单源测试 + 仓库同步 + AI 造源/体检。
 *
 * 结构上拆成四份，改哪块动哪个文件，不用在七百行里翻：
 *   admin/page.html   骨架（导航、卡片位、各视图）—— 动态片段用 __X__ 占位
 *   admin/styles/*.css 样式，按文件名排序拼接；编号只用来定级联顺序
 *   admin/app/*.js    前端脚本，按文件名排序拼成一段（自己从 URL / localStorage 取 token，无需注入）
 *   admin.js          这一层：读资源、填占位、拼成一页
 *
 * 前端为什么拆成 app/ 下十几个文件而不是一个大 app.js：
 * 一千四百行、十来个板块塞一个文件里，改 IPTV 得先滚过猫源。拆开之后每块一个文件、
 * 谁坏改谁。但拆文件不能拆作用域——这些片段仍然拼在同一个 IIFE 里跑，共享 TOKEN/state，
 * 不用为了「模块化」去发明一套全局命名空间和依赖注入。
 *
 * 仍然零前端依赖、零构建：文件随包走，手机浏览器直接能开。
 * 页面本身不持有业务逻辑，所有读写都走 /api/v1/*。
 */
import fs from 'node:fs';

const read = (name) => fs.readFileSync(new URL(`./admin/${name}`, import.meta.url), 'utf8');


/**
 * 前端片段：admin/app/ 下按文件名排序拼接。
 * 00-core 定义 IIFE 开头和共享状态，99-router 收尾，中间每块是独立板块。
 * 拼完仍是一个作用域，所以片段之间可以自由互相调用，不需要导出。
 */
function readApp() {
  const dir = new URL('./admin/app/', import.meta.url);
  const names = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.js'))
    .sort();
  if (!names.length) throw new Error('管理台前端片段为空：admin/app/*.js 一个都没找到');
  // 编号前缀只用来定顺序：没编号会按字母排，把 30-tvbox 排到 20-sources 前面
  const missing = names.filter((n) => !/^\d\d-/.test(n));
  if (missing.length) throw new Error(`前端片段要以两位数字开头：${missing.join(', ')}`);
  return names.map((n) => read(`app/${n}`)).join('\n');
}

/**
 * 样式片段：admin/styles/ 下按文件名排序拼接。
 * join('') 保留分片原有换行；拼接结果必须与拆分前的 style.css 逐字节一致，
 * 这样拆文件不会改变任何选择器优先级或覆盖顺序。
 */
function readStyle() {
  const dir = new URL('./admin/styles/', import.meta.url);
  const names = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.css'))
    .sort();
  if (!names.length) throw new Error('管理台样式片段为空：admin/styles/*.css 一个都没找到');
  const missing = names.filter((n) => !/^\d\d-/.test(n));
  if (missing.length) throw new Error(`样式片段要以两位数字开头：${missing.join(', ')}`);
  return names.map((n) => read(`styles/${n}`)).join('');
}

// 渲染时现读：管理台是冷路径，一次请求读十几个小文件不值一提，
// 换来的是改前端片段不用重启总服务（启动时缓存会把新代码一直挡在门外）。

// 导航图标（与 page.html 里手写的两枚同源，Phosphor regular）
const IC_TV = `<svg class="ic" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M216,64H147.31l34.35-34.34a8,8,0,1,0-11.32-11.32L136,52.69,101.66,18.34A8,8,0,0,0,90.34,29.66L124.69,64H40A16,16,0,0,0,24,80V200a16,16,0,0,0,16,16H216a16,16,0,0,0,16-16V80A16,16,0,0,0,216,64Zm0,136H40V80H216Z"/></svg>`;
const IC_TVBOX =
  '<svg class="ic" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M208,40H48A24,24,0,0,0,24,64V176a24,24,0,0,0,24,24H208a24,24,0,0,0,24-24V64A24,24,0,0,0,208,40Zm8,136a8,8,0,0,1-8,8H48a8,8,0,0,1-8-8V64a8,8,0,0,1,8-8H208a8,8,0,0,1,8,8Zm-48,48a8,8,0,0,1-8,8H96a8,8,0,0,1,0-16h64A8,8,0,0,1,168,224Z"/></svg>';
const IC_AUTO = `<svg class="ic" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm0,192a88,88,0,1,1,88-88A88.1,88.1,0,0,1,128,216Zm64-88a8,8,0,0,1-8,8H128a8,8,0,0,1-8-8V72a8,8,0,0,1,16,0v48h48A8,8,0,0,1,192,128Z"/></svg>`;
const IC_POOL = `<svg class="ic" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M128,24C74.17,24,32,37.43,32,54V202c0,16.57,42.17,30,96,30s96-13.43,96-30V54C224,37.43,181.83,24,128,24Zm80,178c0,6.59-32.43,18-80,18s-80-11.41-80-18V170.6c15.06,7.5,45.9,15.4,80,15.4s64.94-7.9,80-15.4Zm0-56c0,6.59-32.43,18-80,18s-80-11.41-80-18V114.6c15.06,7.5,45.9,15.4,80,15.4s64.94-7.9,80-15.4Zm0-56c0,6.59-32.43,18-80,18S48,96.59,48,90V58.6C63.06,66.1,93.9,74,128,74s64.94-7.9,80-15.4Z"/></svg>`;
const IC_SYS = `<svg class="ic" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M40,88H73a32,32,0,0,0,62,0h81a8,8,0,0,0,0-16H135a32,32,0,0,0-62,0H40a8,8,0,0,0,0,16Zm64-24A16,16,0,1,1,88,80,16,16,0,0,1,104,64ZM216,168H199a32,32,0,0,0-62,0H40a8,8,0,0,0,0,16h97a32,32,0,0,0,62,0h17a8,8,0,0,0,0-16Zm-48,24a16,16,0,1,1,16-16A16,16,0,0,1,168,192Z"/></svg>`;
const IC_SPARK = `<svg class="ic" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M197.58,129.06,146,110l-19-51.62a15.92,15.92,0,0,0-29.88,0L78,110l-51.62,19a15.92,15.92,0,0,0,0,29.88L78,178l19,51.62a15.92,15.92,0,0,0,29.88,0L146,178l51.62-19a15.92,15.92,0,0,0,0-29.88ZM137,164.22a8,8,0,0,0-4.74,4.74L112,223.85,91.78,169A8,8,0,0,0,87,164.22L32.15,144,87,123.78A8,8,0,0,0,91.78,119L112,64.15,132.22,119a8,8,0,0,0,4.74,4.74L191.85,144Z"/></svg>`;

export async function renderIndex(ctx, { nonce = '' } = {}) {
  const { registry, gateway } = ctx;
  const entries = registry.list();
  const health = gateway.health();
  const repoStat = ctx.repo ? ctx.repo.stats() : null;
  const upstreams = ctx.repo ? ctx.repo.listUpstreams().length : 0;
  const aiStat = ctx.ai ? ctx.ai.status() : null;
  const iptvStat = ctx.iptv ? ctx.iptv.stats() : null;
  // 猫源统计：实例状态是内存里的，站点数取上次探活/拉表的结果，不在这里起进程
  const catHosts = ctx.catvod ? ctx.catvod.status() : [];
  const catProbe = ctx.catvod?.probeResult?.results || [];
  const catStat = ctx.catvod
    ? {
        hosts: catHosts.length,
        running: catHosts.filter((h) => h.running).length,
        // 进程没起时 h.sites 是 0，得用磁盘缓存里的站点表，否则面板显示「猫源站点 0」
        sites: ctx.catvod.countSites ? ctx.catvod.countSites() : ctx.catvod.sitesCache?.list?.length || 0,
        probed: catProbe.length,
        ok: catProbe.filter((r) => r.ok).length
      }
    : null;

  // 指标条按板块各一套：切到哪个板块只看那个板块的数，
  // 不用在一堆「猫源站点 185」里找「我这板块到底有几个源」
  const LEGADO_ENGINES = new Set(['legado', 'legado-rss']);
  const TVBOX_ENGINES = new Set(['tvbox-json', 'tvbox-xml', 'drpy2', 'drpy3', 'tvbox-py']);

  const lgEntries = entries.filter((e) => LEGADO_ENGINES.has(e.engine));
  const lgOk = health.sources.filter((h) => LEGADO_ENGINES.has(h.engine) && h.ok).length;
  const lgBooks = lgEntries.filter((e) => e.engine === 'legado' && e.mediaType !== 'comic').length;
  const lgComics = lgEntries.filter((e) => e.mediaType === 'comic').length;
  const lgRss = lgEntries.filter((e) => e.engine === 'legado-rss').length;

  const tvEntries = entries.filter((e) => TVBOX_ENGINES.has(e.engine));
  const tvOk = health.sources.filter((h) => TVBOX_ENGINES.has(h.engine) && h.ok).length;

  function cardRow(items, board) {
    const cell = ([label, value, key], i) =>
      `<div class="card" data-k="${board}-${key}" data-label="${esc(label)}" data-idx="${String(i + 1).padStart(2, '0')}"><b data-k="${board}-${key}">${esc(value)}</b></div>`;
    return `<div class="cards" data-board="${board}">${items.filter(Boolean).map(cell).join('')}</div>`;
  }

  const sysCards = [
    ['内存占用', `${health.memory}\u00A0MB`, 'memory'],
    ['已运行', `${health.uptime}s`, 'uptime']
  ];
  const aiCards = [
    aiStat ? ['AI 技能', aiStat.skills?.total ?? 0, 'skills'] : null,
    aiStat ? ['分类模式', aiStat.classify?.mode === 'llm' ? '模型' : '本地规则', 'llm'] : null
  ];

  const cards =
    cardRow(
      [
        ['Legado 源', lgEntries.length, 'sources'],
        ['已测可用', lgOk, 'ok'],
        ['书源', lgBooks, 'books'],
        ['漫画源', lgComics, 'comics'],
        ['订阅源', lgRss, 'rss'],
        ['已运行', `${health.uptime}s`, 'uptime']
      ],
      'legado'
    ) +
    cardRow(
      [
        catStat ? ['猫源实例', catStat.hosts, 'cat'] : null,
        catStat ? ['猫源站点', catStat.sites, 'catsites'] : null,
        ['影视站', tvEntries.length, 'cms'],
        ['已测可用', tvOk, 'ok'],
        ['上游仓库', upstreams, 'upstreams'],
        ['候选 / 入库', `${repoStat?.candidates ?? 0}/${repoStat?.imported ?? 0}`, 'repo']
      ],
      'tvbox'
    ) +
    (iptvStat ? cardRow(
      [
        ['直播频道', iptvStat.channels, 'channels'],
        ['直播线路', iptvStat ? iptvStat.lines : 0, 'lines'],
        ['实测可用', iptvStat ? (iptvStat.aliveLines ?? 0) : 0, 'ok'],
        ['上游源', iptvStat ? (iptvStat.sources ?? 0) : 0, 'sources'],
        ['已测线路', iptvStat ? (iptvStat.probed ?? 0) : 0, 'probed'],
        // 这一格原来是进程运行时长，和直播没有半点关系：站在 IPTV 页最想看的是
        // 「上一次测速是什么时候的结论」，测速决定排序，时间过期了排序就不可信
        ['最后测速', probeTime(iptvStat.lastProbeAt), 'probed_at']
      ],
      'iptv'
    ) : '') +
    // 「AI 助手」和「接口」两页共用这排指标。以前把源/猫源/直播/仓库十几项全搬上来，
    // 打开 AI 页先看到 12 个跟自己无关的数字，要办的事被挤到第二屏。
    // 这里只留「这套系统现在有多少源」+ 两个 AI 状态，其余各页各看各的。
    cardRow(
      [
        ['注册源', entries.length, 'sources'],
        ['活跃源', health.sources.length, 'ok'],
        ['上游仓库', upstreams, 'upstreams'],
        ['候选 / 入库', `${repoStat?.candidates ?? 0}/${repoStat?.imported ?? 0}`, 'repo'],
        ...aiCards
      ],
      'tools'
    );

  const body = read('page.html').replace('__VERSION__', esc(ctx.version || '0.6.6'))
    .replace('__CARDS__', cards)
    // 源仓库已归到 Legado 板块的二级分类里，导航不再单独占一项
    .replace('__REPO_TAB__', '')
    .replace('__SYS_TAB__', `<button data-tab="system" data-en="SYSTEM">${IC_SYS}<span>系统</span></button>`)
    .replace('__AI_TAB__', '')
    .replace('__TV_TAB__', '')
    .replace('__TVBOX_TAB__', '')
    .replace(
      '__API_TAB__',
      `<button data-tab="api" data-en="ACCESS">${IC_TVBOX}<span>接入</span></button>`
    );

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"/>
<meta name="theme-color" content="#0F1419"/>
<meta name="color-scheme" content="dark"/>
<title>万源归一 · 控制台</title>
<link rel="manifest" href="/admin/manifest.webmanifest"/>
<link rel="icon" href="/admin/pwa/icon-192.png" sizes="192x192" type="image/png"/>
<link rel="apple-touch-icon" href="/admin/pwa/apple-touch-icon.png"/>
<meta name="apple-mobile-web-app-capable" content="yes"/>
<meta name="apple-mobile-web-app-title" content="万源归一"/>
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent"/>
<meta name="mobile-web-app-capable" content="yes"/>
<meta name="application-name" content="万源归一"/>
<link rel="preload" href="/admin/fonts/MiSansVF.16240990c6f7f7dd.0.woff2" as="font" type="font/woff2" crossorigin/>
<link rel="stylesheet" href="/admin/fonts/misans.css"/>
<style>
${readStyle()}</style></head><body>
${body}
<script nonce="${esc(nonce)}" src="/admin/hls.min.js"></script>
<script nonce="${esc(nonce)}">
${readApp()}</script>
</body></html>`;
}


/** 「12-14 17:26」这种短时间，用于卡片；没有就写「未测」。 */
function probeTime(at) {
  if (!at) return '未测';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '未测';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
