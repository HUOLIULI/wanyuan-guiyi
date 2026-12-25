/**
 * 频道名模糊相似度与同分类判重（V38 #19）。
 *
 * 纯函数、无 IO、不依赖任何 npm 包：
 *   1. 名称归一：NFKC 全半角、空白/分隔符、清晰度与「频道/卫视」等通用后缀噪声；
 *   2. 相似度：编辑距离 + 包含关系覆盖度；拼音首字母是**可选注入**维度（不内置拼音字典，
 *      见 pinyin 选项与交付报告的边界说明）；
 *   3. 分类隔离：央视/卫视/地方/港澳台/其他五类，跨分类不产生合并建议；
 *   4. 判定分三档：merge（高置信，可自动合并）/ confirm（模糊命中，只进待确认）/ none。
 *
 * 注意：带地区/版本限定词的后缀（如「CCTV-1 港澳」的「港澳」）属于**不同播出版本**，
 * 即使字面高度包含也不允许自动合并，最多进待确认列表由人工裁决。
 */

export const CHANNEL_CATEGORIES = {
  central: '央视',
  satellite: '卫视',
  local: '地方',
  hkmo: '港澳台',
  other: '其他'
};

/** 归一化时整体删除的中文噪声词（长词在前，避免「电视台」被「电视」先切坏）。 */
const CN_NOISE_WORDS = [
  '电视台', '频道', '卫视', '高清', '超清', '标清', '蓝光', '电视'
];

/** 拉丁清晰度/制式词：只在词尾或前面是非字母（数字/空格已在去空格阶段处理）时删除，
 * 避免把 HDMI 这类词里的 hd 切掉；允许后面紧跟数字（如 4K）。 */
const LATIN_NOISE_RE = /(^|[^a-z])(hd|fhd|uhd|sd|4k|8k|1080p|720p|576p)(?![a-z])/g;

