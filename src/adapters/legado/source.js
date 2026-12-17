/**
 * Legado bookSource / rssSource 归一化。
 */
import { MediaType } from '../../core/model.js';

const TYPE_MAP = {
  0: MediaType.NOVEL,
  1: MediaType.AUDIO,
  2: MediaType.COMIC,
  3: MediaType.NOVEL
};

export function normalizeBookSource(raw = {}) {
  const url = String(raw.bookSourceUrl || raw.url || raw.id || '').trim();
  const header = parseHeader(raw.header);
  const type = Number(raw.bookSourceType ?? 0);
  return {
    ...raw,
    id: url,
    bookSourceUrl: url,
    bookSourceName: String(raw.bookSourceName || raw.name || hostOf(url) || url),
    bookSourceGroup: String(raw.bookSourceGroup || raw.group || ''),
    bookSourceType: type,
    mediaType: TYPE_MAP[type] || MediaType.NOVEL,
    header,
    headers: header,
    timeout: Number(raw.timeout) || 15_000,
    concurrentRate: raw.concurrentRate || '',
    enabled: raw.enabled !== false,
    enabledExplore: raw.enabledExplore !== false,
    searchUrl: String(raw.searchUrl || ''),
    exploreUrl: String(raw.exploreUrl || ''),
    bookUrlPattern: String(raw.bookUrlPattern || ''),
    ruleSearch: raw.ruleSearch || {},
    ruleExplore: raw.ruleExplore || {},
    ruleBookInfo: raw.ruleBookInfo || {},
    ruleToc: raw.ruleToc || {},
    ruleContent: raw.ruleContent || {},
    comment: raw.bookSourceComment || raw.comment || ''
  };
}

export function parseHeader(header) {
  if (!header) return {};
  if (typeof header === 'object') return header;
  try {
    const obj = JSON.parse(String(header));
    if (obj && typeof obj === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(obj)) out[k] = String(v);
      return out;
    }
  } catch {
    /* ignore */
  }
  return {};
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * 解析 exploreUrl：
 *   玄幻::https://a.com/list/{{page}}.html
 *   都市::https://a.com/city/{{page}}.html
 * 返回 [{name, url, group}]
 */
export function parseExploreUrl(exploreUrl = '') {
  const text = String(exploreUrl).trim();
  // Legado 新版允许 exploreUrl 直接写 JSON 数组：
  //   [{"title":"言情","url":"/all/1/0/0/0/0/0/0/{{page}}/","style":{...}}, {"title":"分类","url":""}]
  // 这种格式按文本行切一行都切不出来，源会退化成「分类词搜索」，而多数站搜不到分类词 → 首屏永久空白。
  if (text.startsWith('[')) {
    const fromJson = parseExploreJson(text);
    if (fromJson.length) return fromJson;
  }
  const lines = String(exploreUrl)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  const push = (name, url) => {
    const n = String(name || '').trim();
    const u = String(url || '').trim();
    if (!n || !u || seen.has(n)) return;
    seen.add(n);
    out.push({ name: n, url: u, id: n });
  };
  for (const line of lines) {
    if (line.startsWith('#') || line.startsWith('//')) continue;
    // 一行里挤多个分类是合法的：`总裁豪门::https://a/1/&&现代言情::https://a/2/`
    // （七猫这种源就是这么写的）。只按行切的话，整行会被当成「一个名字 + 一坨 URL」，
    // 最后拼出 `https://a/1/&&现代言情::https://a/2/` 这种地址去请求，必然 ECONNRESET/404。
    for (const chunk of line.split('&&').map((x) => x.trim()).filter(Boolean)) {
      const idx = chunk.indexOf('::');
      if (idx > 0) {
        push(chunk.slice(0, idx), chunk.slice(idx + 2));
      } else if (/^https?:\/\//.test(chunk)) {
        push(hostOf(chunk) || '发现', chunk);
      }
    }
  }
  return out;
}

/** exploreUrl 的 JSON 数组形态。url 为空的元素只是分组标题（"分类"），跳过。 */
function parseExploreJson(text) {
  let arr;
  try {
    arr = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const name = String(item?.title ?? item?.name ?? '').trim();
    const url = String(item?.url ?? '').trim();
    if (!name || !url) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, url, id: name });
  }
  return out;
}

export function isLegadoSource(raw) {
  return Boolean(raw && (raw.bookSourceUrl || raw.ruleSearch || raw.ruleToc || raw.ruleContent) && !raw.rule?.home);
}

/**
 * 没有 exploreUrl 的源（大量 Legado 书源 / 漫画源）首页是空的，壳子会显示「没有内容」。
 * 用「分类词 → 搜索」合成一组分类：首屏有入口，点进去是真书（搜索命中）。
 */
export const SYNTHETIC_CLASS_PREFIX = 'kw:';

const CLASS_WORDS = {
  novel: ['玄幻', '都市', '历史', '科幻', '武侠', '仙侠', '言情', '悬疑', '游戏', '军事'],
  comic: ['热血', '恋爱', '玄幻', '校园', '搞笑', '悬疑', '科幻', '古风'],
  audio: ['玄幻', '都市', '悬疑', '历史', '儿童', '评书'],
  rss: ['最新'],
  default: ['热门', '最新']
};

export function syntheticClasses(mediaType = 'novel', limit = 8) {
  const words = CLASS_WORDS[mediaType] || CLASS_WORDS.default;
  return words.slice(0, limit).map((word) => ({ id: `${SYNTHETIC_CLASS_PREFIX}${word}`, name: word }));
}

export function isSyntheticClassId(id) {
  return String(id || '').startsWith(SYNTHETIC_CLASS_PREFIX);
}

export function syntheticKeywordOf(id) {
  return String(id || '').slice(SYNTHETIC_CLASS_PREFIX.length);
}
