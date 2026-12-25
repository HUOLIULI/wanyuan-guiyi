/**
 * 语义去重（只做预览，不自动删源）。
 *
 * 源名常带「【高清】」「(完结)」「第二季」「TXT精校版」这类噪声，
 * 同一条内容会被不同仓库起十几个名字。这里把噪声剥掉后分组，
 * 交给人判断是镜像、不同线路还是同名不同内容。
 */

const NOISE = /(全集|完结|未删减|无删减|高清|超清|蓝光|国语|粤语|中字|双语|完整版|修订版|精校版|珍藏版|最新|免费|txt|epub|mobi|pdf|在线|下载)/gi;
const CN_NUM = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

export function dedupeKey(title = '') {
  return String(title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[（(【\[［][^）)】\]］]{0,20}[）)】\]］]/g, ' ')
    // 季是有意义的：第一季和第二季不能合并；部/篇/章/集多是噪声
    .replace(/第\s*([一二三四五六七八九十0-9]+)\s*季/g, (_, n) => `s${CN_NUM[n] || n}`)
    .replace(/第\s*[一二三四五六七八九十百千0-9]+\s*[部篇章集]/g, ' ')
    .replace(NOISE, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

/**
 * @param {Array<{name?:string,kind?:string,mediaType?:string,status?:string}>} items
 * @param {{min?:number, includeOff?:boolean}} opts
 */
/**
 * 自动聚类：同站（canonicalId）或同名都算疑似重复，用并查集合并。
 *
 * 只输出候选，不自动删/并。同站不同路径、不同媒体类型不会被合并。
 * @param {Array<{key?:string,id?:string,name?:string,kind?:string,mediaType?:string,status?:string,canonicalId?:string}>} items
 * @param {{min?:number, includeOff?:boolean}} opts
 */
export function duplicateGroups(items = [], { min = 2, includeOff = false } = {}) {
  const active = items.filter((item) => includeOff || item.status !== 'off');
  const parent = active.map((_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const byKey = new Map();
  active.forEach((item, i) => {
    const media = item.kind || item.mediaType || '';
    const keys = [];
    if (item.canonicalId) keys.push(`canonical:${item.canonicalId}`);
    const name = dedupeKey(item.name);
    if (name.length >= 2) keys.push(`name:${media}|${name}`);
    for (const key of keys) {
      if (byKey.has(key)) union(byKey.get(key), i);
      else byKey.set(key, i);
    }
  });

  const buckets = new Map();
  active.forEach((item, i) => {
    const root = find(i);
    if (!buckets.has(root)) buckets.set(root, []);
    buckets.get(root).push(item);
  });

  const groups = [...buckets.values()]
    .filter((list) => list.length >= Math.max(2, Number(min) || 2))
    .map((list) => {
      const siteIds = new Set(list.map((x) => x.canonicalId).filter(Boolean));
      const names = new Set(list.map((x) => dedupeKey(x.name)).filter(Boolean));
      const reason = siteIds.size === 1 ? 'site' : names.size === 1 ? 'name' : 'mixed';
      const canonicalId = siteIds.size === 1 ? [...siteIds][0] : '';
      return {
        key: canonicalId ? `canonical:${canonicalId}` : `name:${dedupeKey(list[0].name)}`,
        canonicalId,
        reason,
        name: list[0].name || '',
        kind: list[0].kind || list[0].mediaType || '',
        count: list.length,
        items: list.map((x) => ({
          key: x.key,
          id: x.id,
          name: x.name,
          scope: x.scope,
          engine: x.engine,
          status: x.status,
          quality: x.quality,
          channel: x.channel,
          canonicalId: x.canonicalId || '',
          aliases: Array.isArray(x.aliases) ? x.aliases : []
        }))
      };
    })
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  return {
    groups,
    totalGroups: groups.length,
    totalSources: groups.reduce((n, g) => n + g.count, 0)
  };
}