/** 标点/空白/括号符号：括号**内容保留**（「港澳」是关键区分信息），只删符号本身。 */
const SEPARATOR_RE = /[\s\u00a0\u3000\-_–—·•・,，.。:：;；!！?？()（）\[\]【】"'‘’“”\\/|]/g;

/** 版本/地区/语言限定词：出现在「包含关系」的增量片段里时，禁止自动合并。 */
export const EDITION_WORDS = [
  '港澳', '香港', '澳门', '台湾', '港台', '海外', '境外', '国际', '华语',
  '粤语', '广东话', '国语', '普通话', '英文', '英语', '原版', '原声',
  '测试', '备用', '备线', '回看', '录播', '轮播', '直播', '预告'
];

/** 地方分类的常见省/直辖市/自治区名（分组只写地名时也能归到「地方」）。 */
const LOCAL_PROVINCES = [
  '北京', '上海', '天津', '重庆', '广东', '浙江', '江苏', '山东', '河南', '河北',
  '湖南', '湖北', '四川', '福建', '安徽', '江西', '陕西', '山西', '辽宁', '吉林',
  '黑龙江', '云南', '贵州', '甘肃', '青海', '海南', '内蒙古', '广西', '宁夏', '新疆',
  '西藏', '深圳', '广州', '杭州', '成都', '武汉', '南京', '西安', '苏州', '厦门'
];

/**
 * 频道名归一。
 * @param {string} raw 原始台名
 * @returns {string} 小写、去空格/标点/清晰度与通用后缀后的紧凑串
 */
export function normalizeChannelName(raw) {
  let s = String(raw ?? '').normalize('NFKC').toLowerCase();
  s = s.replace(SEPARATOR_RE, '');
  for (const w of CN_NOISE_WORDS) {
    if (s.includes(w)) s = s.split(w).join('');
  }
  s = s.replace(LATIN_NOISE_RE, '$1');
  return s;
}

/**
 * 频道分组 → 五大分类。顺序很重要：
 * 「浙江卫视」先命中卫视，「港澳台」先命中港澳台，纯地名最后落地方。
 */
export function categoryOf(group = '') {
  const g = String(group || '');
  if (/央视|中央|cctv|cntv/i.test(g)) return 'central';
  if (/卫视|卫星/.test(g)) return 'satellite';
  if (/港澳|香港|澳门|台湾|港台|海外|境外|国际|华语|粤语/.test(g)) return 'hkmo';
  if (/地方|省市|省台|市台|城市|本地|地市|县级|县区|省网|广电/.test(g)) return 'local';
  if (LOCAL_PROVINCES.some((p) => g.includes(p))) return 'local';
  return 'other';
}

/** 标准 Levenshtein 编辑距离（O(mn)，台名通常 < 40 字符）。 */
export function levenshtein(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x === y) return 0;
  if (!x.length) return y.length;
  if (!y.length) return x.length;
  let prev = new Array(y.length + 1);
  let cur = new Array(y.length + 1);
  for (let j = 0; j <= y.length; j += 1) prev[j] = j;
  for (let i = 1; i <= x.length; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= y.length; j += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[y.length];
}

/**
 * 两个归一化名称的相似度与判定理由。
 *
 * @param {string} nameA 原始名 A（或已归一化串，见 normalizedA 出口）
 * @param {string} nameB 原始名 B
 * @param {object} [opts]
 * @param {number} [opts.autoThreshold=0.9] 高置信分数线（编辑距离口径）
 * @param {number} [opts.confirmMin=0.7] 待确认分数线
 * @param {number} [opts.autoContainCoverage=0.6] 包含关系自动合并的最短覆盖率
 * @param {number} [opts.autoContainExtraLen=4] 包含关系允许的最长增量字数
 * @param {(name:string)=>string} [opts.pinyin] 可选：返回拼音首字母（如注入拼音库）。
 *        未提供时跳过该维度；拼音首字母碰撞多（湖南/河南都是 HN），永不触发自动合并。
 * @returns {{score:number, decision:'merge'|'confirm'|'none', autoMerge:boolean,
 *   needsConfirm:boolean, exact:boolean, contained:boolean, editionBlocked:boolean,
 *   pinyinMatched:boolean, reasons:string[], normalizedA:string, normalizedB:string,
 *   extra:string, distance:number, coverage:number}}
 */
export function nameSimilarity(nameA, nameB, opts = {}) {
  const thresholds = {
    autoThreshold: num(opts.autoThreshold, 0.9),
    confirmMin: num(opts.confirmMin, 0.7),
    autoContainCoverage: num(opts.autoContainCoverage, 0.6),
    autoContainExtraLen: int(opts.autoContainExtraLen, 4)
  };

  const na = normalizeChannelName(nameA);
  const nb = normalizeChannelName(nameB);
  const empty = {
    score: 0, decision: 'none', autoMerge: false, needsConfirm: false,
    exact: false, contained: false, editionBlocked: false, pinyinMatched: false,
    reasons: ['empty_normalized_name'], normalizedA: na, normalizedB: nb,
    extra: '', distance: na.length + nb.length, coverage: 0
  };
  if (!na || !nb) return empty;

  const distance = levenshtein(na, nb);
  const maxLen = Math.max(na.length, nb.length);
  let score = 1 - distance / maxLen;
  const reasons = [];
  const exact = na === nb;
  if (exact) {
    score = 1;
    reasons.push('normalized_exact');
  }

  // 包含关系：短名是长名的连续子串（台名常见「CCTV1」vs「CCTV1综合」）。
  const contained = !exact && (na.includes(nb) || nb.includes(na));
  let short = na;
  let long = nb;
  let extra = '';
  let coverage = 0;
  if (contained) {
    if (na.length <= nb.length) { short = na; long = nb; }
    else { short = nb; long = na; }
    // 只取首个匹配位置之外的字符作为「增量」；连续子串场景下这就是新增后缀。
    const idx = long.indexOf(short);
    extra = long.slice(0, idx) + long.slice(idx + short.length);
    coverage = short.length / long.length;
    reasons.push('containment');
    // 纯增删后缀时编辑距离≈增量长度，覆盖率加权把「CCTV1/ CCTV1综合」从 0.71
    // 拉到与实际语义相符的高分；但只在增量不太长（coverage≥0.6）时加权。
    if (coverage >= thresholds.autoContainCoverage) {
      score = Math.max(score, 0.85 + 0.15 * coverage);
    }
  }

  // 拼音首字母（可选注入）。碰撞率高，最多只到待确认区间，不能单独自动合并。
  let pinyinMatched = false;
  if (typeof opts.pinyin === 'function') {
    try {
      const pa = String(opts.pinyin(nameA) || '').replace(/[^a-z]/gi, '').toLowerCase();
      const pb = String(opts.pinyin(nameB) || '').replace(/[^a-z]/gi, '').toLowerCase();
      if (pa && pb && pa === pb) {
        pinyinMatched = true;
        score = Math.max(score, 0.72);
        reasons.push('pinyin_initial_match');
      }
    } catch {
      // 注入的拼音函数出错不能影响主流程，按未命中处理。
    }
  }

  // 版本/地区限定词：增量里出现港澳/海外/测试等词时，禁止自动合并。
  const editionBlocked = contained && EDITION_WORDS.some((w) => extra.includes(w));
  if (editionBlocked) reasons.push('edition_suffix');

  const strongContain =
    contained &&
    coverage >= thresholds.autoContainCoverage &&
    extra.length <= thresholds.autoContainExtraLen &&
    !editionBlocked;

  let decision = 'none';
  if (exact || (strongContain && score >= thresholds.autoThreshold)) {
    decision = 'merge';
    if (!exact) reasons.push('high_confidence_containment');
  } else if (score >= thresholds.confirmMin) {
    // 0.7~0.9 的模糊命中（含被版本词挡住的包含）只进待确认。
    decision = 'confirm';
    if (editionBlocked) reasons.push('manual_confirmation_required');
  }

  return {
    score: round3(score),
    decision,
    autoMerge: decision === 'merge',
    needsConfirm: decision === 'confirm',
    exact,
    contained,
    editionBlocked,
    pinyinMatched,
    reasons,
    normalizedA: na,
    normalizedB: nb,
    extra,
    distance,
    coverage: round3(coverage)
  };
}

/** 频道对的稳定去重键（合并/忽略状态按它存，与方向无关）。 */
export function pairKey(a, b) {
  return [String(a), String(b)].sort().join('\u001f');
}

/**
 * 在同分类频道集合里两两比较，产出疑似重复对。
 *
 * @param {Array<{key:string,name:string,group?:string,category?:string,lines?:number}>} channels
 * @param {object} [opts]
 * @param {string} [opts.category] 只看某个分类（central/satellite/local/hkmo/other）
 * @param {string} [opts.group] 只看某个原始分组（分类优先于分组）
 * @param {Set<string>|object} [opts.ignored] 已忽略的 pairKey 集合/字典
 * @param {Set<string>} [opts.mergedKeys] 已合并频道 key（跳过）
 * @param {Function} [opts.pinyin] 拼音首字母注入
 * @param {number} [opts.limit] 最多返回多少对（默认 500，防止极端列表拖垮管理台）
 * @returns {{scanned:number, categoryCounts:Object, thresholds:Object,
 *   auto:Array, pending:Array, ignoredCount:number, truncated:boolean}}
 */
export function findDuplicatePairs(channels, opts = {}) {
  const list = Array.isArray(channels) ? channels : [];
  const thresholds = {
    auto: num(opts.autoThreshold ?? opts.auto, 0.9),
    confirmMin: num(opts.confirmMin, 0.7),
    autoContainCoverage: num(opts.autoContainCoverage, 0.6),
    autoContainExtraLen: int(opts.autoContainExtraLen, 4)
  };
  const ignored = normalizeKeySet(opts.ignored);
  const mergedKeys = normalizeKeySet(opts.mergedKeys);
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0
    ? Math.floor(Number(opts.limit)) : 500;

  const categoryCounts = { central: 0, satellite: 0, local: 0, hkmo: 0, other: 0 };
  const rows = list
    .filter((c) => c && c.key && c.name && !mergedKeys.has(c.key))
    .map((c) => {
      const category = c.category || categoryOf(c.group);
      categoryCounts[category] = (categoryCounts[category] || 0) + 1;
      return { ...c, category };
    });

  const wantedCategory = opts.category ? String(opts.category) : '';
  const wantedGroup = opts.group ? String(opts.group) : '';
  const scoped = rows.filter((c) => {
    if (wantedCategory && c.category !== wantedCategory) return false;
    if (wantedGroup && c.group !== wantedGroup) return false;
    return true;
  });

  const auto = [];
  const pending = [];
  let ignoredCount = 0;
  let truncated = false;

  // 长度差超过 50% 的名称不可能达到待确认线（编辑距离口径），先跳过，
  // 把 O(n²) 里的明显无关对挡掉；包含关系本身也要求 coverage≥0.6，同样不会漏。
  for (let i = 0; i < scoped.length; i += 1) {
    const a = scoped[i];
    for (let j = i + 1; j < scoped.length; j += 1) {
      const b = scoped[j];
      if (a.category !== b.category) continue;
      const na = normalizeChannelName(a.name);
      const nb = normalizeChannelName(b.name);
      if (!na || !nb) continue;
      const lenRatio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
      if (lenRatio < 0.5) continue;

      const sim = nameSimilarity(a.name, b.name, {
        autoThreshold: thresholds.auto,
        confirmMin: thresholds.confirmMin,
        autoContainCoverage: thresholds.autoContainCoverage,
        autoContainExtraLen: thresholds.autoContainExtraLen,
        pinyin: opts.pinyin
      });
      if (sim.decision === 'none') continue;

      const key = pairKey(a.key, b.key);
      if (ignored.has(key)) { ignoredCount += 1; continue; }

      const pair = {
        pairKey: key,
        score: sim.score,
        decision: sim.decision,
        reasons: sim.reasons,
        category: a.category,
        a: summarize(a),
        b: summarize(b)
      };
      if (sim.decision === 'merge') auto.push(pair);
      else pending.push(pair);

      if (auto.length + pending.length >= limit) {
        truncated = true;
        // 达到上限后不再继续收集（计数仍只反映已扫描范围）。
        i = scoped.length;
        break;
      }
    }
  }

  const byScore = (x, y) => y.score - x.score;
  auto.sort(byScore);
  pending.sort(byScore);
  return {
    scanned: scoped.length,
    totalChannels: rows.length,
    categoryCounts,
    thresholds,
    auto,
    pending,
    ignoredCount,
    truncated
  };
}

function summarize(c) {
  const lineCount = Array.isArray(c.lines) ? c.lines.length : (Number(c.lines) || 0);
  return {
    key: c.key,
    name: c.name,
    group: c.group || '',
    category: c.category,
    lines: lineCount,
    alive: Number(c.alive) || 0
  };
}

function normalizeKeySet(value) {
  if (!value) return new Set();
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map(String));
  if (typeof value === 'object') return new Set(Object.keys(value));
  return new Set();
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function int(v, fallback) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : fallback;
}
function round3(n) {
  return Math.round(n * 1000) / 1000;
}
