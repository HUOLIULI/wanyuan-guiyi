/**
 * 抖音扫码登录：给短剧网关补上“扫码后自动落 Cookie”，不再让用户手抄 Cookie。
 *
 * 为什么不直接调上游 /v1/auth/douyin/qr/start：
 * 抖音的扫码页已经改成“页面直接渲染二维码”，上游仍按旧版 JSON 接口解析，
 * 实测返回空 JSON，扫码入口不可用。这里用本机 Chromium 打开同一个官方扫码页，
 * 取出页面里的二维码给前端展示；用户扫码后，从浏览器上下文读 Cookie，
 * 再走网关的 /v1/auth/douyin/import 落库。全过程不经过第三方，也不打印 Cookie。
 *
 * 只在管理台里用；没有 Chromium 的设备自动退回“粘贴 Cookie / cURL”。
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCode } from '../../core/errors.js';
import { readJsonBody } from '../http.js';
import { hgJson, clearHgCache } from './hongguo.js';

const QR_PAGE = 'https://www.douyin.com/login_page?service=https%3A%2F%2Fwww.douyin.com';
const SESSION_MS = 600_000;
// 无头 Chrome 默认 UA 带 HeadlessChrome，抖音会直接判定为高风险设备；
// 换正常桌面 Chrome UA，并把 navigator.webdriver 藏掉，减少不必要的身份验证。
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';
const COOKIE_DOMAIN = /(^|\.)(douyin|iesdouyin)\.com$/i;

let live = null;
let starting = false;
let cleanupHooked = false;

function chromiumBin() {
  const explicit = String(process.env.WANYUAN_CHROMIUM || process.env.CHROME_PATH || '').trim();
  if (explicit && exists(explicit)) return explicit;
  const names = process.platform === 'win32'
    ? ['chrome.exe', 'chromium.exe', 'msedge.exe']
    : ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome-headless-shell'];
  for (const name of names) {
    try {
      const found = execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore']
      }).split(/\r?\n/).map((x) => x.trim()).find(Boolean);
      if (found) return found;
    } catch {
      /* 继续找下一个 */
    }
  }
  if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      for (const rel of ['Google\\Chrome\\Application\\chrome.exe', 'Chromium\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe']) {
        const p = path.join(root, rel);
        if (exists(p)) return p;
      }
    }
  }
  return '';
}

function exists(p) {
  return existsSync(p);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readDevtoolsPort(profileDir, ms) {
  const file = path.join(profileDir, 'DevToolsActivePort');
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const [port, wsPath] = (await fs.readFile(file, 'utf8')).split(/\r?\n/);
      if (Number(port) > 0) return { port: Number(port), wsPath: wsPath || '' };
    } catch {
      /* 浏览器还没写出来 */
    }
    await delay(150);
  }
  return null;
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
  }

  async open() {
    if (typeof WebSocket !== 'function') {
      throw new AppError(ErrorCode.UNSUPPORTED, '当前 Node 不支持 WebSocket；请升级到 Node 22，或改用手动导入 Cookie', 503);
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接浏览器调试端口失败')); }, { once: true });
      ws.addEventListener('message', (event) => this._onMessage(event));
    });
  }

  _onMessage(event) {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!msg.id) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || '浏览器命令失败'));
    else p.resolve(msg.result);
  }

  send(method, params = {}, timeout = 12_000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`浏览器命令超时：${method}`));
      }, timeout);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 8000);
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面脚本失败');
    return r?.result?.value;
  }

  close() {
    try { this.ws?.close(); } catch { /* 已关闭 */ }
    this.ws = null;
    for (const p of this.pending.values()) p.reject(new Error('浏览器已关闭'));
    this.pending.clear();
  }
}

async function launch(profileDir) {
  const bin = chromiumBin();
  if (!bin) throw new AppError(ErrorCode.UNSUPPORTED, '这台设备没装 Chromium，无法自动扫码；请用「手动导入 Cookie」', 503);
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
  // 上一次异常退出或容器换机会留下旧端口与 Singleton 锁；不清掉，Chromium 会拒绝启动。
  for (const name of ['DevToolsActivePort', 'SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    await fs.rm(path.join(profileDir, name), { force: true }).catch(() => {});
  }
  const args = [
    '--headless',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-translate',
    '--mute-audio',
    '--disable-blink-features=AutomationControlled',
    `--user-agent=${DESKTOP_UA}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1280,900',
    '--lang=zh-CN',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    'about:blank'
  ];
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  proc.on('error', () => {});
  const port = await readDevtoolsPort(profileDir, 12_000);
  if (!port) {
    try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
    throw new AppError(ErrorCode.ENGINE_ERROR, '无头浏览器没有起来，请检查 Chromium 是否可运行', 503);
  }
  const list = await fetch(`http://127.0.0.1:${port.port}/json/list`).then((r) => r.json()).catch(() => []);
  const page = Array.isArray(list) ? list.find((x) => x.type === 'page' && x.webSocketDebuggerUrl) : null;
  if (!page) {
    try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
    throw new AppError(ErrorCode.ENGINE_ERROR, '浏览器没有可用页面', 503);
  }
  const cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: "Object.defineProperty(navigator,'webdriver',{get:()=>undefined});"
  }).catch(() => {});
  return { proc, cdp };
}

