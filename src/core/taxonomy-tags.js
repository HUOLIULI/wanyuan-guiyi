/**
 * 源分类（taxonomy）：给「已经转成 T4 的源」再打一层题材标签。
 *
 * 为什么单独一个模块：一级分类（小说/漫画/听书/影视/订阅/直播/音乐）是从 mediaType
 * 直接派生的，壳子认 `类型` 字段就够了；用户真正需要的是二级题材——「影视」里有电影、
 * 剧集、短剧、动漫、综艺，「小说」里有玄幻、都市、言情……两份配置混着两百条源，
 * 在壳子里翻起来跟没分类一样。这层标签既进 T4 输出，也能按类拆成单独配置导入。
 *
 * 三条边界：
 *   1. 人改过的永不覆盖（`catsBy = 'user'`）。AI/规则只写自己那档。
 *   2. 判不出来就不给标签，不硬凑一个「其他」——空标签在界面上比错标签诚实。
 *   3. 规则只读「源自己写的东西」：名称、分组、Legado 的 bookSourceGroup、
 *      TVBox 的 class 表、接口域名。不抓页面、不猜。
 */

/** 一级分类：由 mediaType 派生，与 T4 的 `类型` 字段同一套口径。 */
export const PRIMARY = {
  novel: '小说',
  comic: '漫画',
  audio: '听书',
  video: '影视',
  rss: '订阅',
  live: '直播',
  music: '音乐'
};

/**
 * 二级题材词表。键是标签，值是该标签的判定信号。
 *
 * 每条规则的 `for` 限定它只在这些一级分类下生效：「动漫」在影视里是番剧、
 * 在漫画里是日漫，不该互相串；「都市」在小说里是题材，在影视里基本没人这么标。
 */
const TAG_RULES = [
  // ---- 影视 ----
  // 短剧要跨一级：库里 5 个短剧站是 Legado 订阅源（rss）甚至小说类型，
  // 只在 video 下判就一条都标不上，「纯净·影视·短剧」永远是空的
  { tag: '短剧', for: ['video', 'rss', 'novel'], re: /短剧|微短剧|竖屏|小程序剧/ },
  { tag: '动漫', for: ['video'], re: /动漫|番剧|动画|\banime\b|国漫|日漫/ },
  { tag: '综艺', for: ['video'], re: /综艺|真人秀|脱口秀/ },
  { tag: '纪录片', for: ['video'], re: /纪录片|纪录|纪实|BBC|探索频道/ },
  { tag: '电影', for: ['video'], re: /电影|影院|大片|高清影视|动作片|喜剧片|爱情片|科幻片|恐怖片|剧情片|战争片|伦理片/ },
  { tag: '剧集', for: ['video'], re: /剧集|电视剧|连续剧|美剧|韩剧|日剧|港剧|泰剧/ },
  { tag: '体育', for: ['video'], re: /体育|赛事|足球|篮球|NBA|英超/ },
  { tag: '4K', for: ['video'], re: /4K|2160|超清|原盘|HDR/ },

  // ---- 小说 ----
  { tag: '玄幻', for: ['novel'], re: /玄幻|仙侠|修真|洪荒|奇幻/ },
  { tag: '都市', for: ['novel'], re: /都市|modern|娱乐|官场|职场/ },
  { tag: '言情', for: ['novel'], re: /言情|甜宠|宠文|总裁|婚恋|婆文/ },
  { tag: '历史', for: ['novel'], re: /历史|穿越|架空|军事/ },
  { tag: '科幻', for: ['novel'], re: /科幻|末世|星际|无限流/ },
  { tag: '武侠', for: ['novel'], re: /武侠|江湖|仙草/ },
  { tag: '悬疑', for: ['novel'], re: /悬疑|推理|灵异|恐怖|盗墓/ },
  { tag: '耽美', for: ['novel'], re: /耽美|纯爱|BL\b|腐文|腐小说|原耽/ },
  { tag: '同人', for: ['novel'], re: /同人|二次元|轻小说/ },
  // 「文学」不能当题材词：Legado 源的 bookSourceGroup 里「文学」是来源标签
  // （和「小说」「发现」「自制」并列），照它判会把 35 个站全标成「出版」
  { tag: '出版', for: ['novel'], re: /出版|实体书|名著|豆瓣读书|出版物/ },
  { tag: '英文', for: ['novel'], re: /英文|english|英文书/ },

  // ---- 漫画 ----
  { tag: '国漫', for: ['comic'], re: /国漫|国产漫画|腾讯漫画|快看/ },
  { tag: '日漫', for: ['comic'], re: /日漫|日本漫画|manga|集英社/ },
  { tag: '韩漫', for: ['comic'], re: /韩漫|韩国漫画|webtoon/ },
  { tag: '条漫', for: ['comic'], re: /条漫|竖漫|长条/ },

  // ---- 听书 ----
  { tag: '有声书', for: ['audio', 'novel'], re: /有声|听书|听小说|音频书|audiobook/ },
  { tag: '评书', for: ['audio'], re: /评书|相声|单田芳|郭德纲/ },
  { tag: '广播剧', for: ['audio'], re: /广播剧|drama|CV/ },

  // ---- 音乐 ----
  { tag: '聚合', for: ['music'], re: /聚合|多平台|全平台/ },
  { tag: '榜单', for: ['music'], re: /榜单|排行|热歌|飙升/ },

  // ---- 订阅 / 直播 ----
  { tag: 'RSS', for: ['rss'], re: /rss|订阅|feed/ },
  { tag: '直播', for: ['live'], re: /直播|iptv|电视|cctv|卫视/ }
];

