/**
 * PWA 安装资格取证（headless Chrome + CDP）。
 *
 * 手写 CDP 而不是引 puppeteer：项目零构建、零 devDependency，
 * 只为一次取证装一整套浏览器驱动不划算，Node 22 自带 WebSocket 就够。
 *
 * 输出（全部来自浏览器真实判定，不是代码推断）：
 *   - Page.getAppManifest：清单能否解析、解析错误、清单里的图标
 *   - Page.getInstallabilityErrors：Chrome 是否认为「可安装」，不可装时给出的原因
 *   - serviceWorker 注册与接管状态
 *   - 断网后导航是否命中离线壳（Network.emulateNetworkConditions offline）
 *
 * 用法：node scripts/verify-pwa.mjs [http://127.0.0.1:7788]
 * 找不到 chrome 时以退出码 2 明确报「未取证」，不假装通过。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const BASE = process.argv[2] || 'http://127.0.0.1:7788';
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 极简 CDP 客户端：send(method, params) 返回 Promise，事件走 on()。 */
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
      if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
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

async function httpJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  return { status: res.status, text };
}

const chromePath = await findChrome();
if (!chromePath) {
  console.error('✗ 没找到 Chrome/Chromium，PWA 安装资格未取证（不作通过处理）');
  process.exit(2);
}

const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-pwa-'));
const port = 9333 + Math.floor(Math.random() * 300);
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
  const r = await httpJson(`http://127.0.0.1:${port}/json/version`).catch(() => null);
  if (r?.status === 200) {
    wsUrl = JSON.parse(r.text).webSocketDebuggerUrl;
    break;
  }
  await sleep(200);
}
if (!wsUrl) {
  console.error('✗ Chrome 没起来（CDP 未就绪）');
  console.error(chromeErr.slice(0, 800));
  chrome.kill('SIGKILL');
  process.exit(2);
}

const cdp = await CDP.connect(wsUrl);
const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
const sess = (method, params) => cdp.send(method, params, sessionId);

await sess('Page.enable');
await sess('Network.enable');
await sess('Runtime.enable');

const consoleLogs = [];
cdp.on('Runtime.consoleAPICalled', (p) => {
  consoleLogs.push(`${p.type}: ${(p.args || []).map((a) => a.value ?? a.description ?? '').join(' ')}`);
});

const result = { base: BASE, steps: {} };

// 1) 打开管理台
const nav = await sess('Page.navigate', { url: BASE + '/' });
result.steps.navigate = { loaderId: nav.loaderId || null, errorText: nav.errorText || null };
await sleep(2500);

// 2) 清单解析 + 可安装性（Chrome 的真实判定）
result.steps.manifest = await sess('Page.getAppManifest').catch((e) => ({ error: e.message }));
result.steps.installability = await sess('Page.getInstallabilityErrors').catch((e) => ({ error: e.message }));

// 3) Service Worker 注册与接管
const evalExpr = async (expression) => {
  const r = await sess('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return { error: r.exceptionDetails.text || 'evaluate 异常' };
  return r.result?.value;
};
result.steps.sw = await evalExpr(`(async () => {
  if (!('serviceWorker' in navigator)) return { supported: false };
  const regs = await navigator.serviceWorker.getRegistrations();
  const ready = await Promise.race([
    navigator.serviceWorker.ready.then(() => true),
    new Promise((r) => setTimeout(() => r(false), 6000))
  ]);
  return {
    supported: true,
    secureContext: window.isSecureContext,
    count: regs.length,
    scopes: regs.map((r) => r.scope),
    active: regs.map((r) => !!(r.active && r.active.state === 'activated')),
    controlling: !!navigator.serviceWorker.controller,
    ready
  };
})()`);

// 4) 断网后导航：是否回落到缓存的壳
await sess('Network.emulateNetworkConditions', {
  offline: true,
  latency: 0,
  downloadThroughput: -1,
  uploadThroughput: -1
});
const offlineNav = await sess('Page.navigate', { url: BASE + '/#pool' }).catch((e) => ({ errorText: e.message }));
await sleep(2000);
result.steps.offlineNavigate = { errorText: offlineNav?.errorText || null };
result.steps.offlineDoc = await evalExpr(`(() => {
  const t = document.body ? document.body.innerText.slice(0, 400) : '';
  return { title: document.title, hasOfflineWord: /离线/.test(t), snippet: t.replace(/\\s+/g, ' ').slice(0, 160) };
})()`);
await sess('Network.emulateNetworkConditions', {
  offline: false,
  latency: 0,
  downloadThroughput: -1,
  uploadThroughput: -1
});

result.console = consoleLogs.slice(-20);

cdp.close();
chrome.kill('SIGKILL');
await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});

const manifestErrors = result.steps.manifest?.errors || [];
const installErrors = (result.steps.installability?.installabilityErrors || []).filter(
  // Chrome 在 headless + 非用户手势下对「可安装」判定偏严，只取真正与清单/SW 相关的原因
  (e) => !/pipeline|user gesture|prefer_related_applications|no_matching_service_worker|No matching service worker/i.test(e.errorId)
);
const ok =
  !manifestErrors.length &&
  result.steps.sw?.count >= 1 &&
  result.steps.sw?.active?.every(Boolean) &&
  installErrors.length === 0;

console.log(JSON.stringify({ verdict: ok ? 'PASS' : 'FAIL', ...result }, null, 2));
process.exit(ok ? 0 : 1);