async function extractQr(cdp) {
  return cdp.eval(`(() => {
    const ok = (src) => typeof src === 'string' && /^data:image\\//.test(src) && src.length > 400;
    const direct = document.querySelector('img[aria-label="二维码"]');
    if (direct && ok(direct.src)) return direct.src;
    // 页面改版时 aria-label 可能没有，退而找尺寸够大的内联二维码图。
    for (const img of document.images || []) {
      if (ok(img.src) && img.naturalWidth >= 120 && img.naturalHeight >= 120) return img.src;
    }
    for (const c of document.querySelectorAll('canvas')) {
      if (c.width >= 120 && c.height >= 120) {
        try { return c.toDataURL('image/png'); } catch (e) { /* 跨域画布 */ }
      }
    }
    // 少数版本把二维码做成背景图。
    for (const n of document.querySelectorAll('div,span')) {
      const bg = getComputedStyle(n).backgroundImage || '';
      const m = bg.match(/url\\(["']?(data:image\\/[^"')]+)["']?\\)/);
      if (m && ok(m[1])) return m[1];
    }
    return '';
  })()`);
}

async function openQrPage(cdp) {
  const end = Date.now() + 26_000;
  let last = '';
  let refreshed = false;
  await cdp.send('Page.navigate', { url: QR_PAGE }, 15_000);
  await delay(1800);
  while (Date.now() < end) {
    try {
      last = await cdp.eval('document.body ? document.body.innerText.slice(0, 240) : ""').catch(() => '');
      if (/二维码失效|二维码过期/.test(last || '')) {
        // 登录页首屏经常先渲染一个“失效”占位图，点刷新才会拿到真正可扫的码。
        await cdp.eval(`(() => {
          const p = [...document.querySelectorAll('p')].find((n) => n.textContent.trim() === '点击刷新');
          if (p && p.parentElement) { p.parentElement.click(); return true; }
          return false;
        })()`).catch(() => {});
        await delay(1200);
      }
      const qr = await extractQr(cdp);
      if (qr) return qr;
      // 首屏有时停在“验证码登录”，但二维码接口还没回；再给一次整页重载。
      if (!refreshed && Date.now() - (end - 26_000) > 9_000) {
        refreshed = true;
        await cdp.send('Page.reload', { ignoreCache: true }).catch(() => {});
        await delay(1600);
      }
    } catch {
      /* 页面还在加载 */
    }
    await delay(500);
  }
  throw new AppError(ErrorCode.ENGINE_ERROR, `抖音扫码页没有返回二维码${last ? `（${String(last).replace(/\s+/g, ' ').slice(0, 60)}）` : ''}`, 502);
}

async function cookiesOf(cdp) {
  const r = await cdp.send('Network.getAllCookies', {}, 8000);
  return Array.isArray(r?.cookies) ? r.cookies : [];
}

function sessionCookie(cookies) {
  return cookies.some((c) => String(c.name || '').toLowerCase() === 'sessionid' && COOKIE_DOMAIN.test(String(c.domain || '')));
}

async function importCookies(ctx, cookies) {
  const clean = cookies
    .filter((c) => c && c.name && COOKIE_DOMAIN.test(String(c.domain || '')))
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      // CDP 的 expires 是 JS number，上游 Cookie.Expires 是 int64；
      // 直接透传小数/科学计数会被 Go 拒绝，这里统一取整。
      expires: Number.isFinite(Number(c.expires)) && Number(c.expires) > 0 ? Math.floor(Number(c.expires)) : -1,
      secure: c.secure !== false,
      httpOnly: c.httpOnly === true
    }));
  if (!clean.length) throw new AppError(ErrorCode.BAD_REQUEST, '没有读到抖音 Cookie，请重新扫码', 400);
  const state = await hgJson(ctx, '/v1/auth/douyin/import', { method: 'POST', body: clean, timeout: 20_000 });
  await clearHgCache(ctx);
  return state;
}

function killLive() {
  if (!live) return;
  const cur = live;
  live = null;
  try { cur.cdp?.close(); } catch { /* 已关闭 */ }
  try { cur.proc.kill('SIGKILL'); } catch { /* 已退出 */ }
}

function hookCleanup() {
  if (cleanupHooked) return;
  cleanupHooked = true;
  process.once('exit', killLive);
}