/** 一个源最多打几个二级标签：多了在壳子里排不下，也失去分类意义。 */
export const MAX_TAGS = 2;

/**
 * 形态标签：这个源是「怎么接进来的」。
 *
 * 用户要的分法很具体：「影视」下面还要分 短剧 / CMS / 影视——
 * 短剧是题材，CMS 是采集站，剩下的 drpy/py 源才是「影视」。
 * 题材判不出来时（综合采集站大多如此），用形态兜底，
 * 至少能让人一眼看出「这条是 CMS 采集站，分类表都差不多」。
 */
const FORM_TAGS = [
  { tag: 'CMS', engines: ['tvbox-json', 'tvbox-xml'] },
  { tag: 'JS', engines: ['drpy3', 'drpy2'] },
  { tag: 'PY', engines: ['tvbox-py', 'python'] },
  { tag: '猫源', engines: ['catvod'] },
  { tag: 'JSON', engines: ['json-rule'] },
  { tag: '书源', engines: ['legado'] },
  { tag: 'RSS', engines: ['legado-rss'] },
  { tag: '音源', engines: ['lxmusic'] }
];

export const FORM_TAG_LIST = FORM_TAGS.map((f) => f.tag);

export function formTagOf(entry = {}) {
  const engine = String(entry.engine || '');
  const hit = FORM_TAGS.find((f) => f.engines.includes(engine));
  return hit ? hit.tag : '';
}

