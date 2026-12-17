/**
 * 猫源（CatVod / T3）HTTP 客户端。
 *
 * 协议很小，只有五个动作，全部是 POST + JSON：
 *   home      {}                                    → { class:[], filters:{}, list:[] }
 *   category  { id, page, filter, extend, tid }      → { page, pagecount, total, list:[] }
 *   detail    { id }                                 → { list:[ vod_* ] }
 *   play      { flag, id }                           → { parse, url, header }
 *   search    { wd, quick, page }                     → { page, pagecount, list:[] }
 *
 * 基址形如 http://127.0.0.1:9301/spider/<key>/3。
 */
import { AppError, ErrorCode } from '../core/errors.js';

const ACTIONS = new Set(['home', 'category', 'detail', 'play', 'search', 'support']);

export class CatClient {
  constructor({ base, timeout = 30_000, logger = null, label = '' } = {}) {
    this.base = String(base || '').replace(/\/+$/, '');
    this.timeout = timeout;
    this.logger = logger;
    this.label = label;
  }

  async call(action, body = {}, { timeout } = {}) {
    if (!ACTIONS.has(action)) throw new AppError(ErrorCode.BAD_REQUEST, `未知动作 ${action}`, 400);
    const url = `${this.base}/${action}`;
    const ms = Number(timeout || this.timeout) || 30_000;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(ms)
      });
    } catch (err) {
      const msg = String(err?.message || err);
      if (/abort|timeout/i.test(msg)) {
        throw new AppError(ErrorCode.UPSTREAM_TIMEOUT, `猫源超时（${ms}ms）：${this.label || this.base}`, 504);
      }
      throw new AppError(ErrorCode.UPSTREAM_HTTP, `猫源不可达：${msg}`, 502);
    }

    const text = await res.text().catch(() => '');
    if (!res.ok) throw upstreamError(res.status, text, this.label || this.base);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new AppError(ErrorCode.PARSE_ERROR, `猫源回包不是 JSON：${text.slice(0, 80)}`, 502);
    }
  }

  home(opts) {
    return this.call('home', { filter: true }, opts);
  }

  category({ id, page = 1, extend } = {}) {
    return this.call('category', {
      id: String(id ?? ''),
      tid: String(id ?? ''),
      page: Number(page) || 1,
      filter: true,
      extend: extend || {}
    });
  }

  detail({ id } = {}) {
    return this.call('detail', { id: String(id ?? '') });
  }

  play({ flag = '', id } = {}) {
    return this.call('play', { flag: String(flag || ''), id: String(id ?? '') });
  }

  search({ keyword = '', page = 1 } = {}) {
    return this.call('search', { wd: String(keyword || ''), quick: false, page: Number(page) || 1 });
  }
}

function upstreamError(status, text, label) {
  let message = '';
  try {
    const j = JSON.parse(text);
    message = j.message || j.error || '';
  } catch {
    message = String(text || '').slice(0, 120);
  }
  // 猫源把上游站点的失败原样抛出来（403 反爬、404 站点改版、缺配置），
  // 这既不是我们解析坏了，也不是源死了，归到「上游不支持」类，体检才不误判。
  if (/Cookie|登录|token|未配置|请先/i.test(message)) {
    return new AppError(ErrorCode.UNSUPPORTED, `猫源需要配置：${message}`, 400);
  }
  if (status === 404) return new AppError(ErrorCode.NOT_FOUND, `猫源上游 404：${message || label}`, 404);
  if (status === 403) return new AppError(ErrorCode.UNSUPPORTED, `猫源上游 403：${message || label}`, 400);
  if (status >= 500) return new AppError(ErrorCode.UPSTREAM_HTTP, `猫源内部错误：${message || status}`, 502);
  return new AppError(ErrorCode.UPSTREAM_HTTP, `猫源返回 ${status}：${message}`, 502);
}
