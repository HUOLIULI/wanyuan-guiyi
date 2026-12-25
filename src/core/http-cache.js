/**
 * 订阅源的条件请求：ETag / Last-Modified 有就带上，304 或同内容都算「没变」。
 *
 * 只服务 IPTV 上游和 XMLTV 节目单：这两类地址经常是几 MB 的大文件，
 * 没变时不该重新下载、重新解析，更不该把「今天没更新」误报成「源坏了」。
 */
import crypto from 'node:crypto';

export function conditionalHeaders(meta = {}) {
  const headers = {};
  const etag = String(meta.etag || '').trim();
  const lastModified = String(meta.lastModified || '').trim();
  if (etag) headers['If-None-Match'] = etag;
  if (lastModified) headers['If-Modified-Since'] = lastModified;
  return headers;
}

export function contentHash(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 304 没有 body；把状态和响应头收成可持久化的 meta，不把整个响应塞进配置。 */
export function responseMeta(res, prev = {}, now = Date.now()) {
  const header = (name) => String(res?.headers?.get?.(name) || '').trim();
  return {
    etag: header('etag') || String(prev.etag || ''),
    lastModified: header('last-modified') || String(prev.lastModified || ''),
    checkedAt: now
  };
}

export function isNotModified(res) {
  return Number(res?.status) === 304;
}