function asArray(v) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x);
  if (typeof v === 'string' && v) return v.split(/[,，、|/]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function hostOf(entry) {
  const cands = [entry.url, entry.raw?.bookSourceUrl, entry.raw?.api];
  const out = [];
  for (const c of cands) {
    if (typeof c !== 'string' || !c) continue;
    try {
      out.push(new URL(c).hostname);
    } catch {
      /* 不是完整地址就算了 */
    }
  }
  return out.join(' ');
}

/**
 * 归类用的文本：只取「源自己声明过的东西」。
 *
 * Legado 的 `bookSourceGroup` 是用户自己分的组（「玄幻」「出版」），
 * TVBox 系的 `class` 是站点自报的分类名，这两样比源名可信得多。
 */
export function signalText(entry = {}) {
  const parts = [
    entry.name,
    entry.group,
    entry.raw?.bookSourceGroup,
    entry.raw?.bookSourceName,
    ...asArray(entry.raw?.class),
    ...asArray(entry.raw?.categories),
    ...asArray(entry.raw?.type_name),
    hostOf(entry)
  ];
  return parts.filter(Boolean).join(' ').toLowerCase();
}

/** 一级分类（中文），壳子 `类型` 字段与界面共用。 */
export function primaryOf(entry = {}) {
  return PRIMARY[entry.mediaType] || '影视';
}

/**
 * 按规则猜二级标签。
 * @returns {string[]} 最多 MAX_TAGS 个，按词表顺序（词表里越靠前越具体）
 */
export function guessTags(entry = {}) {
  const primary = entry.mediaType;
  const text = signalText(entry);
  if (!text) return [];
  const hits = [];
  for (const rule of TAG_RULES) {
    if (!rule.for.includes(primary)) continue;
    if (rule.re.test(text)) {
      hits.push(rule.tag);
      if (hits.length >= MAX_TAGS) break;
    }
  }
  return hits;
}

/**
 * 一条源最终生效的分类。
 *
 * 优先级：人改的 > AI 判的 > 规则猜的。`catsBy` 记来源，目的是让「重新自动分类」
 * 只覆盖 auto 那一档，不会把用户手改的冲掉——这类「批量操作把人工结果抹了」的坑
 * 在成熟度判定上踩过一次（adult 字段），这里一开始就分开。
 */
export function classify(entry = {}, { classes = null } = {}) {
  const primary = primaryOf(entry);
  const manual = asArray(entry.cats);
  if (entry.catsBy === 'user' && manual.length) {
    return { primary, tags: manual.slice(0, MAX_TAGS), by: 'user', from: 'manual' };
  }
  if (entry.catsBy === 'ai' && manual.length) {
    return { primary, tags: manual.slice(0, MAX_TAGS), by: 'ai', from: 'manual' };
  }
  // content = 真拉过这个源的内容判出来的，比「看分类名/站名」硬。
  // 它排在规则之前、手改与 AI 之后：人说的算，其次 AI，再其次实测内容，最后才是猜。
  if (entry.catsBy === 'content' && manual.length) {
    return { primary, tags: manual.slice(0, MAX_TAGS), by: 'content', from: 'sample' };
  }
  // 实测过但没有题材（entry.catsNone）：这是「内容判定跑过、里面确实是综合站」。
  // 这种源不能再拿站名去猜——名字里带「电影」的综合站被判成电影，用户点进去
  // 拿到的是一堆电视剧。只留形态标签（CMS/JS/PY），那才是它真实的样子。
  if (entry.catsNone) {
    // 分类表还是要看一眼：内容实测只拉前 4 个分类，而分类体检存的是 12 个，
    // 后 8 个里可能就有「短剧」这种决定性分类。只是不再用站名。
    const byClasses = tagsFromClasses(classes, entry.mediaType);
    if (byClasses.length) return { primary, tags: byClasses, by: 'auto', from: 'classes' };
    if (entry.mediaType === 'video') {
      const form = formTagOf(entry);
      if (form) return { primary, tags: [form], by: 'auto', from: 'form' };
    }
    return { primary, tags: [], by: 'auto', from: 'none' };
  }
  // 站点自己的分类表比源名可信：先看它到底在卖什么，判不出来再退回名称
  const byClasses = tagsFromClasses(classes, entry.mediaType);
  if (byClasses.length) return { primary, tags: byClasses, by: 'auto', from: 'classes' };
  const byName = guessTags(entry).slice(0, MAX_TAGS);
  if (byName.length) return { primary, tags: byName, by: 'auto', from: 'name' };
  // 题材判不出来才用形态兜底，而且只对影视生效：
  // 小说源九成都是 legado，「书源」这个标签会盖住 158 条，等于没分类；
  // 影视不一样——CMS 采集站和 JS/PY 源在壳子里表现差很多，分清楚有用
  if (entry.mediaType === 'video') {
    const form = formTagOf(entry);
    if (form) return { primary, tags: [form], by: 'auto', from: 'form' };
  }
  return { primary, tags: [], by: 'auto', from: 'none' };
}

/**
 * 从站点自己那排分类判断题材。
 *
 * 为什么要「占比」而不是「出现」：CMS 采集站几乎每条都有「电影/电视剧/综艺/动漫」，
 * 只要出现就打标，等于把 73 个影视源全标成四个题材，比不标更乱。
 * 只有一类占到 60% 以上（且至少看过 3 个分类）才认——那是专类站，不是综合站。
 *
 * @param {string[]|null} names 分类名数组（该源首页那一排）
 * @param {string} primary mediaType
 */
export function tagsFromClasses(names, primary, { min = 3, ratio = 0.6 } = {}) {
  const list = (Array.isArray(names) ? names : []).filter(Boolean);
  if (list.length < min) return [];
  const count = new Map();
  for (const name of list) {
    const text = String(name).toLowerCase();
    const seen = new Set();
    for (const rule of TAG_RULES) {
      if (!rule.for.includes(primary)) continue;
      if (seen.has(rule.tag)) continue;
      if (rule.re.test(text)) {
        seen.add(rule.tag);
        count.set(rule.tag, (count.get(rule.tag) || 0) + 1);
      }
    }
  }
  const out = [...count.entries()]
    .map(([tag, n]) => ({ tag, n, share: n / list.length }))
    .filter((x) => x.share >= ratio)
    .sort((a, b) => b.share - a.share || b.n - a.n)
    .slice(0, MAX_TAGS)
    .map((x) => x.tag);
  return out;
}

/** 给一批源统计「每个二级标签下多少条」，界面与拆分配置都用它。 */
export function summarize(entries = [], { classMap = null } = {}) {
  const byTag = new Map();
  const byPrimary = new Map();
  let untagged = 0;
  for (const e of entries) {
    const c = classify(e, { classes: classMap?.[e.id] || null });
    byPrimary.set(c.primary, (byPrimary.get(c.primary) || 0) + 1);
    if (!c.tags.length) untagged++;
    for (const t of c.tags) byTag.set(t, (byTag.get(t) || 0) + 1);
  }
  const tagList = [...byTag.entries()]
    // 形态标签（CMS/JS/PY…）不在题材词表里，归属按「它们是影视形态」算，
    // 否则接口页按 primary 分组时会被筛掉，影视下面只剩电影/剧集两个
    .map(([tag, count]) => ({ tag, count, primary: primaryOfTag(tag) }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'));
  return {
    primary: [...byPrimary.entries()].map(([name, count]) => ({ name, count })),
    tags: tagList,
    untagged
  };
}

/**
 * 标签属于哪个一级分类（给界面分组用）。
 *
 * 形态标签（CMS/JS/PY/猫源…）不在题材词表里，但它们只可能是影视的形态：
 * 小说源没有「CMS」这种东西。这里一并归到影视，别处就不必再写一遍兜底——
 * 之前 summarize 里有一份、外面没有，接口页按 primary 分组时形态标签就被筛没了。
 */
export function primaryOfTag(tag) {
  if (FORM_TAG_LIST.includes(tag)) return '影视';
  const hit = TAG_RULES.find((r) => r.tag === tag);
  if (!hit) return '';
  return PRIMARY[hit.for[0]] || '';
}

/** 全部可用标签（按一级分组），管理台的新建/编辑下拉用。 */
export function tagOptions() {
  const out = {};
  for (const rule of TAG_RULES) {
    const p = PRIMARY[rule.for[0]] || '其它';
    (out[p] = out[p] || []).push(rule.tag);
  }
  // 形态标签对所有分类都可用：一条 CMS 站也能被手动标成「动漫」
  for (const p of Object.values(PRIMARY)) {
    const list = out[p] || (out[p] = []);
    for (const t of FORM_TAG_LIST) if (!list.includes(t)) list.push(t);
  }
  return out;
}
