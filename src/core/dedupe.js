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
export function duplicateGroups(items = [], { min = 2, includeOff = false } = {}) {
  const buckets = new Map();
  for (const item of items) {
    if (!includeOff && item.status === 'off') continue;
    const key = dedupeKey(item.name);
    if (key.length < 2) continue;
    const groupKey = `${item.kind || item.mediaType || ''}|${key}`;
    if (!buckets.has(groupKey)) buckets.set(groupKey, []);
    buckets.get(groupKey).push(item);
  }
  const groups = [...buckets.entries()]
    .filter(([, list]) => list.length >= Math.max(2, Number(min) || 2))
    .map(([key, list]) => ({
      key,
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
        channel: x.channel
      }))
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  return {
    groups,
    totalGroups: groups.length,
    totalSources: groups.reduce((n, g) => n + g.count, 0)
  };
}
