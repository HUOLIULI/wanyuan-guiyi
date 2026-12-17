/**
 * 按「这个源里真有什么」判题材，不靠站名猜。
 *
 * 站名是最不可靠的信号：叫「XX影院」的可能是短剧站，叫「XX短剧」的也可能只是
 * 转载小说。之前靠名字判，340 条里 249 条判不出来，判出来的也不一定对。
 *
 * 这里只用真拉回来的东西：
 *   1. 站点自己那排分类名（以及该分类下真有几条）——短剧站会把「短剧」写在墙上；
 *   2. 每个分类第一页的条目标题 / 类型 / 备注——「更新至 24 集」「动漫」这些是内容自述。
 *
 * 三条不许越过的线：
 *   - 样本不够就不判（分类 <2 个 或 条目 <10 条），宁可空着；
 *   - 占比不够就不判（综合站每个类都沾一点，判出来比不判更乱）；
 *   - 分类名必须「真有条目」才算数，空壳类不算（分类体检那套结论）。
 */

/** 内容层的题材词表。`for` 与该类型在内容里说得通的题材对齐。 */
const CONTENT_RULES = [
  { tag: '短剧', for: ['video', 'rss', 'novel'], re: /短剧|微短剧|竖屏|小程序剧|抖音剧/ },
  { tag: '动漫', for: ['video'], re: /动漫|动画|番剧|国漫|日漫|anime|新番/ },
  { tag: '综艺', for: ['video'], re: /综艺|真人秀|脱口秀|访谈/ },
  { tag: '纪录片', for: ['video'], re: /纪录片|纪实|BBC|探索频道|自然/ },
  { tag: '电影', for: ['video'], re: /电影|影院|院线|大片|剧场版/ },
  { tag: '剧集', for: ['video'], re: /电视剧|连续剧|美剧|韩剧|日剧|港剧|泰剧|剧集/ },
  { tag: '体育', for: ['video'], re: /体育|赛事|足球|篮球|NBA|英超|欧冠/ },
  { tag: '有声书', for: ['audio', 'novel'], re: /有声|听书|音频书|audiobook|播讲/ },
  { tag: '评书', for: ['audio'], re: /评书|相声|单田芳|郭德纲/ },
  { tag: '言情', for: ['novel'], re: /言情|甜宠|宠文|总裁|婚恋|婆文/ },
  { tag: '玄幻', for: ['novel'], re: /玄幻|仙侠|修真|洪荒|奇幻/ },
  { tag: '都市', for: ['novel'], re: /都市|职场|官场|重生/ },
  { tag: '耽美', for: ['novel'], re: /耽美|纯爱|原耽|BL/ },
  { tag: '历史', for: ['novel'], re: /历史|穿越|架空/ },
  { tag: '悬疑', for: ['novel'], re: /悬疑|推理|灵异|盗墓/ },
  { tag: '国漫', for: ['comic'], re: /国漫|国产漫画|快看|腾讯漫画/ },
  { tag: '日漫', for: ['comic'], re: /日漫|日本漫画|manga|集英社/ },
  { tag: '韩漫', for: ['comic'], re: /韩漫|韩国漫画|webtoon/ }
];

export const CONTENT_TAGS = CONTENT_RULES.map((r) => r.tag);

const DEFAULTS = {
  /** 样本下限：少于这个数不判，避免一条标题决定整个源 */
  minItems: 10,
  /** 条目命中占比下限：综合站每类沾一点，都够不到这条线 */
  minShare: 0.5,
  /**
   * 分类权重门槛：命中分类的「条目数」占全站样本条目的比例。
   * 不能用「分类个数」算占比——采集站固定有 电影/连续剧/动漫/综艺 四类，
   * 个数上每类都占 25%，怎么算都会判出一个，等于掷骰子。按条数就不会：
   * 综合站每个类二三十条，谁也过不了 50%。
   */
  minClassShare: 0.5
};

/**
 * 条目里「说它是哪一类」的文字。
 *
 * 只用标题 / 备注 / 最新集数，**不用 kind 与 tags**：采集站给每部片都挂一长串
 * vod_class（"纪录片,剧集,电影"什么都有），拿它当证据会让综合站每条都命中，
 * 41 条样本里 15 条带"纪录片"就是这么来的。kind 是分类名，已经在分类信号里算过。
 */
/**
 * 站名里自称的题材。
 *
 * catsNone 的意思是「别拿名字猜」，但名字里写「短剧」「听书」「动漫」不是猜，是站方自报。
 * 51短剧、野果短剧这类站分类名是「都市/逆袭」，按内容判不出多数派，仪器判定反倒把它们
 * 从「短剧」里踢出去——只因为「名字不可靠」这条原则用过了头。所以这里只认这几个没有歧义的词。
 */
