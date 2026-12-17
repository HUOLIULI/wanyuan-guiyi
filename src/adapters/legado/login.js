import crypto from 'node:crypto';

/** 这些域名的登录和阅读不是同一套账号，不能拿来试书源登录。 */
const NOT_SOURCE_HOST = /fanqienovel|snssdk|byteimg|douban|qq\.com|weixin/i;
/** 账号不存在 / 密码错是确定结论，换线路也没用，立即返回，别让用户等 8 条线路超时。 */
const DEFINITIVE_AUTH_ERROR = /用户未注册|账号不存在|密码错误|账号或密码|密码不正确/;

/** 从 jsLib / loginUrl 里找书源自己的线路；大灰狼把 host 数组写在 jsLib 顶部。 */
export function loginHosts(raw = {}) {
  const text = `${raw.jsLib || ''}\n${raw.loginUrl || ''}`;
  const out = [];
  const seen = new Set();
  const add = (url) => {
    try {
      const u = new URL(String(url).trim());
      if (!/^https?:$/.test(u.protocol)) return;
      const base = u.origin;
      if (NOT_SOURCE_HOST.test(base) || seen.has(base)) return;
      seen.add(base);
      out.push(base);
    } catch {
      /* 忽略坏地址 */
    }
  };
  const block = /host\s*=\s*\[([\s\S]*?)\]/i.exec(text);
  if (block) {
    for (const m of block[1].matchAll(/['"](https?:\/\/[^'"]+)['"]/g)) add(m[1]);
  }
  // 有 host 数组就只认它；jsLib 里还混着封面、番茄、统计等大量无关域名，
  // 逐个去试登录会把一次保存拖到几分钟。
  if (!out.length) {
    for (const m of text.matchAll(/https?:\/\/[A-Za-z0-9._:-]+/g)) add(m[0]);
  }
  // 主线路 v5 的登录页常 502/503，v4、v2 更稳；其余保持原顺序。
  const rank = (h) => (h.includes('v4.langge.uk') ? 0 : h.includes('v2.langge.uk') ? 1 : h.includes('v5.langge.uk') ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b) || a.length - b.length);
}

/** 只给「邮箱/密码换 token」的源显示登录入口；扫码、纯 Cookie 源不误导。 */
export function supportsPasswordLogin(raw = {}) {
  return /login_api/i.test(`${raw.loginUrl || ''}\n${raw.jsLib || ''}`);
}

export function stableDeviceId(id) {
  return 'wy-' + crypto.createHash('sha1').update(String(id || 'wanyuan')).digest('hex').slice(0, 16);
}

export function cookieOf(key, deviceId) {
  return `qttoken=${key};deviceId=${deviceId}`;
}

export function hasLoginCookie(header) {
  let h = header;
  if (typeof h === 'string') {
    try {
      h = JSON.parse(h);
    } catch {
      return /qttoken=/i.test(h);
    }
  }
  return Boolean(h && typeof h === 'object' && /qttoken=/i.test(String(h.Cookie || h.cookie || '')));
}

/**
 * 把 qttoken 写回源头，后续 createClient 会带 Cookie；不覆盖源里已有的 UA/Referer。
 * 返回新的 header 字符串，调用方负责落库。
 */
/** 把用户粘贴的 Cookie / Authorization / 任意请求头解析成对象。 */
export function headersFromInput(text) {
  const out = {};
  const raw = String(text || '').trim();
  if (!raw) return out;
  const lines = raw.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  let cookieParts = [];
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i > 0) {
      const name = line.slice(0, i).trim();
      const value = line.slice(i + 1).trim();
      if (/^cookie$/i.test(name)) cookieParts.push(value);
      else if (/^authorization$/i.test(name)) out.Authorization = value;
      else if (/^[A-Za-z0-9-]+$/.test(name)) out[name] = value;
    } else {
      // 只贴 `qttoken=...; deviceId=...` 时按 Cookie 处理
      cookieParts.push(line);
    }
  }
  if (cookieParts.length) out.Cookie = cookieParts.join('; ');
  return out;
}

