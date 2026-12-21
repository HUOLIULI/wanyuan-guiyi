import crypto from 'node:crypto';

/** 文本与 HTML 处理小工具。 */

export function stripTags(html = '') {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 正文 HTML 清洗：去脚本、补全相对资源、统一图片懒加载属性。 */
export function sanitizeHtml(html = '', baseUrl = '') {
  let out = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/<img\b[^>]*>/gi, (tag) => {
    let src =
      attr(tag, 'data-src') || attr(tag, 'data-original') || attr(tag, 'data-lazy-src') || attr(tag, 'src') || '';
    if (!src || src.startsWith('data:')) return tag;
    src = resolveUrl(baseUrl, src);
    return `<img src="${escapeAttr(src)}" />`;
  });
  return out;
}

export function attr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? '').trim() : '';
}

export function escapeAttr(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function resolveUrl(baseUrl, href) {
  if (!href) return '';
  // 上游规则偶尔把 https:// 写成 https//（丢冒号）。直接 new URL 会把它当相对路径，
  // 拼成 https://hosthttps//... 这种坏封面。先补回协议再解析。
  let h = String(href).trim().replace(/^(https?):?\/\/?/i, '$1://');
  // 有的源规则把「补全前缀」写成了无条件拼接，产出 https://hosthttps//host/x.jpg。
  // 只修这种 host 后紧跟第二个协议的畸形串，正常 URL 不动。
  h = h.replace(/^(https?:\/\/[^/]+?)(https?):?\/\//i, '$2://');
  // javascript: 伪链接里偶尔真的夹着地址（onclick="read('…','https://…')"），能抽就抽
  if (/^javascript:/i.test(h)) {
    const m = /https?:\/\/[^\s'"()\\]+/i.exec(h);
    return m ? m[0] : h;
  }
  if (/^(data:|blob:)/i.test(h)) return h;
  try {
    return new URL(h, baseUrl || undefined).toString();
  } catch {
    return h;
  }
}

/** 从 HTML 中提取图片地址（用于漫画正文回退）。 */
export function extractImages(html = '', baseUrl = '') {
  const out = [];
  const re = /<img\b[^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const src =
      attr(tag, 'data-src') || attr(tag, 'data-original') || attr(tag, 'data-lazy-src') || attr(tag, 'src') || '';
    if (src && !src.startsWith('data:')) out.push(resolveUrl(baseUrl, src));
  }
  return [...new Set(out)];
}

export function firstNonEmpty(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return '';
}

export function truncate(s, n = 200) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n) + '…' : str;
}

export function toInt(v, fallback = 0) {
  const n = parseInt(String(v ?? '').replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

/** 解析 “第12章 标题” 之类的序号。 */
export function parseIndex(title = '') {
  const m = /第?\s*(\d+)\s*[章节回话集]/ .exec(title) || /^\s*(\d+)[.、\s]/.exec(title);
  return m ? Number(m[1]) : 0;
}

const MEDIA_EXT = /\.(?:m3u8|mp4|flv|mkv|mpd)(?:\?[^\s"'<>)）]*)?$/i;

/**
 * 从规则输出里认出「播放地址」而不是「文章正文」。
 *
 * 判定很保守：把候选 URL 从文本里摘掉之后，剩下的必须几乎没有字（< 80 字）。
 * 否则一篇提到 m3u8 的技术文章会被误判成视频。短剧订阅源的 ruleContent 通常就返回
 * 一行地址（或 `直链$https://...m3u8`），能稳稳命中。
 */
export function detectMediaUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const candidates = raw.match(/https?:\/\/[^\s"'<>()（）]+/gi) || [];
  if (!candidates.length) return '';
  const hit = candidates.find((u) => MEDIA_EXT.test(u));
  if (!hit) return '';
  let rest = raw;
  for (const u of candidates) rest = rest.replace(u, '');
  rest = stripTags(rest).replace(/[\s$#|,，。、:：]+/g, '');
  // 播放地址旁边最多只有「直链」「线路1」这种短标签；出现成句中文一定是正文
  const cn = (rest.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (rest.length > 40 || cn >= 8) return '';
  return hit;
}

/**
 * 站点常在标题后面挂营销尾巴（「一世富贵章节目录」「书名最新章节列表」）。
 * 只清明确的尾部套路词，不动书名本身，避免把真带「目录」二字标题改坏。
 */
export function cleanTitle(input) {
  return String(input || '')
    // 字体反爬站会把数字编码成一串零宽字符（U+200B/200C/200D/FEFF），
    // 标题在壳子里就成了「第　　章」这种看不见的空白。这里只去掉不可见字符，
    // 留下的「第/章」是真信息；具体数字靠站点 woff 映射，网关不猜。
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/\s*[_|｜-]\s*(?:笔趣阁|全文阅读|免费阅读|无弹窗).*$/g, '')
    .replace(/\s*(?:章节目录|最新章节列表|最新章节|全文阅读|免费阅读|无弹窗|TXT下载)\s*$/g, '')
    .trim();
}

// 图片地址里常见但读者根本不该看到的：站点 logo、图标、占位图、统计像素。
// 漫画源把整页 <img> 全抓下来时，前几张往往就是这些，壳子里显示成"第一章开头一张 logo"。
const JUNK_IMAGE = /(?:^|[/_.-])(?:logo|icon|favicon|avatar|placeholder|loading|spinner|spacer|blank|pixel|1x1|advert|ad-?banner)(?:[/_.-]|$)|\/ads?\/|\/advert/i;

/** 滤掉 logo/图标/占位/统计像素这类非正文图；全被滤光时保留原样，避免误杀。 */
export function filterImages(list = []) {
  const arr = (Array.isArray(list) ? list : []).map((u) => String(u || '').trim()).filter(Boolean);
  if (arr.length <= 1) return arr;
  const keep = arr.filter((u) => {
    if (/^(data|blob):/i.test(u)) return false;
    let path = u;
    try {
      path = new URL(u, 'http://x/').pathname;
    } catch {
      /* 相对地址就按原串判断 */
    }
    return !JUNK_IMAGE.test(path);
  });
  return keep.length ? keep : arr;
}

/**
 * HTML 转义：管理台拼卡片字符串时用，& < > " ' 五个都转。
 * 这里有多个入口曾经各写一份、转义字符还不一致，统一到这份。
 */
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** 搜索模板占位符替换：{{key}} / {{page}}，探活、自检、造源共用。 */
export function fillTemplate(template = '', keyword = '测试', page = 1) {
  return String(template)
    .replaceAll('{{key}}', encodeURIComponent(keyword))
    .replaceAll('{{page}}', String(page));
}


/** 搜索模板：同时兼容 Legado 的 {key}/{wd}/{word} 与双花括号写法。 */
export function fillSearchTemplate(template = '', keyword = '测试', page = 1) {
  const normalized = String(template || '')
    .replace(/\{\{?\s*(?:key|wd|word)\s*\}?\}/gi, '{{key}}')
    .replace(/\{\{?\s*page\s*\}?\}/gi, '{{page}}');
  return fillTemplate(normalized, keyword, page);
}

/** sha1 十六进制摘要：去重指纹、技能库键共用。 */
export function sha1(input = '') {
  return crypto.createHash('sha1').update(String(input)).digest('hex');
}