const STRONG_NAME = [
  { tag: '短剧', re: /短剧|微短剧|竖屏剧/ },
  { tag: '动漫', re: /动漫|番剧|新番/ },
  { tag: '听书', re: /听书|有声|评书/ },
  { tag: '漫画', re: /漫画|条漫/ }
];

export function strongTagOfName(name = '') {
  const s = String(name || '');
  for (const r of STRONG_NAME) if (r.re.test(s)) return r.tag;
  return '';
}

function textOf(item = {}) {
  return [item.title, item.remarks, item.lastChapter]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function rulesFor(mediaType) {
  return CONTENT_RULES.filter((r) => r.for.includes(mediaType));
}

/**
 * 判一个源的题材。
 *
 * @param {object} input
 * @param {string} input.mediaType novel/comic/video/audio/rss
 * @param {Array<{name:string,count?:number}>} input.classes 真拉回来的分类（count 为该类第一页条数）
 * @param {Array<object>} input.items 真拉回来的条目（title/kind/remarks/tags…）
 * @returns {{tag:string, share:number, n:number, from:'class'|'item', evidence:string[]}|null}
 */
export function classifyByContent({ mediaType = 'video', classes = [], items = [], conf = {} } = {}) {
  const opt = { ...DEFAULTS, ...conf };
  const rules = rulesFor(mediaType);
  if (!rules.length) return null;

  const usefulClasses = classes.filter((c) => c && String(c.name || '').trim() && (c.count === undefined || Number(c.count) > 0));
  const sample = Array.isArray(items) ? items : [];

  let best = null;
  for (const rule of rules) {
    // ---- 分类名信号（按条目数加权）----
    let classHit = 0;
    let classItems = 0;
    let classTotal = 0;
    const classEvidence = [];
    for (const c of usefulClasses) {
      const n = Number(c.count);
      const weight = Number.isFinite(n) && n >= 0 ? n : 1;
      classTotal += weight;
      if (rule.re.test(String(c.name).toLowerCase())) {
        classHit += 1;
        classItems += weight;
        classEvidence.push(String(c.name));
      }
    }
    const classShare = classTotal > 0 ? classItems / classTotal : 0;

    // ---- 条目信号 ----
    let itemHit = 0;
    const itemEvidence = [];
    for (const it of sample) {
      if (rule.re.test(textOf(it))) {
        itemHit += 1;
        if (itemEvidence.length < 3) itemEvidence.push(String(it.title || '').slice(0, 24));
      }
    }
    const itemShare = sample.length ? itemHit / sample.length : 0;

    // 分类信号优先：站点自己挂的分类名是「明说」，条目里的字样更像「顺带提到」
    let cand = null;
    if (classHit >= 2 && classShare >= opt.minClassShare) {
      cand = { tag: rule.tag, share: Number(classShare.toFixed(2)), n: sample.length, from: 'class', evidence: classEvidence.slice(0, 3) };
    } else if (sample.length >= opt.minItems && itemShare >= opt.minShare) {
      cand = { tag: rule.tag, share: Number(itemShare.toFixed(2)), n: sample.length, from: 'item', evidence: itemEvidence };
    }
    if (cand && (!best || cand.share > best.share)) best = cand;
  }
  return best;
}

/**
 * 判不出来时给出「为什么」，让界面能说人话。
 * 不返回 tag 就当没判过，绝对不要在这时候瞎猜一个。
 */
export function explainSample({ mediaType = 'video', classes = [], items = [], conf = {} } = {}) {
  const opt = { ...DEFAULTS, ...conf };
  const usefulClasses = classes.filter((c) => c && String(c.name || '').trim() && (c.count === undefined || Number(c.count) > 0));
  if (!rulesFor(mediaType).length) {
    return { ok: false, thin: false, reason: `「${mediaType}」这类源没有内容判据，按分类表或名称判` };
  }
  // thin = 根本没拿到足够样本（多半是拉取失败/分类是空的）。
  // 这和「样本够、但没有哪类占多数」是两件事：前者不能当成结论去改分类，
  // 后者才说明「这是个综合站」。混在一起会把拉取失败错判成综合站。
  if (usefulClasses.length < 2 && items.length < opt.minItems) {
    return { ok: false, thin: true, reason: `样本太少（分类 ${usefulClasses.length} 个、条目 ${items.length} 条），不判` };
  }
  return { ok: false, thin: false, reason: `样本 ${usefulClasses.length} 分类 / ${items.length} 条里没有哪类占到 ${Math.round(opt.minShare * 100)}%，按综合站处理` };
}
