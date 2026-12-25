/**
 * 390px 触摸验收（headless Chrome + CDP，真实触摸事件，不是缩窗口截图）。
 *
 * 为什么要有这个脚本：V25/V29/V31 只做了「样式压缩」，没有任何真实触摸证据。
 * 这里用 Chrome 的移动端仿真 + Input.dispatchTouchEvent 真发触摸事件，
 * 量出按钮热区、横向溢出、切页、节目单弹层这些必须靠手指才能验的东西。
 *
 * 输出全部来自浏览器真实测量；缺项照实写「未验证」，不拿桌面预览冒充触摸验收。
 *
 * 用法：node scripts/verify-touch-390.mjs [http://127.0.0.1:7788]
 * 退出码：0 = 全部通过，1 = 有不合格项，2 = 没找到 Chrome / 服务打不开（未取证）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:7788';
// 配了 server.token 的实例必须带 ?token= 打开，否则页面里的 api() 全是 401，量出来的是空壳。
const TOKEN = process.argv[3] || process.env.WANYUAN_TOKEN || '';
const VIEWPORT = { width: 390, height: 844, dsf: 3 };
/** 触摸热区门槛：主要操作按钮 40px（iOS HIG 44 / Material 48，这里取能落地且不破坏桌面布局的下限）。 */
const MIN_BUTTON = 40;
const MIN_FIELD = 40;
const MIN_LINK = 24;
/** 勾选框：按最小可点面积算（20px 方框 + 四周 label 留白），比按钮小是合理的。 */
const MIN_CHECK = 24;

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/opt/browser/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean);

