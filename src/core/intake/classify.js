/**
 * 归类：一条注册项到底是小说、漫画、听书还是影视，以及该给它什么标签和分组。
 *
 * 判断顺序固定为「显式字段 > 名称信号 > 引擎默认」，三条都不猜：
 *   - bookSourceType 写了就听它的（0 小说 / 1 听书 / 2 漫画 / 3 文件）
 *   - 没写才看名字里有没有「漫画 / 聽書」这类硬信号
 *   - 脚本类与 TVBox 接口默认按影视，除非名字明摆着是书站
 */
import crypto from 'node:crypto';
import { ENGINE, detectEngine, endpointKey, mediaTypeOf, slug } from '../registry.js';

/** 名称后缀：壳子靠它把源归进书架（与 src/server/t4.js 的规则保持一致）。 */
export const MEDIA_TAG = { novel: '[书]', comic: '[画]', audio: '[听]' };
/** T4 的「类型」字段取值。 */
export const MEDIA_CATEGORY = { novel: '小说', comic: '漫画', audio: '听书', rss: '影视', video: '影视', file: '文件' };
/** 没有显式分组时，按媒体类型兜一个分组名，管理台里好找。 */
export const MEDIA_GROUP = { novel: '小说', comic: '漫画', audio: '听书', rss: '短剧/订阅', video: '影视', file: '文件' };
export const ENGINE_LABEL = {
  [ENGINE.LEGADO]: 'Legado 书源',
  [ENGINE.LEGADO_RSS]: 'Legado 订阅源',
  [ENGINE.TVBOX_JSON]: 'TVBox JSON 接口',
  [ENGINE.TVBOX_XML]: 'TVBox XML 接口',
  [ENGINE.DRPY3]: 'drpy3 JS 源',
  [ENGINE.DRPY2]: 'drpy2 JS 源',
  [ENGINE.PYTHON]: 'Python 源',
  [ENGINE.JSON_RULE]: '采集规则 JSON'
};

const SCRIPT_ENGINES = new Set([ENGINE.DRPY2, ENGINE.DRPY3, ENGINE.PYTHON]);
const BOOK_HINT = /小说|文學|文学|书屋|书斋|书院/;
const AUDIO_HINT = /听书|有声书|广播剧|评书/;
const hash6 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 6);

/** 从各种形态的 raw 里抠出显示名。 */
export function nameOf(entry = {}) {
  const raw = entry.raw;
  if (raw && typeof raw === 'object') {
    return String(
      raw.bookSourceName || raw.rssSourceName || raw.sourceName || raw['站名'] || raw['规则名'] || raw.name || raw.title || raw.meta?.title || entry.name || ''
    ).trim();
  }
  if (typeof raw === 'string') {
    const m = /(?:bookSourceName|sourceName|name|title)\s*[:=]\s*['"]([^'"]{1,40})['"]/.exec(raw);
    if (m) return m[1].trim();
  }
  return String(entry.name || '').trim();
}

/** 媒体类型判定。只用硬信号，宁可判成影视也不瞎猜成小说。 */
export function classifyMedia(entry = {}, engine = '') {
  const base = mediaTypeOf({ ...entry, engine });
  const name = nameOf(entry);
  const group = String(entry.group || (entry.raw && entry.raw.bookSourceGroup) || '');

  if (engine === ENGINE.LEGADO_RSS) return 'rss';
  if (base === 'novel' && AUDIO_HINT.test(name + group)) return 'audio';
  if (SCRIPT_ENGINES.has(engine) || engine === ENGINE.TVBOX_JSON || engine === ENGINE.TVBOX_XML) {
    if (base === 'comic' || base === 'audio') return base;
    return BOOK_HINT.test(name) ? 'novel' : 'video';
  }
  return base;
}

/** 分组归一：作者写的 bookSourceGroup 优先（只取第一段），否则按媒体类型给默认分组。 */
export function groupOf(entry = {}, mediaType = 'novel') {
  const g =
    entry.group ||
    (entry.raw && (Array.isArray(entry.raw.bookSourceGroup) ? entry.raw.bookSourceGroup[0] : entry.raw.bookSourceGroup));
  const first = String(g || '').split(/[,，、;；|]/)[0].trim();
  return first || MEDIA_GROUP[mediaType] || '未分组';
}

/** 把一条注册项描述成「人看得懂的一张卡」，并带上风险提示。 */
export function describe(entry = {}, { known = new Map(), seen = new Map(), origin = '' } = {}) {
  const engine = entry.engine || detectEngine(entry.raw, entry);
  const mediaType = classifyMedia(entry, engine);
  const name = nameOf(entry) || '未命名源';
  const key = endpointKey(entry);
  const id = entry.id || `${slug(name)}-${hash6(key || JSON.stringify(entry.raw || entry.url || name))}`;
  const warn = [];

  const dupOf = key ? known.get(key) || seen.get(key) || null : null;
  const endpoint = key || entry.url || entry.file || '';

  if (!endpoint) warn.push('没有可用的接入地址，壳子点进去会空白');
  if (Number(entry.site?.type) === 1) warn.push('TVBox type=1（需嗅探解析器），播放链可能不稳');
  if (engine === ENGINE.PYTHON) warn.push('Python 源依赖 tvbox-py 运行环境，未装会在运行期失败');
  if (/成人|色情|18\+|里番|工口|AV\b/i.test(name)) warn.push('疑似限制级内容，导入前请自行确认合规');

  return {
    id,
    name,
    nameTagged: name + (MEDIA_TAG[mediaType] || ''),
    engine,
    engineLabel: ENGINE_LABEL[engine] || engine,
    mediaType,
    category: MEDIA_CATEGORY[mediaType] || '影视',
    tag: MEDIA_TAG[mediaType] || '',
    group: groupOf(entry, mediaType),
    endpoint,
    origin: entry.origin || origin,
    duplicateOf: dupOf,
    warn,
    // 入库时要原样带上的东西
    entry: { ...entry, id, name, engine, mediaType, group: groupOf(entry, mediaType) }
  };
}

/** 现有源的接入点索引，preview 与 commit 共用。 */
export function knownEndpoints(registry) {
  const known = new Map();
  for (const item of registry?.list?.() || []) {
    const k = endpointKey(item);
    if (k && !known.has(k)) known.set(k, item.id);
  }
  return known;
}
