/**
 * Legado 适配器的纯规则辅助：URL 模板、分页地址、链接选项、听书音频提取。
 * 不持有适配器状态，方便单测和复用。
 */
import { resolveUrl as baseResolveUrl } from '../../core/text.js';

/** 预热用的分类词：跳过「全部 / 最新 / 完本」这种搜不出东西的泛词。 */
const GENERIC_CLASS = /^(全部|最新|最近更新|完本|完结|全本|排行|推荐)$/;

export function pickRecKeyword(classes = []) {
  const hit = (classes || []).find((c) => c?.name && !GENERIC_CLASS.test(String(c.name).trim()));
  return hit?.name || '';
}

/**
 * Legado 的链接可以带调用参数：`https://x/1.html,{"webView":true}`（也见到 URL 编码成 `,%7B...%7D`）。
 * 这些参数是给壳子用的，请求时必须剥掉，否则会把整个尾巴当成路径。
 */
const AUTH_WALL = /登录信息已失效|账号信息异常|免登录访问次数已达上限|请登录后(?:刷新|阅读)|请重新登录/;

/** 源站把「请登录」当正文返回时，不能当成功章节交给阅读器。 */
export function isLoginWallText(text) {
  const t = String(text || '').trim();
  return t.length > 0 && t.length < 400 && AUTH_WALL.test(t);
}

/**
 * 聚合类书源（大灰狼 / 阅读神评一类）把「书、章」压进 data URL：
 * `data:;base64,<payload>,{"type":"qingtian"}`。这不是可 GET 的地址，
 * 而是把状态直接交给规则里的脚本；再去 HTTP 只会挂到超时。
 */
export function parseDataState(url) {
  const m = /^data:;base64,([A-Za-z0-9+/=]+)/.exec(String(url || '').trim());
  if (!m) return null;
  try {
    const text = Buffer.from(m[1], 'base64').toString('utf8');
    return { payload: m[1], text, state: JSON.parse(text) };
  } catch {
    return null;
  }
}

