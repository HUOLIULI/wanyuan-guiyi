/**
 * 逻辑源身份：同一条源可能被导入多次、换域名、换名字。
 *
 * 这里只做「认亲」，不做合并：canonicalId 由媒体类型 + 站点路径决定，
 * aliases 记录见过的名字与完整接入点，供查重预览和人工合并使用。
 * 真正的合并仍走 registry.mergeSources()，保留 aliasOf 可撤销。
 */
import crypto from 'node:crypto';
import { dedupeKey } from './dedupe.js';

function rawOf(entry = {}) {
  return entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
}

/** 从各种源形态里找接入点 URL；找不到返回空串。 */
export function sourceUrlOf(entry = {}) {
  const raw = rawOf(entry);
  const values = [
    raw.bookSourceUrl,
    raw.rssSourceUrl,
    raw.rssUrl,
    raw.api,
    raw['主页url'],
    raw['分类url'],
    raw['分类链接'],
    raw['首页推荐链接'],
    raw.class_url,
    raw.search_url,
    raw.baseUrl,
    raw.url,
    entry.url,
    entry.api,
    entry.home
  ];
  for (const value of values) {
    const text = String(value || '').trim();
    if (/^https?:\/\//i.test(text)) return text.replace(/\/+$/, '');
  }
  return '';
}

function normalizedPath(pathname = '/') {
  const path = String(pathname || '/').replace(/\/+/g, '/');
  return path === '/' ? '' : path.replace(/\/+$/, '');
}

/** 站点身份 = host + 路径；根路径只留 host，避免把同站不同入口误并。 */
function siteScope(url) {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase()}${normalizedPath(u.pathname)}`;
  } catch {
    return '';
  }
}

/**
 * 稳定逻辑 id：同一媒体类型 + 同一站点路径得到同一个 id。
 * 没有 URL 时退回名称指纹；再没有就退回条目 id，保证不返回空值。
 */
export function canonicalIdOf(entry = {}) {
  const media = String(entry.mediaType || entry.kind || 'unknown').toLowerCase();
  const url = sourceUrlOf(entry);
  const name = dedupeKey(entry.name || '');
  const scope = url ? `site:${siteScope(url)}` : name ? `name:${name}` : `id:${entry.id || ''}`;
  const digest = crypto.createHash('sha1').update(`${media}|${scope}`).digest('hex').slice(0, 12);
  return `src_${digest}`;
}

/** 别名键只用于内部聚类，不把 cookie/header 等敏感字段带进来。 */
export function aliasKeysOf(entry = {}) {
  const out = [];
  const name = dedupeKey(entry.name || '');
  if (name) out.push(`name:${name}`);
  const url = sourceUrlOf(entry);
  if (url) out.push(`url:${url.toLowerCase()}`);
  if (entry.id) out.push(`id:${entry.id}`);
  return out;
}

export function mergeAliases(...lists) {
  const seen = new Set();
  for (const list of lists) {
    for (const item of Array.isArray(list) ? list : []) {
      const text = String(item || '').trim();
      if (text) seen.add(text);
    }
  }
  // 名字会随上游改名累积；设上限，避免一条源被反复导入后无限膨胀。
  return [...seen].slice(0, 16);
}

/** 给源池/查重用的完整身份视图。 */
export function identityOf(entry = {}) {
  const url = sourceUrlOf(entry);
  const canonicalId = canonicalIdOf(entry);
  return {
    canonicalId,
    kind: url ? 'site' : 'name',
    label: url ? siteScope(url) : dedupeKey(entry.name || '') || String(entry.id || ''),
    aliases: mergeAliases(entry.aliases, aliasKeysOf(entry))
  };
}
