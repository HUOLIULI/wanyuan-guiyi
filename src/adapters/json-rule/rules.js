/**
 * 海阔视界 / 影视采集规则 JSON 的纯函数层。
 *
 * 这类规则不是选择器，也不是 JSONPath，而是「A&&B」的字符串切片：
 *   ＜li＞&&＜/li＞      每一项
 *   title="&&"          取属性
 *   a*&&b               `*` 是通配
 * 还带 [替换:甲*乙#...] / [不包含:展开全部] 两种修饰。把切片、修饰、
 * 变量替换拆成纯函数，适配器和单测共用，避免以后每加一个源就改一遍正则。
 */

import * as cheerio from 'cheerio';

export function isJsonRule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (Array.isArray(value.sites) || value.bookSourceUrl !== undefined) return false;
  const hasName =
    value['站名'] !== undefined ||
    value['规则名'] !== undefined ||
    value.title !== undefined ||
    value.name !== undefined;
  const hasRule =
    value['数组'] !== undefined ||
    value['分类url'] !== undefined ||
    value['搜索url'] !== undefined ||
    value['主页url'] !== undefined ||
    value['播放数组'] !== undefined ||
    value.cat_arr_rule !== undefined ||
    value.class_url !== undefined ||
    value.search_url !== undefined ||
    value['分类链接'] !== undefined ||
    value['首页推荐链接'] !== undefined;
  const structural = value['数组'] && (value['分类url'] || value['主页url'] || value['分类链接']);
  return Boolean((hasName || structural) && hasRule);
}

export function ruleTitle(rule = {}) {
  return String(rule['站名'] || rule['规则名'] || rule.title || rule.name || '').trim();
}

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  hellip: '…'
};

export function decodeEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeChar(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (all, name) => ENTITIES[name.toLowerCase()] ?? all);
}

function safeChar(code) {
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
}