function publicState(extra = {}) {
  return {
    ok: true,
    status: 'waiting',
    account: '',
    qr: '',
    expiresIn: Math.max(0, Math.round((live ? live.expiresAt - Date.now() : 0) / 1000)),
    chromium: Boolean(chromiumBin()),
    ...extra
  };
}

async function start(ctx) {
  if (starting) throw new AppError(ErrorCode.BAD_REQUEST, '二维码正在生成，稍等一下', 409);
  starting = true;
  killLive();
  hookCleanup();
  const profileDir = path.join(ctx.configDir || 'config', '..', 'data', 'douyin-login', 'profile');
  const startedAt = Date.now();
  const { proc, cdp } = await launch(profileDir);
  live = { proc, cdp, startedAt, expiresAt: startedAt + SESSION_MS, importing: false, account: '' };
  try {
    // 上一次登录还在：先试着复用，省得每次都扫码。
    const old = await cookiesOf(cdp).catch(() => []);
    if (sessionCookie(old)) {
      try {
        const st = await importCookies(ctx, old);
        const account = st?.account || '';
        live.account = account;
        live.status = 'success';
        killLive();
        return { ok: true, status: 'success', account, qr: '', chromium: true };
      } catch {
        await cdp.send('Network.clearBrowserCookies').catch(() => {});
      }
    }
    const qr = await openQrPage(cdp);
    live.qr = qr;
    return publicState({ qr });
  } catch (err) {
    killLive();
    throw err;
  } finally {
    starting = false;
  }
}

async function verificationQr(cdp) {
  const clicked = await cdp.eval(`(() => {
    const n = [...document.querySelectorAll('*')].find((x) => x.children.length === 0 && x.textContent.trim() === '手机刷脸验证');
    if (!n) return false;
    (n.closest('div[role],div') || n).click();
    return true;
  })()`).catch(() => false);
  if (!clicked) return '';
  await delay(1400);
  return extractQr(cdp).catch(() => '');
}

async function status(ctx) {
  if (!live) return { ok: true, status: 'idle', account: '', qr: '', chromium: Boolean(chromiumBin()) };
  if (Date.now() > live.expiresAt) {
    killLive();
    return { ok: true, status: 'expired', account: '', qr: '', chromium: Boolean(chromiumBin()) };
  }
  if (live.status === 'success') {
    return { ok: true, status: 'success', account: live.account || '', qr: '', chromium: true };
  }
  const cookies = await cookiesOf(live.cdp).catch(() => []);
  if (!sessionCookie(cookies)) {
    const pageText = await live.cdp.eval('document.body ? document.body.innerText.slice(0, 1200) : ""').catch(() => '');
    if (/身份验证|手机刷脸验证|接收短信验证码/.test(pageText || '')) {
      // 抖音对新设备会加一道身份验证；把刷脸码也给出来，用户扫一下就能继续。
      if (!live.verifyQr) live.verifyQr = await verificationQr(live.cdp);
      return publicState({
        status: 'verify',
        qr: '',
        verifyQr: live.verifyQr || '',
        message: '抖音要求身份验证：请用抖音扫 verifyQr，或在页面选择短信验证'
      });
    }
    if (!live.qr) live.qr = await extractQr(live.cdp).catch(() => '');
    return publicState({ qr: live.qr || '' });
  }
  if (live.importing) return publicState({ status: 'importing' });
  live.importing = true;
  try {
    const st = await importCookies(ctx, cookies);
    live.account = st?.account || '';
    live.status = 'success';
    const account = live.account;
    killLive();
    return { ok: true, status: 'success', account, qr: '', chromium: true };
  } catch (err) {
    live.importing = false;
    throw new AppError(ErrorCode.ENGINE_ERROR, `读到抖音 Cookie，但网关导入失败：${err.message}`, 502);
  }
}

export function registerDouyinLoginRoutes(router, ctx) {
  router.get('/api/v1/douyin/login/status', async () => {
    if (!live) return { ok: true, status: 'idle', account: '', qr: '', chromium: Boolean(chromiumBin()) };
    return status(ctx);
  });

  router.post('/api/v1/douyin/login/start', async () => start(ctx));

  router.post('/api/v1/douyin/login/stop', async () => {
    killLive();
    return { ok: true, status: 'idle' };
  });

  // 没有 Chromium 或扫码页被风控时的兜底：粘贴 Cookie-Editor JSON、Cookie 字符串或 Copy as cURL。
  router.post('/api/v1/douyin/login/import', async (req) => {
    const body = (await readJsonBody(req)) || {};
    const raw = String(body.data || '').trim();
    if (!raw) throw new AppError(ErrorCode.BAD_REQUEST, '先粘贴 Cookie 或 cURL', 400);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    const st = await hgJson(ctx, '/v1/auth/douyin/import', { method: 'POST', body: parsed, timeout: 20_000 });
    await clearHgCache(ctx);
    return { ok: true, status: 'success', account: st?.account || '', signedIn: st?.signedIn !== false };
  });
}
