/**
 * 受控远程拉取：导入预览、订阅/URL 入库、源文件预拉取共用一条出口。
 *
 * 三件事必须一起做，少一件就会留下 SSRF 缝：
 *   1. 每一跳（含 30x Location）都过 assertPublicUrl，而不是只查首个域名；
 *   2. 不交给 fetch 自动 follow，否则 302 到 127.0.0.1 会绕过校验；
 *   3. 响应体设上限，避免一个超大文件把手机内存吃光。
 *
 * 跨域重定向还要剥掉 Cookie/Authorization 等凭证，避免源站凭证被跳到外站带走。
 */
import { AppError, ErrorCode } from './errors.js';
import { assertPublicUrl } from './http.js';

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function sameOrigin(a, b) {
  try {
    const ua = new URL(String(a));
    const ub = new URL(String(b));
    return ua.protocol === ub.protocol && ua.host === ub.host;
  } catch {
    return false;
  }
}

/** 重定向到别的 origin 时，只保留公开的展示头。 */
export function safeRedirectHeaders(headers = {}, from = '', to = '') {
  if (sameOrigin(from, to)) return { ...headers };
  const safe = new Set(['user-agent', 'accept', 'accept-language']);
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (safe.has(String(key).toLowerCase())) out[key] = value;
  }
  return out;
}

async function readLimited(res, maxBytes) {
  if (!res.body) return Buffer.alloc(0);
  const limit = Math.max(1, Number(maxBytes) || DEFAULT_MAX_BYTES);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `远程内容超过 ${Math.round(limit / 1024 / 1024)}MB 上限`, 502);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
  return Buffer.concat(chunks);
}

/**
 * 拉取文本内容。
 * @returns {Promise<{status:number,text:string,buffer:Buffer,url:string,contentType:string,headers:Headers}>}
 */
export async function fetchText(input, {
  headers = {},
  timeout = 20_000,
  maxBytes = DEFAULT_MAX_BYTES,
  maxRedirects = 5,
  acceptHttpErrors = false
} = {}) {
  let current = String(input || '').trim();
  let requestHeaders = { 'User-Agent': 'Mozilla/5.0 wanyuan/1.0', ...(headers || {}) };
  let redirects = 0;

  while (true) {
    const target = await assertPublicUrl(current);
    let res;
    try {
      res = await fetch(target, {
        method: 'GET',
        headers: requestHeaders,
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Number(timeout) || 20_000))
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(ErrorCode.UPSTREAM_HTTP, `拉取失败：${err?.message || String(err)}`, 502);
    }

    if (REDIRECT_STATUS.has(res.status)) {
      const location = res.headers.get('location');
      if (!location) {
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `上游返回 ${res.status} 但没有 Location`, 502);
      }
      try {
        await res.body?.cancel?.();
      } catch {
        /* ignore */
      }
      if (redirects >= maxRedirects) {
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `重定向超过 ${maxRedirects} 次`, 502);
      }
      const next = new URL(location, target).href;
      requestHeaders = safeRedirectHeaders(requestHeaders, target.href, next);
      current = next;
      redirects++;
      continue;
    }

    if (!res.ok && !acceptHttpErrors) {
      // 错误页最多读 2KB，够写报告又不吃内存。
      let hint = '';
      try {
        hint = (await res.text()).slice(0, 2048).replace(/\s+/g, ' ').trim();
      } catch {
        /* ignore */
      }
      throw new AppError(
        ErrorCode.UPSTREAM_HTTP,
        `拉取失败：HTTP ${res.status}${hint ? `（${hint}）` : ''}`,
        502
      );
    }

    const buffer = await readLimited(res, maxBytes);
    return {
      status: res.status,
      text: buffer.toString('utf8'),
      buffer,
      url: target.href,
      contentType: res.headers.get('content-type') || '',
      headers: res.headers
    };
  }
}