/** 自定义请求头覆盖：Cookie 整段替换，Authorization 等按名合并，不丢源里的 UA。 */
export function headerWithCustom(header, custom) {
  let h = header;
  if (typeof h === 'string') {
    try {
      h = JSON.parse(h);
    } catch {
      h = {};
    }
  }
  if (!h || typeof h !== 'object' || Array.isArray(h)) h = {};
  for (const [name, value] of Object.entries(custom || {})) {
    if (!value) continue;
    if (/^cookie$/i.test(name)) {
      h.Cookie = String(value);
      delete h.cookie;
    } else {
      h[name] = String(value);
    }
  }
  return JSON.stringify(h);
}

export function headerWithCookie(header, key, deviceId) {
  let h = header;
  if (typeof h === 'string') {
    try {
      h = JSON.parse(h);
    } catch {
      h = {};
    }
  }
  if (!h || typeof h !== 'object' || Array.isArray(h)) h = {};
  const old = String(h.Cookie || h.cookie || '');
  const extra = old
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !/^qttoken=/i.test(s) && !/^deviceid=/i.test(s));
  const cookie = [`qttoken=${key}`, `deviceId=${deviceId}`, ...extra].join('; ');
  h.Cookie = cookie;
  delete h.cookie;
  return JSON.stringify(h);
}

async function postJson(url, body, headers = {}, timeout = 5_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  timer.unref?.();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0', ...headers },
      body: JSON.stringify(body || {}),
      signal: ctrl.signal
    });
    const text = await res.text();
    let data = {};
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text.slice(0, 200) };
    }
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/** 线路并行试：同一账号在 v4/v2/v5 是通的，串行只会让用户多等。 */
export async function passwordLogin(raw, { email, password, deviceId, timeout } = {}) {
  const hosts = loginHosts(raw).slice(0, 3);
  if (!hosts.length) throw new Error('源里没找到可登录的线路');
  const results = await Promise.all(hosts.map(async (host) => {
    try {
      const { status, data } = await postJson(
        `${host}/login_api`,
        { register_email: String(email || '').trim(), password: String(password || '') },
        {},
        timeout
      );
      if (status !== 200 || data.code !== 0 || !data.key) {
        const msg = data.msg || 'HTTP ' + status;
        return { host, error: `${host}：${msg}`, definitive: DEFINITIVE_AUTH_ERROR.test(msg) };
      }
      const key = String(data.key);
      const verify = await postJson(`${host}/user_api`, {}, { cookie: cookieOf(key, deviceId) }, timeout);
      const user = verify.data && verify.data.id ? verify.data : null;
      return { host, result: { host, key, user, deviceId } };
    } catch (err) {
      return { host, error: `${host}：${err.message}` };
    }
  }));
  const hit = results.find((r) => r.result);
  if (hit) return hit.result;
  const definitive = results.find((r) => r.definitive);
  const errors = results.map((r) => r.error).filter(Boolean);
  throw new Error(`登录失败：${(definitive ? [definitive.error] : errors).slice(0, 3).join('；') || '所有线路都不可用'}`);
}

/** 已有 qttoken 时直接验一次；用于「密钥登录」和启动时判断是否过期。 */
export async function tokenLogin(raw, { key, deviceId, timeout } = {}) {
  const hosts = loginHosts(raw).slice(0, 3);
  if (!hosts.length) throw new Error('源里没找到可登录的线路');
  const results = await Promise.all(hosts.map(async (host) => {
    try {
      const { status, data } = await postJson(`${host}/user_api`, {}, { cookie: cookieOf(key, deviceId) }, timeout);
      if (status === 200 && data && data.id) return { result: { host, key, user: data, deviceId } };
      return { error: `${host}：${(data && data.msg) || 'HTTP ' + status}` };
    } catch (err) {
      return { error: `${host}：${err.message}` };
    }
  }));
  const hit = results.find((r) => r.result);
  if (hit) return hit.result;
  throw new Error(`密钥无效：${results.map((r) => r.error).slice(0, 2).join('；')}`);
}
