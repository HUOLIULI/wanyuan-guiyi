import { sha1 } from '../core/text.js';
/**
 * 源身份与去重指纹。
 *
 * 去重分两级：
 *   endpointFp —— 同引擎 + 同接入地址，视为同一个源（名字不同也算重复）
 *   fp         —— 再加上源名，用于区分「同 API 多入口」的极少见情况
 */
import { looksLikeRssSource } from '../core/registry.js';

/** 去掉片段、末尾斜杠、默认端口，统一大小写，避免同一地址算出不同指纹。 */
export function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) return raw.replace(/\/+$/, '');
  try {
    const u = new URL(raw);
    const port = u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) ? `:${u.port}` : '';
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.hostname.toLowerCase()}${port}${path}${u.search}`;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

/** 源真正的「接入点」：书源看 bookSourceUrl，影视看 api，脚本看内容哈希。 */
export function canonicalEndpoint(entry = {}) {
  const raw = entry.raw;
  if (raw && typeof raw === 'object') {
    const url =
      raw.bookSourceUrl ||
      raw.rssSourceUrl ||
      raw.rssUrl ||
      (looksLikeRssSource(raw) ? raw.sourceUrl : '') ||
      '';
    if (url) return String(url);
  }
  if (typeof raw === 'string' && raw.trim()) return `inline:${sha1(raw).slice(0, 16)}`;
  return String(entry.url || entry.file || '');
}

export function identityOf(entry = {}) {
  const engine = String(entry.engine || '');
  const endpoint = normalizeUrl(canonicalEndpoint(entry));
  const name = String(entry.name || '').replace(/\s+/g, '').toLowerCase();
  return {
    engine,
    endpoint,
    name,
    fp: sha1(`${engine}|${endpoint}|${name}`).slice(0, 16),
    endpointFp: sha1(`${engine}|${endpoint}`).slice(0, 16)
  };
}

/** 稳定、可读、可复现的源 id：repo-<引擎前缀>-<名称>-<指纹前 6 位>。 */
export function stableId(entry, identity = identityOf(entry)) {
  const prefix = String(entry.engine || 'src').replace('tvbox-', '');
  const slug = String(entry.name || 'source')
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24);
  return `${prefix}-${slug || 'source'}-${identity.fp.slice(0, 6)}`;
}