async function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    try {
      await fs.access(p);
      return p;
    } catch {
      /* 换下一个 */
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 触摸派发失败（CDP 超时）记在这里，最后一起进结论，不静默吞掉。 */
const tapErrors = [];

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
        return;
      }
      if (msg.method) for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
    });
    return new CDP(ws);
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 30_000).unref?.();
    });
  }

  on(method, fn) {
    const list = this.listeners.get(method) || [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

const chromePath = await findChrome();
if (!chromePath) {
  console.error('✗ 没找到 Chrome/Chromium：390px 触摸验收未取证（不作通过处理）');
  process.exit(2);
}

const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-touch-'));
const port = 9600 + Math.floor(Math.random() * 300);
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
let chromeErr = '';
chrome.stderr.on('data', (d) => {
  chromeErr += d.toString();
});

let wsUrl = '';
for (let i = 0; i < 60; i++) {
  const r = await fetch(`http://127.0.0.1:${port}/json/version`).catch(() => null);
  if (r?.ok) {
    wsUrl = (await r.json()).webSocketDebuggerUrl;
    break;
  }
  await sleep(200);
}
if (!wsUrl) {
  console.error('✗ Chrome 没起来（CDP 未就绪）');
  console.error(chromeErr.slice(0, 600));
  chrome.kill('SIGKILL');
  process.exit(2);
}

const cdp = await CDP.connect(wsUrl);
const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
const sess = (m, p) => cdp.send(m, p, sessionId);

await sess('Page.enable');
await sess('Runtime.enable');
await sess('Network.enable');
// 真移动端：DPR 3 + 触摸仿真 + 移动 UA
await sess('Emulation.setDeviceMetricsOverride', {
  width: VIEWPORT.width,
  height: VIEWPORT.height,
  deviceScaleFactor: VIEWPORT.dsf,
  mobile: true,
  screenWidth: VIEWPORT.width,
  screenHeight: VIEWPORT.height
});
await sess('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
await sess('Emulation.setUserAgentOverride', {
  userAgent:
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
});

const evalJs = async (expression) => {
  const r = await sess('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return { __error: r.exceptionDetails.text || 'evaluate 异常' };
  return r.result?.value;
};

/** 在页面上真发一次触摸点按（touchStart → touchEnd，中间给 30ms）。 */
async function tap(x, y, { hold = 30, tag = '' } = {}) {
  const point = [{ x: Math.round(x), y: Math.round(y), id: 1, radiusX: 6, radiusY: 6, force: 1 }];
  try {
    await sess('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point });
    await sleep(hold);
    await sess('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } catch (err) {
    // 渲染进程忙/页面在跳转时 CDP 可能超时：记下来继续跑，别让整份验收直接崩掉。
    tapErrors.push({ tag, err: err.message });
  }
  await sleep(240);
}

/** 触摸拖动：按下 → 分 5 步移动 → 抬起。 */
async function swipe(x, y, dx, dy, steps = 6, tag = '') {
  try {
    await swipeInner(x, y, dx, dy, steps);
  } catch (err) {
    tapErrors.push({ tag: tag || 'swipe', err: err.message });
    // 拖拽中途超时：必须补一次 touchEnd，否则下一次触摸会被浏览器当成「手指还在按」
    await sess('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {});
  }
}

async function swipeInner(x, y, dx, dy, steps = 6) {
  await sess('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: Math.round(x), y: Math.round(y), id: 1, radiusX: 6, radiusY: 6, force: 1 }]
  });
  for (let i = 1; i <= steps; i++) {
    await sess('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(x + (dx * i) / steps), y: Math.round(y + (dy * i) / steps), id: 1, radiusX: 6, radiusY: 6, force: 1 }]
    });
    await sleep(40);
  }
  await sess('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(300);
}

const result = {
  base: BASE,
  viewport: VIEWPORT,
  thresholds: { button: MIN_BUTTON, field: MIN_FIELD, link: MIN_LINK, check: MIN_CHECK },
  steps: {}
};

const nav = await sess('Page.navigate', { url: TOKEN ? `${BASE}/?token=${encodeURIComponent(TOKEN)}` : `${BASE}/` });
result.steps.navigate = { errorText: nav.errorText || null };
await sleep(2600);

// —— 1) 像素与横向溢出 ——
result.steps.layout = await evalJs(`(() => {
  const de = document.documentElement;
  return {
    innerWidth: innerWidth,
    innerHeight: innerHeight,
    dpr: devicePixelRatio,
    scrollWidth: de.scrollWidth,
    clientWidth: de.clientWidth,
    overflowX: de.scrollWidth - de.clientWidth,
    touch: ('ontouchstart' in window) || (navigator.maxTouchPoints || 0) > 0,
    maxTouchPoints: navigator.maxTouchPoints || 0
  };
})()`);

// —— 2) 热区测量（当前可见 DOM；含隐藏面板里的先跳过） ——
const MEASURE = `(() => {
  const rows = [];
  const sel = 'button, .btn, a[href], select, input, textarea, [role="button"]';
  const seen = new Set();
  document.querySelectorAll(sel).forEach((n) => {
    const cs = getComputedStyle(n);
    if (cs.display === 'none' || cs.visibility === 'hidden' || n.type === 'hidden') return;
    const r = n.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    // 祖先 display:none 也量不到，getBoundingClientRect 已是 0，这里再兜一层
    const tag = n.tagName.toLowerCase();
    const isCheck = tag === 'input' && (n.type === 'checkbox' || n.type === 'radio');
    // 勾选框真正的手指目标往往是它外面那层 label：点了 label 一样会切换，得按 label 的盒子量。
    if (isCheck) {
      const lab = n.closest('label');
      const lr = lab ? lab.getBoundingClientRect() : null;
      // 控件本体与外层 label 谁能点到就按谁量，取两者较大的那一维，避免「本体 24px、label 19px」被误判。
      const box = {
        width: Math.max(r.width, lr ? lr.width : 0),
        height: Math.max(r.height, lr ? lr.height : 0)
      };
      rows.push({
        kind: 'check',
        sel: 'input[type=' + n.type + ']' + (n.id ? '#' + n.id : ''),
        label: (lab ? lab.textContent : '').trim().slice(0, 20),
        w: Math.round(box.width),
        h: Math.round(box.height),
        disabled: n.disabled === true
      });
      return;
    }
    // 行内文本里的 <a>（如「新手使用说明」夹在句子里）按 WCAG 2.5.8 豁免，高度随行高，
    // 单独算 inline-link，不参与按钮门槛判定，否则等于要求行内链接撑破整段文字。
    const inlineLink = tag === 'a' && cs.display === 'inline' && n.parentElement &&
      (n.parentElement.textContent || '').trim().length > (n.textContent || '').trim().length + 2;
    const kind = inlineLink ? 'inline-link'
      : (tag === 'a') ? 'link'
      : (tag === 'select' || tag === 'textarea' || tag === 'input') ? 'field' : 'button';
    const key = [tag, n.id, n.className, Math.round(r.top), Math.round(r.left)].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({
      kind,
      sel: tag + (n.id ? '#' + n.id : '') + (n.className ? '.' + String(n.className).trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.') : ''),
      label: (n.textContent || n.value || n.getAttribute('aria-label') || '').trim().slice(0, 20),
      w: Math.round(r.width),
      h: Math.round(r.height),
      pcls: String((n.parentElement && n.parentElement.className) || '').slice(0, 24),
      inline: n.getAttribute('style') || '',
      disabled: n.disabled === true
    });
  });
  return rows;
})()`;

async function measurePanel(name) {
  const rows = await evalJs(MEASURE);
  if (!rows || rows.__error) return { panel: name, error: rows?.__error || '无数据', rows: [] };
  const limit = { button: MIN_BUTTON, field: MIN_FIELD, link: MIN_LINK, check: MIN_CHECK };
  const bad = rows.filter((r) => !r.disabled && r.kind !== 'inline-link' && r.h < limit[r.kind]);
  return {
    panel: name,
    total: rows.length,
    bad: bad.length,
    offenders: bad.slice(0, 12),
    // 行内链接只统计条数，按 WCAG 2.5.8 豁免，不算不合格
    inlineLinks: rows.filter((r) => r.kind === 'inline-link').length,
    rows
  };
}

result.steps.targets = [await measurePanel('首页')];

// —— 3) 触摸切页：点底部导航 / 侧栏，看 pane 是否真的切过去 ——
const navTap = await evalJs(`(() => {
  // 找可点的导航项：优先底部标签栏与侧栏链接
  // 主导航是 nav[aria-label] 里的 button[data-tab]（page.html:19-27），挑一个当前没被选中的
  const cand = Array.from(document.querySelectorAll('nav[aria-label] button[data-tab]'));
  const visible = cand.filter((n) => {
    const r = n.getBoundingClientRect();
    const cs = getComputedStyle(n);
    return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
  });
  const item = visible.find((n) => !n.classList.contains('on')) || visible[0];
  if (!item) return null;
  const r = item.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: (item.textContent || '').trim().slice(0, 16), tab: item.getAttribute('data-tab'), hash: location.hash };
})()`);

if (navTap && !navTap.__error) {
  const before = await evalJs('document.querySelector("nav[aria-label] button[data-tab].on")?.getAttribute("data-tab") || ""');
  // 点之前先看这个坐标到底是谁：坐标算错时能立刻看出来，而不是记成「点了没反应」。
  const hit = await evalJs(`(() => { const n = document.elementFromPoint(${Math.round(navTap.x)}, ${Math.round(navTap.y)}); return n ? (n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + '|' + (n.textContent || '').trim().slice(0, 12)) : null; })()`);
  navTap.hit = hit;
  await tap(navTap.x, navTap.y);
  const after = await evalJs('document.querySelector("nav[aria-label] button[data-tab].on")?.getAttribute("data-tab") || ""');
  result.steps.navTap = { label: navTap.label, tab: navTap.tab, hit, before, after, changed: before !== after };
  result.steps.targets.push(await measurePanel('切页后：' + navTap.label));
} else {
  result.steps.navTap = { skipped: '没找到可见导航项' };
}

// —— 3b) 触摸切到「直播」子页（二级导航 hubbar），下面两项只能在直播面板验 ——
// 子页导航只在源管理顶层页出现（00-core.js:368 的 hubbar 显隐），所以先用触摸点回「源池」。
const poolBtn = await evalJs(`(() => {
  const n = document.querySelector('nav[aria-label] button[data-tab="pool"]');
  if (!n) return null;
  const r = n.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
})()`);
if (poolBtn) {
  await tap(poolBtn.x, poolBtn.y);
  await sleep(500);
}
const hubTap = await evalJs(`(() => {
  const cand = Array.from(document.querySelectorAll('#sourceHub button[data-hub]'))
    .filter((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  const item = cand.find((n) => n.getAttribute('data-hub') === 'tv') || cand.find((n) => /直播|电视/.test(n.textContent || ''));
  if (!item) return null;
  item.scrollIntoView({ block: 'center' });
  const r = item.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: (item.textContent || '').trim().slice(0, 12) };
})()`);
if (hubTap && !hubTap.__error) {
  await tap(hubTap.x, hubTap.y);
  await sleep(1200);
  result.steps.hubTap = {
    label: hubTap.label,
    view: await evalJs('document.body.getAttribute("data-view")'),
    liveOn: await evalJs('!!document.querySelector("#view-tv.on")')
  };
  result.steps.targets.push(await measurePanel('直播面板'));

  // 直播面板里有「上游源 / 频道 / 播放地址」三个子页，频道行（含拖拽手柄）只在「频道」里。
  const chanTab = await evalJs(`(() => {
    const cand = Array.from(document.querySelectorAll('#view-tv button'))
      .filter((n) => (n.textContent || '').trim() === '频道');
    const item = cand.find((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    if (!item) return null;
    item.scrollIntoView({ block: 'center' });
    const r = item.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: Math.round(r.height) };
  })()`);
  if (chanTab) {
    await tap(chanTab.x, chanTab.y);
    await sleep(900);
    result.steps.chanTab = {
      h: chanTab.h,
      rows: await evalJs(`document.querySelectorAll('#view-tv [data-key]').length`),
      grips: await evalJs(`document.querySelectorAll('#view-tv .grip').length`)
    };
    result.steps.targets.push(await measurePanel('直播 · 频道'));
  }
} else {
  result.steps.hubTap = { skipped: '没找到直播子页入口' };
}

// —— 4) 节目单弹层（EPG）：触摸打开、能在 390 宽度内完整显示、能关上 ——
// 节目单是 page.html 里的 <details id="epgPanel" class="epg-panel">，开关就是它的 <summary>。
// 注意：没有节目单源时页面会默认展开（80-iptv.js:192），所以「本来就开着」不能算触摸打开的证据。
const epgBtn = await evalJs(`(() => {
  const d = document.querySelector('#epgPanel');
  const item = d && d.querySelector('summary');
  if (!item) return null;
  item.scrollIntoView({ block: 'center' });
  const r = item.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: (item.textContent || '').trim().slice(0, 16), open: d.open, h: Math.round(r.height) };
})()`);

if (epgBtn && !epgBtn.__error) {
  const isOpen = async () => evalJs(`(() => { const d = document.querySelector('#epgPanel'); return !!(d && d.open); })()`);
  // 先保证从「关」开始，这样后面那一下才是真的用手指打开。
  if (epgBtn.open) {
    await tap(epgBtn.x, epgBtn.y, { tag: 'epg-close-initial' });
    result.steps.epgInitialOpen = true;
    result.steps.epgClosedInitially = (await isOpen()) === false;
  }
  const closedNow = (await isOpen()) === false;
  if (closedNow) {
    await tap(epgBtn.x, epgBtn.y, { tag: 'epg-open' });
    await sleep(300);
  }
  result.steps.epgOpenedByTouch = closedNow ? (await isOpen()) === true : null;
  const layer = await evalJs(`(() => {
    const cand = Array.from(document.querySelectorAll('.modal, .overlay, .sheet, .dialog, .pop, [class*="epg"]'))
      .filter((n) => { const r = n.getBoundingClientRect(); const cs = getComputedStyle(n); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden'; });
    if (!cand.length) return null;
    const n = cand[0];
    const r = n.getBoundingClientRect();
    const closeBtn = Array.from(n.querySelectorAll('button, .btn, [role="button"]')).find((b) => /关闭|关|×|✕/.test(b.textContent || ''));
    const cr = closeBtn ? closeBtn.getBoundingClientRect() : null;
    return {
      cls: String(n.className || '').slice(0, 40),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      insideViewport: r.left >= -1 && r.right <= innerWidth + 1,
      close: cr ? { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2, h: Math.round(cr.height) } : null
    };
  })()`);
  if (layer) {
    result.steps.epg = { opened: true, ...layer };
    if (layer.close) {
      await tap(layer.close.x, layer.close.y);
      result.steps.epg.closedByTap = await evalJs(`(() => {
        const cand = Array.from(document.querySelectorAll('.modal, .overlay, .sheet, .dialog, .pop, [class*="epg"]'))
          .filter((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        return cand.length === 0;
      })()`);
    }
    if (!layer.close) {
      // details 型面板没有关闭按钮，收起就是再点一次 summary。
      await tap(epgBtn.x, epgBtn.y, { tag: 'epg-close' });
      await sleep(250);
      result.steps.epg.closedByTap = (await isOpen()) === false;
      result.steps.epg.closeMethod = '再点一次折叠入口';
    }
  } else {
    result.steps.epg = { opened: false, note: '点了但没检测到弹层，可能是该面板未加载或无节目单按钮' };
  }
} else {
  result.steps.epg = { skipped: '当前面板没有节目单按钮' };
}

// —— 5) 拖拽排序（触摸）：找手柄，按住往下拖 120px，看顺序是否变化 ——
const handle = await evalJs(`(() => {
  const cand = Array.from(document.querySelectorAll('#view-tv .ch-grip, .ch-grip, [draggable="true"], .drag, .handle, [data-drag]'))
    .filter((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  if (!cand.length) return null;
  const n = cand[0];
  n.scrollIntoView({ block: 'center' });
  const r = n.getBoundingClientRect();
  const row = n.closest('tr, li, .tv-row');
  const rr = row ? row.getBoundingClientRect() : r;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, cls: String(n.className || '').slice(0, 30), w: Math.round(r.width), h: Math.round(r.height), rowH: Math.round(rr.height) };
})()`);
if (handle && !handle.__error) {
  const ORDER = `Array.from(document.querySelectorAll('#view-tv [data-key]')).slice(0, 8).map((n) => n.getAttribute('data-key')).join(',')`;
  const before = await evalJs(ORDER);
  // 往下拖的距离必须跨过至少一整行，否则落点还是自己（原先固定 130px 在 4 行数据下会被判成「原地」）。
  const dy = Math.max(160, Math.round((handle.rowH || 80) * 2.4));
  await swipe(handle.x, handle.y, 0, dy, 8, 'drag-sort');
  await sleep(900);
  const after = await evalJs(ORDER);
  const marked = await evalJs(`document.querySelectorAll('#view-tv [data-key]').length`);
  result.steps.dragSort = { handle, dy, rows: marked, before, after, changed: before !== after };
} else {
  result.steps.dragSort = { skipped: '当前面板没有可拖拽手柄（需在直播编排面板验证）' };
}

// —— 6) 截图留证 ——
const shot = await sess('Page.captureScreenshot', { format: 'png' }).catch(() => null);
if (shot?.data) {
  const outDir = path.resolve('audit-stage3/touch-390');
  await fs.mkdir(outDir, { recursive: true });
  const file = path.join(outDir, 'home-390x844.png');
  await fs.writeFile(file, Buffer.from(shot.data, 'base64'));
  result.steps.screenshot = file;
}

// —— 判定 ——
const problems = [];
const layout = result.steps.layout || {};
if (typeof layout.overflowX === 'number' && layout.overflowX > 1) {
  problems.push(`横向溢出 ${layout.overflowX}px（scrollWidth ${layout.scrollWidth} > clientWidth ${layout.clientWidth}）`);
}
if (layout.touch !== true) problems.push('触摸事件不可用（Emulation 未生效）');
for (const p of result.steps.targets) {
  if (p.bad) problems.push(`热区不足：${p.panel} 有 ${p.bad} 个控件 < 门槛高度`);
}
if (result.steps.navTap && result.steps.navTap.changed === false) problems.push('触摸点导航后页面没切过去');
if (result.steps.epg && result.steps.epgOpenedByTouch === false) problems.push('节目单面板用手指点不开');
if (result.steps.epg && result.steps.epg.opened === true && result.steps.epg.insideViewport === false) {
  problems.push('节目单弹层超出 390px 视口');
}
if (result.steps.epg && result.steps.epg.closedByTap === false) problems.push('节目单弹层点关闭没关上');

if (tapErrors.length) problems.push(`有 ${tapErrors.length} 次触摸派发超时（CDP），这些步骤未取证`);
result.verdict = problems.length ? 'FAIL' : 'PASS';
result.problems = problems;
result.tapErrors = tapErrors;

console.log(JSON.stringify(result, null, 2));
cdp.close();
chrome.kill('SIGKILL');
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
process.exit(problems.length ? 1 : 0);