const PSEUDO_HREF = /^\s*(?:javascript:|#|void\(|about:)/i;

/** 目录里的导航项常写成 javascript:history.go(-1)，不能当章节地址交给壳子。 */
export function isPseudoHref(href) {
  return PSEUDO_HREF.test(String(href || ''));
}

export function stripUrlOptions(href) {
  if (!href) return '';
  let text = String(href).trim();
  const raw = text.search(/,\s*\{/);
  if (raw > 0) return text.slice(0, raw).trim();
  const enc = text.search(/,\s*%7B/i);
  if (enc > 0) return text.slice(0, enc).trim();
  // 整段被编码的情况：https://x/1.html%2C%7B%22webView%22%3Atrue%7D
  const full = /%2C%7B.*$/i.exec(text);
  if (full) return text.slice(0, full.index).trim();
  return text;
}

/**
 * 从听书源的章节页里挑出真正的音频地址。听书源给地址的方式比书源野得多：
 *
 *  1. 章节地址本身就是音频（电台合集这类源 ruleContent 直接空着，章节 url 就是 mp3）
 *  2. ruleContent 是一段 JS，返回的整串就是一个直链（B 站 DASH 音轨没有后缀）
 *  3. 页面里放 `<audio src>` / `<source src>`，或者正文里夹着 m3u8 / m4s
 *
 * 任一条命中就返回；都没有返回空串，交给上层按普通正文处理。
 */
export function pickAudioUrl({ text = '', html = '', pageUrl = '', hasRule = false } = {}) {
  const MEDIA_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|wma|ape|m3u8|m4s|mp4)(?:[?#]|$)/i;

  // ① 章节地址即音频：没有正文规则时尤其常见，这时候连页面都不用解析
  if (!hasRule && pageUrl && MEDIA_EXT.test(pageUrl)) return pageUrl;

  const flat = String(text || '').trim();

  // ② 整串只有一个地址：规则已经算好了，别再拿正则去猜
  if (flat && !/\s/.test(flat)) {
    const head = flat.startsWith('//') ? `https:${flat}` : flat;
    if (/^https?:\/\/[^\s]+$/i.test(head)) return head;
  }

  // ③ 正文 / HTML 里的媒体直链（挑第一段像样的）
  const scan = `${flat} ${html}`;
  const direct = /(https?:\/\/[^\s"'<>]+?\.(?:mp3|m4a|aac|ogg|oga|opus|flac|wav|wma|ape|m3u8|m4s)(?:\?[^\s"'<>]*)?)/i.exec(scan);
  if (direct) return direct[1];

  // ④ HTML 播放器标签
  const tag = /<(?:audio|source)\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(String(html || ''));
  if (tag) return tag[1];

  return '';
}

export function resolveUrl(base, href) {
  return baseResolveUrl(base, stripUrlOptions(href));
}

/**
 * Legado 的「URL 模板」：`https://api.x.com/pagelist?bvid={$.data.bvid}`。
 * 花括号里是规则（多数是 JSONPath），要在**当前这一页**求值后替换进去。
 * 单花括号是 URL 模板，双花括号 `{{page}}` 是搜索占位符，不能一起吃掉。
 * 求值失败就删掉该段——留着一个字面 `{$.x}` 拼出来的地址必然是 404。
 */
/**
 * 只有「URL 模板」才该走 fillUrlTemplate。
 * `@js:` / `<js>` 里的 `{}` 是代码，不是占位符；当成模板会把整段 JS 截断。
 */
export function shouldFillUrlTemplate(text) {
  const raw = String(text || '').trim();
  if (!raw.includes('{')) return false;
  return !/^(?:@js\s*[:：]|<js>)/i.test(raw);
}

export async function fillUrlTemplate(engine, text, content, baseUrl) {
  let s = String(text || '');
  if (!s.includes('{')) return s;
  const hits = [];
  const re = /(?<!\{)\{([^{}]*[$.@][^{}]*)\}(?!\})/g;
  let m;
  while ((m = re.exec(s))) hits.push([m[0], m[1]]);
  for (const [whole, rule] of hits) {
    let v = '';
    try {
      v = await engine.getString(rule.trim(), content, baseUrl);
    } catch {
      v = '';
    }
    s = s.split(whole).join(String(v ?? '').trim());
  }
  return s;
}

/**
 * 把分类页地址改到第 N 页。模板里没写 `{{page}}` 的源全靠这个函数，
 * 所以顺序要按「可信度」来，改错了会把用户丢进另一个分类：
 *   1. query 里的页码参数（`?page=1` / `?pageno=1` / `?pg=1`）——最明确
 *   2. 路径里的 `_1` / `-1` 前缀数字（`index_1.html`、`click-1/`）——很常见
 *   3. 其余一律不动，交给调用方用 `?page=N` 试探（纯数字路径段可能是分类 id，
 *      直接替换会把「玄幻第 2 页」变成「都市第 1 页」）
 */
export function withPageSegment(rawUrl, pageNo) {
  try {
    const u = new URL(rawUrl);
    for (const key of ['page', 'pageno', 'pageNo', 'pageNum', 'pg', 'p']) {
      if (u.searchParams.has(key)) {
        u.searchParams.set(key, String(pageNo));
        return u.toString();
      }
    }
    const m = u.pathname.match(/^(.*?)([_-])(\d+)(\/?)(\.s?html?)?$/);
    if (m) {
      u.pathname = `${m[1]}${m[2]}${pageNo}${m[4]}${m[5] || ''}`;
      return u.toString();
    }
    return '';
  } catch {
    return '';
  }
}

/** 完全看不出页码写在哪时，按最通行的 `?page=N` 猜一次。 */
export function guessPageUrl(rawUrl, pageNo) {
  try {
    const u = new URL(rawUrl);
    u.searchParams.set('page', String(pageNo));
    return u.toString();
  } catch {
    return '';
  }
}