export function stripHtml(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 把 `[替换:...]` / `[不包含:...]` 从规则里摘出来。 */
export function splitModifiers(rule) {
  const text = String(rule || '');
  const replace = [];
  const exclude = [];
  const clean = text.replace(/\[(替换|不包含):([\s\S]*?)\]/g, (all, kind, body) => {
    if (kind === '替换') {
      for (const one of String(body || '').split('#')) {
        const at = one.indexOf('*');
        if (at < 0) continue;
        const from = one.slice(0, at);
        const to = one.slice(at + 1);
        if (from) replace.push([from, to]);
      }
    } else {
      for (const one of String(body || '').split('#')) {
        if (one) exclude.push(one);
      }
    }
    return '';
  });
  return { text: clean, replace, exclude };
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fragment(value) {
  // 规则里的 `*` 是通配；先转义，再把 `\*` 放回正则
  return escapeRe(value).replace(/\\\*/g, '[\\s\\S]*?');
}

function applyReplace(value, replace = []) {
  let out = String(value || '');
  for (const [from, to] of replace) {
    try {
      out = out.replace(new RegExp(fragment(from), 'g'), to);
    } catch {
      /* 单条替换写坏了不能拖垮整条源 */
    }
  }
  return out;
}

export function extractAll(html, rule, { limit = 0 } = {}) {
  const { text, replace, exclude } = splitModifiers(rule);
  const at = text.indexOf('&&');
  if (at < 0) return [];
  const before = text.slice(0, at);
  const after = text.slice(at + 2);
  if (!before) return [];
  let re;
  try {
    re = new RegExp(fragment(before) + '([\\s\\S]*?)' + fragment(after), 'g');
  } catch {
    return [];
  }
  const out = [];
  const src = String(html || '');
  let match;
  while ((match = re.exec(src))) {
    let one = match[1] || '';
    one = applyReplace(one, replace);
    if (exclude.some((word) => one.includes(word))) continue;
    out.push(one);
    if (limit && out.length >= limit) break;
    // 零宽匹配保护：规则写错时不至于死循环
    if (re.lastIndex === match.index) re.lastIndex += 1;
  }
  return out;
}

export function extractOne(html, rule) {
  const values = extractAll(html, rule, { limit: 1 });
  return values[0] || '';
}

/** 兼容 `默认--...||首页--...` 的变体写法；返回去掉标签后的候选。 */
export function ruleVariants(rule) {
  return String(rule || '')
    .split('||')
    .map((one) => {
      const at = one.indexOf('--');
      return (at >= 0 ? one.slice(at + 2) : one).trim();
    })
    .filter(Boolean);
}

export function extractFirstVariant(html, rule, options) {
  for (const one of ruleVariants(rule)) {
    const got = extractAll(html, one, options);
    if (got.length) return got;
  }
  return [];
}

export function extractField(html, ...rules) {
  for (const rule of rules) {
    if (!rule) continue;
    for (const one of ruleVariants(rule)) {
      const got = extractOne(html, one);
      if (got) return cleanText(got);
    }
  }
  return '';
}

export function cleanText(value) {
  return stripHtml(value);
}

/** 从详情页的「年代：2026 地区：大陆 主演：甲/乙」里兜底取字段。 */
export function extractLabeledMeta(html, label, { limit = 100 } = {}) {
  const plain = stripHtml(html);
  const aliases = {
    年代: ['年代', '年份'],
    年份: ['年代', '年份'],
    地区: ['地区', '产地'],
    类型: ['类型', '类别'],
    演员: ['主演', '演员']
  };
  const names = aliases[label] || [label];
  const charPattern = (one) => String(one).replace(/\s+/g, '').split('').map(escapeRe).join('\\s*');
  const head = names.map(charPattern).join('|');
  if (label === '年代' || label === '年份') {
    const year = new RegExp(`(?:${head})(?:[：:]|\\s+)(\\d{4})`).exec(plain)?.[1];
    if (year) return year;
  }
  const labels = [
    '年代', '年份', '地区', '产地', '主演', '演员', '类型', '类别',
    '导演', '语言', '更新时间', '豆瓣', '简介', '剧情'
  ];
  const stop = labels.map(charPattern).join('|');
  const max = Math.max(1, Number(limit) || 100);
  const withStop = new RegExp(
    `(?:${head})(?:[：:]|\\s+)([\\s\\S]{1,${max}}?)(?=\\s*(?:${stop})(?:[：:]|\\s+))`
  );
  const withoutStop = new RegExp(`(?:${head})(?:[：:]|\\s+)([\\s\\S]{1,${max}})`);
  const got = (withStop.exec(plain) || withoutStop.exec(plain))?.[1] || '';
  return got.replace(/\s+/g, ' ').trim();
}

export function resolveUrl(base, value) {
  const raw = String(value || '').trim();
  if (!raw || /^(javascript|data):/i.test(raw)) return '';
  try {
    return new URL(raw, base || undefined).toString();
  } catch {
    return raw;
  }
}

export function parseHeaders(value) {
  const out = {};
  const text = String(value || '').trim();
  if (!text) return out;
  if (/^(MOBILE_UA|PC_UA)$/i.test(text)) {
    out['User-Agent'] = /^MOBILE_UA$/i.test(text)
      ? 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    return out;
  }
  // 采集规则只见过 `User-Agent$MOBILE_UA`，但保留多组以兼容用户自己加 Cookie
  for (const part of text.split(/[|#]/)) {
    const at = part.indexOf('$');
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const val = part.slice(at + 1).trim();
    if (!name || !val) continue;
    if (/^User-Agent$/i.test(name)) {
      out['User-Agent'] = /^MOBILE_UA$/i.test(val)
        ? 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
        : /^PC_UA$/i.test(val)
          ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
          : val;
    } else {
      out[name] = val;
    }
  }
  return out;
}

/** 解析 `电影$1#电视剧$2` 或 `电影&剧集` + `分类值: 1&2`。 */
export function parseClasses(rule = {}) {
  const rawNames = String(rule['分类'] || '').trim();
  if (!rawNames) return [];
  const rawValues = String(rule['分类值'] || '').trim();
  const names = rawNames.split(/[#&]/).map((one) => one.trim()).filter(Boolean);
  const values = rawValues ? rawValues.split(/[&#]/).map((one) => one.trim()).filter(Boolean) : [];
  const out = [];
  names.forEach((name, index) => {
    let label = name;
    let id = '';
    const at = name.indexOf('$');
    if (at >= 0) {
      label = name.slice(0, at).trim();
      id = name.slice(at + 1).trim();
    } else {
      id = values[index] || name;
    }
    if (!label || !id || label === '空') return;
    if (!out.some((one) => one.id === id)) out.push({ id, name: label });
  });
  return out;
}

/** 类型/地区/年份/排序 → makeHome.filters。只做首屏通用筛选，不硬猜每个分类的差异。 */
export function parseFilters(rule = {}) {
  const groups = [
    ['type', '类型', rule['筛选类型名称'] || rule['类型'], rule['筛选类型替换词'] || rule['类型值']],
    ['area', '地区', rule['筛选地区名称'] || rule['地区'], rule['筛选地区替换词'] || rule['地区值']],
    ['year', '年份', rule['筛选年份名称'] || rule['年份'], rule['筛选年份替换词'] || rule['年份值']],
    ['lang', '语言', rule['筛选语言名称'] || rule['语言'], rule['筛选语言替换词'] || rule['语言值']],
    ['by', '排序', rule['筛选排序名称'] || rule['排序'], rule['筛选排序替换词'] || rule['排序值']]
  ];
  const filters = [];
  for (const [id, name, rawNames, rawValues] of groups) {
    if (!rawNames) continue;
    const names = String(rawNames).split('&').map((one) => one.trim()).filter(Boolean);
    const values = String(rawValues || '').split('&').map((one) => one.trim());
    const items = names
      .map((label, index) => ({ id: values[index] && values[index] !== '*' ? values[index] : label, name: label }))
      .filter((one) => one.name && one.id && one.name !== '空');
    if (items.length) filters.push({ id, name, values: items });
  }
  return filters;
}

/** `分类url` / `搜索url` 的 {cateId} {catePg} {wd} 等变量。 */
export function fillTemplate(template, vars = {}) {
  let text = String(template || '').trim().replace(/;;[^]*$/, '');
  text = text.replace(/\{([a-zA-Z][\w-]*)\}/g, (all, key) => {
    if (vars[key] === undefined || vars[key] === null) return '';
    return encodeURIComponent(String(vars[key]));
  });
  return text;
}

export function buildCategoryUrl(rule = {}, { id = '', page = 1, filters = {} } = {}) {
  let template = rule['分类url'];
  const firstPage = /\[firstPage=([^\]]+)\]/i.exec(String(template || ''));
  if (firstPage && Number(page) === 1) template = firstPage[1];
  else template = String(template || '').replace(/\[firstPage=[^\]]+\]/gi, '');
  if (!template) return '';
  const start = Number(rule['起始页']) || 1;
  const by = filters.by || String(rule['排序值'] || '').split('&')[0] || '';
  return fillTemplate(template, {
    cateId: id,
    catePg: page || start,
    cstePg: page || start,
    pg: page || start,
    by,
    class: filters.class || filters.type || '',
    year: filters.year || '',
    area: filters.area || '',
    lang: filters.lang || '',
    letter: filters.letter || ''
  });
}

export function buildSearchUrl(rule = {}, { keyword = '', page = 1 } = {}) {
  const template = rule['搜索url'];
  if (!template) return '';
  const suffix = String(rule['搜索后缀'] || '');
  return (
    fillTemplate(template, {
      wd: keyword,
      word: keyword,
      key: keyword,
      pg: page,
      page,
      catePg: page,
      SearchPg: page,
      searchPg: page
    }) + suffix
  );
}


/**
 * 海阔「英文键」规则（电影港那类 jsoup 规则）→ 中文键规范。
 * 两套规则只是字段名不同，统一后再走同一套适配器；`_jsoup` 标记选择器模式。
 */
export function normalizeRule(raw = {}) {
  if (!raw || typeof raw !== 'object') return raw;
  if (raw['站名'] && (raw['数组'] || raw['分类url'])) {
    return { ...raw, _jsoup: Boolean(raw._jsoup) };
  }
  const out = { ...raw };
  // 海阔「中文键 jsoup」规则（规则名/分类链接/分类列表数组规则...）。
  if (raw['规则名'] || raw['分类链接'] || raw['分类列表数组规则']) {
    const zh = (from, to) => {
      if (raw[from] !== undefined && out[to] === undefined) out[to] = raw[from];
    };
    zh('规则名', '站名');
    zh('首页推荐链接', '主页url');
    zh('分类起始页码', '起始页');
    zh('是否开启获取首页数据', '首页');
    zh('网页编码格式', '编码');
    zh('首页列表数组规则', '首页容器');
    zh('首页片单列表数组规则', '首页数组');
    zh('分类链接', '分类url');
    zh('分类名称', '分类');
    zh('分类名称替换词', '分类值');
    zh('分类列表数组规则', '数组');
    zh('分类片单标题', '标题');
    zh('分类片单链接', '链接');
    zh('分类片单图片', '图片');
    zh('分类片单副标题', '副标题');
    zh('分类片单链接加前缀', '链接前缀');
    zh('分类片单链接加后缀', '链接后缀');
    zh('搜索链接', '搜索url');
    zh('搜索请求头参数', '搜索请求头');
    zh('搜索列表数组规则', '搜索数组');
    zh('搜索片单标题', '搜索标题');
    zh('搜索片单链接', '搜索链接');
    zh('搜索片单图片', '搜索图片');
    zh('搜索片单副标题', '搜索副标题');
    zh('搜索片单链接加前缀', '搜索前缀');
    zh('搜索片单链接加后缀', '搜索后缀');
    zh('线路列表数组规则', '线路数组');
    zh('线路标题', '线路标题');
    zh('播放列表数组规则', '播放数组');
    zh('选集列表数组规则', '播放列表');
    zh('选集标题', '播放标题');
    zh('选集链接', '播放链接');
    zh('选集链接加前缀', '播放前缀');
    zh('选集链接加后缀', '播放后缀');
    zh('POST请求数据', '搜索请求体');
    // 中文规则把筛选写在「筛选X名称/替换词」里，统一成 parseFilters 认识的字段。
    const filterMap = [
      ['筛选类型名称', '类型', '筛选类型替换词', '类型值'],
      ['筛选地区名称', '地区', '筛选地区替换词', '地区值'],
      ['筛选年份名称', '年份', '筛选年份替换词', '年份值'],
      ['筛选语言名称', '语言', '筛选语言替换词', '语言值'],
      ['筛选排序名称', '排序', '筛选排序替换词', '排序值']
    ];
    for (const [nameKey, nameTo, valueKey, valueTo] of filterMap) {
      if (raw[nameKey] && out[nameTo] === undefined) out[nameTo] = raw[nameKey];
      if (raw[valueKey] && out[valueTo] === undefined) out[valueTo] = raw[valueKey];
    }
    zh('是否反转选集序列', '倒序');
    zh('链接是否直接播放', '直接播放');
    zh('简介详情', '简介');
    zh('年代详情', '年份');
    zh('地区详情', '地区');
    zh('演员详情', '演员');
    zh('类型详情', '影片类型');
    if (raw['请求头参数'] && !out['请求头']) {
      out['请求头'] = /\$/.test(raw['请求头参数']) ? raw['请求头参数'] : `User-Agent$${raw['请求头参数']}`;
    }
    if (raw['搜索请求头参数'] && !out['搜索请求头']) {
      out['搜索请求头'] = /\$/.test(raw['搜索请求头参数'])
        ? raw['搜索请求头参数']
        : `User-Agent$${raw['搜索请求头参数']}`;
    }
    out._jsoup = true;
    if (out['首页'] === '否' || out['首页'] === '0') out['首页'] = '0';
    else if (out['首页'] === '是' || out['首页'] === '1') out['首页'] = '1';
    if (out['倒序'] === '是') out['倒序'] = '1';
    if (out['倒序'] === '否') out['倒序'] = '0';
    return out;
  }
  const copy = (from, to) => {
    if (raw[from] !== undefined && out[to] === undefined) out[to] = raw[from];
  };
  copy('title', '站名');
  copy('Coding_format', '编码');
  copy('firstpage', '起始页');
  copy('class_url', '分类url');
  copy('class_name', '分类');
  copy('class_value', '分类值');
  copy('cat_arr_rule', '数组');
  copy('cat_title', '标题');
  copy('cat_url', '链接');
  copy('cat_pic', '图片');
  copy('cat_subtitle', '副标题');
  copy('search_url', '搜索url');
  copy('sea_arr_rule', '搜索数组');
  copy('sea_title', '搜索标题');
  copy('sea_url', '搜索链接');
  copy('sea_pic', '搜索图片');
  copy('sea_subtitle', '搜索副标题');
  copy('sea_PtBody', '搜索请求体');
  copy('search_mode', '搜索模式');
  copy('tab_arr_rule', '线路数组');
  copy('tab_title', '线路标题');
  copy('list_arr_rule', '播放数组');
  copy('epi_arr_rule', '播放列表');
  copy('epi_title', '播放标题');
  copy('epi_url', '播放链接');
  copy('epi_reverse', '倒序');
  copy('play_prefix', '解析');
  copy('play_header', '播放请求头');
  copy('proj_plot', '简介');
  copy('proj_year', '年份');
  copy('proj_area', '地区');
  copy('proj_actor', '演员');
  copy('proj_cate', '影片类型');
  out._jsoup = Boolean(raw.cat_is_jsoup === '1' || raw.sea_is_jsoup === '1' || raw.proj_is_jsoup === '1' || raw._jsoup);
  if (raw.Headers && !out['请求头']) out['请求头'] = /\$/.test(raw.Headers) ? raw.Headers : `User-Agent$${raw.Headers}`;
  if (raw.SHeaders && !out['搜索请求头']) out['搜索请求头'] = raw.SHeaders;
  if (raw.cat_prefix && !out['链接前缀']) out['链接前缀'] = raw.cat_prefix;
  if (raw.cat_suffix && !out['链接后缀']) out['链接后缀'] = raw.cat_suffix;
  if (raw.search_prefix && !out['搜索前缀']) out['搜索前缀'] = raw.search_prefix;
  if (raw.search_suffix && !out['搜索后缀']) out['搜索后缀'] = raw.search_suffix;
  if (raw.epiurl_prefix && !out['播放前缀']) out['播放前缀'] = raw.epiurl_prefix;
  if (raw.epiurl_suffix && !out['播放后缀']) out['播放后缀'] = raw.epiurl_suffix;
  if (raw.force_play !== undefined && out['直接播放'] === undefined) out['直接播放'] = raw.force_play;
  return out;
}

/** jsoup 规则：`selector&&attr` 或 `scope&&selector`。 */
export function cssParts(rule) {
  const text = String(rule || '').trim();
  if (!text) return { selector: '', attr: '', scope: '', index: 0 };
  if (/^text$/i.test(text)) return { selector: '', attr: 'Text', scope: '', index: 0 };
  const parts = text.split('&&');
  const attrNames = /^(Text|text|Html|html|OuterHtml|outerHtml|src|href|alt|title|data-[\w-]+)$/;
  if (parts.length >= 2 && attrNames.test(parts[parts.length - 1].trim())) {
    const attr = parts[parts.length - 1].trim();
    const scope = parts.length >= 3 ? parts[0].trim() : '';
    const body = (parts.length >= 3 ? parts.slice(1, -1).join('&&') : parts[0]).trim();
    const at = /^(.*?)(?:,(\d+))?$/.exec(body);
    const selector = (at?.[1] || body).trim();
    const index = Number(at?.[2] || 0);
    return { selector, attr, scope, index };
  }
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
    const at = /^(.*?)(?:,(\d+))?$/.exec(parts[1].trim());
    return {
      selector: (at?.[1] || parts[1]).trim(),
      attr: '',
      scope: parts[0].trim(),
      index: Number(at?.[2] || 0)
    };
  }
  const at = /^(.*?)(?:,(\d+))?$/.exec(text);
  return { selector: (at?.[1] || text).trim(), attr: '', scope: '', index: Number(at?.[2] || 0) };
}

export function selectNodes(html, rule, { limit = 0 } = {}) {
  const { selector, attr, scope, index } = cssParts(rule);
  if (!selector && attr) {
    const $ = cheerio.load(String(html || ''), { decodeEntities: false });
    return [/^text$/i.test(attr) ? $.root().text().trim() : ''];
  }
  if (!selector) return [];
  const $ = cheerio.load(String(html || ''), { decodeEntities: false });
  let nodes = [];
  try {
    nodes = scope ? $(scope).find(selector).toArray() : $(selector).toArray();
    if (index > 0) nodes = nodes.slice(index - 1, index);
  } catch {
    return [];
  }
  const out = [];
  for (const node of nodes) {
    let value;
    if (!attr) value = $.html(node) || '';
    else if (/^text$/i.test(attr)) value = $(node).text().trim();
    else if (/^(html|innerHtml)$/i.test(attr)) value = $(node).html() || '';
    else if (/^outerHtml$/i.test(attr)) value = $.html(node) || '';
    else value = $(node).attr(attr) || '';
    out.push(value);
    if (limit && out.length >= limit) break;
  }
  return out;
}

export function selectOne(html, rule) {
  return selectNodes(html, rule, { limit: 1 })[0] || '';
}

export { parseLooseJson as parseJsonRuleText } from '../../core/json-loose.js';
