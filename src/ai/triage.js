/**
 * 故障归因：先判断「站点是不是好的」，再决定要不要动规则。
 *
 * 结论只有三种：
 *   site    站点侧坏的（打不开、404/5xx、空白页、站内搜索整站失效）——只报告，不重建。
 *   source  站点正常但我们的规则取不到东西（选择器失配、JS 规则报错、搜索地址错）——触发修源。
 *   unknown 证据不足（超时、网络抖动、需要登录），保守不动，报告里写清楚。
 */
import { HttpClient, resolveUrl } from '../core/http.js';
import { parseSearchRequest, fillSearchRequest } from '../adapters/legado/search-request.js';
import { analyzeList, detectSearchForm, guessSearchUrls } from './detect.js';

export const Cause = {
  SITE: 'site',
  SOURCE: 'source',
  UNKNOWN: 'unknown'
};

/** 从 fetch 的错误链里挖出底层网络错误码（ECONNREFUSED 之类），判断是不是站点根本连不上。 */
export function networkCode(err) {
  const seen = new Set();
  let cur = err;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const code = cur.code || cur.cause?.code || cur.errno;
    if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return code;
    cur = cur.cause;
  }
  return '';
}

const SITE_DOWN_MARKERS = [
  /站点已(关闭|停用|关停)/,
  /网站已(关闭|停止|停用)/,
  /域名(出售|过期|已到期)/,
  /该站(点)?(已)?(停止|关闭)/,
  /(维护|升级)中[，,。\s]*请(稍后|稍候)/,
  /Under\s+Maintenance/i,
  /domain\s+(is\s+)?for\s+sale/i
];

/** 页面里像「目录链接」的锚点数：用来判断站点有没有正常吐出内容。 */
export function countContentAnchors(html = '') {
  const anchors = String(html).match(/<a\b[^>]*>((?:(?!<\/a>)[\s\S]){0,200}?)<\/a>/gi) || [];
  let useful = 0;
  for (const a of anchors) {
    const text = a.replace(/<[^>]+>/g, '').trim();
    if (text.length >= 2) useful += 1;
  }
  return useful;
}

export function looksLikeEmptyPage(html = '') {
  const text = String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/gi, ' ').replace(/\s+/g, ' ').trim();
  // 小页面（只有搜索框+两条书名的首页）也可能很短，所以再看链接数
  return text.length < 30 && countContentAnchors(html) < 2;
}

/**
 * @param {object} opts
 * @param {object} opts.entry 源条目（含 raw）
 * @param {object} opts.probe diagnoseSource 的结果（至少带 failing / stage / sample）
 * @param {string} [opts.keyword]
 * @returns {Promise<{cause:string,confidence:string,note:string,evidence:Array,failing:Array}>}
 */
export async function triageFailure({ entry, probe = {}, failing = null, keyword = '测试', config = {}, client = null, logger = null } = {}) {
  const raw = entry?.raw || {};
  const caps = probe.caps || {};
  const bad = failing || probe.failing || [];
  const engine = String(entry?.engine || raw.engine || '');
  const evidence = [];
  const http = client || new HttpClient({ timeout: Number(config.probeTimeout) || 12_000, logger });
  const add = (check, verdict, detail) => evidence.push({ check, verdict, detail: String(detail ?? '').slice(0, 240) });
  // 给 AI 修源留一份真实首页 DOM；没有它，模型只能猜选择器，补丁质量很差。
  let homeHtml = '';
  let detailHtml = '';
  let searchHtml = '';
  const close = (cause, note, ev, failingList, extra = {}) => {
    const out = finish(cause, note, ev, failingList);
    if (homeHtml) out.htmlSample = homeHtml;
    if (detailHtml) out.detailHtml = detailHtml;
    if (searchHtml) out.searchHtml = searchHtml;
    return Object.assign(out, extra);
  };

  const baseUrl = raw.bookSourceUrl || raw.rssSourceUrl || entry?.url || entry?.file || '';
  if (!baseUrl) {
    return close(Cause.UNKNOWN, '源里没有站点地址，无从判断', evidence, bad);
  }

  // 1) 站点本身能不能打开
  let home = null;
  try {
    home = await http.get(baseUrl);
    homeHtml = String(home.text || '').slice(0, 4000);
    const len = String(home.text || '').length;
    add('home.http', 'ok', `${home.status} · ${len} 字节`);
    if (!home.ok) return close(Cause.SITE, `站点首页返回 ${home.status}`, evidence, bad);
    if (len < 200) return close(Cause.SITE, '站点首页内容过少，疑似空壳/被墙/已关站', evidence, bad);
    const marker = SITE_DOWN_MARKERS.find((re) => re.test(home.text));
    if (marker) return close(Cause.SITE, `站点首页出现关站/维护字样（${marker.source}）`, evidence, bad);
    if (looksLikeEmptyPage(home.text)) return close(Cause.SITE, '站点首页没有可读内容', evidence, bad);
  } catch (err) {
    const net = networkCode(err);
    add('home.http', 'error', `${net || err.code || ''} ${err.message}`);
    // 连接被拒/DNS 失败/上游 5xx 都会走到这里（客户端已重试过），都属于站点侧
    if (err.code === 'UPSTREAM_HTTP' || err.code === 'UPSTREAM_TIMEOUT') {
      const note = err.code === 'UPSTREAM_TIMEOUT' ? `站点响应超时：${err.message}` : `站点打不开：${err.message}`;
      return close(err.code === 'UPSTREAM_TIMEOUT' ? Cause.UNKNOWN : Cause.SITE, note, evidence, bad);
    }
    const msg = `${net} ${err.message || ''}`;
    if (/ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ECONNRESET|ETIMEDOUT|CERT|certificate|getaddrinfo/i.test(msg)) {
      return close(Cause.SITE, `站点不可达：${msg}`, evidence, bad);
    }
    // 超时/被限速这类，站点可能只是慢
    return close(Cause.UNKNOWN, `站点首页请求失败：${msg}`, evidence, bad);
  }

  // 2) 搜索坏点：站内搜索是否还能出结果
  if (bad.includes('search') || bad.includes('init')) {
    const verdict = await checkSearch({ http, raw, baseUrl, home, keyword, add, logger });
    if (verdict?.html) searchHtml = verdict.html;
    if (verdict) return close(verdict.cause, verdict.note, evidence, bad, verdict.searchUrl ? { searchUrl: verdict.searchUrl } : {});
  }

  // 3) 详情/目录/正文坏点：详情页是不是真页面
  if (bad.some((x) => ['detail', 'toc', 'content', 'play'].includes(x))) {
    const sampleId = probe.sample?.[0]?.id || probe.detail?.id || '';
    if (!sampleId) {
      add('detail.sample', 'missing', '没有可用的详情页样本');
      return close(Cause.UNKNOWN, '没有样本页，无法判断是站点还是规则的问题', evidence, bad);
    }
    const verdict = await checkDetail({ http, sampleId, add, probe });
    if (verdict?.html) detailHtml = verdict.html;
    if (verdict) return close(verdict.cause, verdict.note, evidence, bad);
  }

  // 4) 站点正常但没有命中任何具体判断：看 JS 报错
  const errText = `${probe.error || ''} ${probe.detail?.error || ''}`;
  if (/JS 规则执行失败|RULE_ERROR/.test(errText)) {
    return close(Cause.SOURCE, '站点正常，坏在 JS 规则本身', evidence, bad);
  }
  if (/超时/.test(errText)) {
    return close(Cause.UNKNOWN, '站点响应过慢导致超时，暂不动规则', evidence, bad);
  }
  return close(Cause.SOURCE, '站点可正常访问，判定为规则失配', evidence, bad);
}

/** 搜索路径迁移时，用首页表单和常见路径找新的列表入口。 */
async function discoverSearch({ http, home, baseUrl, word, skip = '', add }) {
  const templates = [];
  const form = detectSearchForm(home.text, baseUrl);
  if (form?.template) {
    // 首页表单可能是 POST：只拿 action 去 GET 会得到空页，必须连 body 一起试。
    const withBody = form.method === 'POST' && form.param
      ? `${form.template},${JSON.stringify({ method: 'POST', body: `${form.param}={{key}}` })}`
      : form.template;
    templates.push(withBody);
  }
  templates.push(...guessSearchUrls(baseUrl));
  const seen = new Set();
  for (const template of templates) {
    if (!template || template === skip || seen.has(template)) continue;
    seen.add(template);
    const request = fillSearchRequest(parseSearchRequest(template), { keyword: word, page: 1 });
    const target = resolveUrl(baseUrl, request.url);
    if (!target) continue;
    try {
      const res = request.method === 'POST'
        ? await http.post(target, request.body, { headers: request.headers })
        : await http.get(target, { headers: request.headers });
      const groups = analyzeList(res.text, res.url).filter((g) => g.count >= 2 && g.sample?.title);
      add('search.fallback', groups.length ? 'list' : 'no-list', `${target} · ${request.method} · 结构 ${groups.length}`);
      if (groups.length) return { html: String(res.text || '').slice(0, 4000), searchUrl: template };
    } catch {
      /* 试下一个常见入口 */
    }
  }
  return '';
}

/** 站内搜索体检：用「首页上真实存在的一本书」去搜，能搜到就说明站点没问题。 */
async function checkSearch({ http, raw, baseUrl, home, keyword, add, logger }) {
  const template = String(raw.searchUrl || '').trim();
  if (!template) {
    // 源里根本没配搜索：站点列表能出东西，就归为源侧（需要补搜索/改发现入口）
    const groups = analyzeList(home.text, baseUrl).filter((g) => g.count >= 2);
    add('search.template', 'missing', '源未配置 searchUrl');
    if (groups.length) return { cause: Cause.SOURCE, note: '站点首页有列表结构，但源没配搜索，属于源侧问题' };
    return { cause: Cause.UNKNOWN, note: '源没配搜索，首页也没有可识别的列表' };
  }

  // 优先用首页上真实存在的标题当关键词，避免「测试」这种词本来就没结果
  const homeGroups = analyzeList(home.text, baseUrl).filter((g) => g.count >= 2 && g.sample?.title);
  const probeWords = [];
  if (homeGroups[0]?.sample?.title) probeWords.push(homeGroups[0].sample.title.slice(0, 12));
  if (keyword && !probeWords.includes(keyword)) probeWords.push(keyword);

  for (const word of probeWords) {
    const request = fillSearchRequest(parseSearchRequest(template), { keyword: word, page: 1 });
    const target = resolveUrl(baseUrl, request.url);
    try {
      const res = request.method === 'POST'
        ? await http.post(target, request.body, { headers: request.headers })
        : await http.get(target, { headers: request.headers });
      const groups = analyzeList(res.text, res.url).filter((g) => g.count >= 2 && g.sample?.title);
      const anchors = countContentAnchors(res.text);
      add('search.page', groups.length ? 'list' : 'no-list', `${word} → ${res.status} · 结构 ${groups.length} · 锚点 ${anchors}`);
      if (groups.length) {
        return { cause: Cause.SOURCE, note: `站点搜索「${word}」能返回结果，是源规则取不到`, html: String(res.text || '').slice(0, 4000), searchUrl: template };
      }
      if (!res.ok) {
        if (res.status === 404 || res.status === 410) {
          // 老源写死的搜索路径可能已迁移；先试试首页表单和常见路径。
          // 找到能出列表的新入口就交回修源，而不是直接判站点死刑。
          const found = await discoverSearch({ http, home, baseUrl, word, skip: template, add });
          if (found) {
            return { cause: Cause.SOURCE, note: `原搜索路径返回 ${res.status}，但新入口能出结果，属于源规则失配`, html: found.html, searchUrl: found.searchUrl };
          }
          return { cause: Cause.SITE, note: `站点搜索路径返回 ${res.status}，接口已不存在` };
        }
        return { cause: Cause.SITE, note: `站点搜索返回 ${res.status}` };
      }
      if (!groups.length) {
        // 旧搜索地址可能被 302 到首页/空壳，HTTP 仍是 200；用首页表单和常见路径再找一次。
        const found = await discoverSearch({ http, home, baseUrl, word, skip: template, add });
        if (found) {
          return { cause: Cause.SOURCE, note: '原搜索地址能打开但没有列表，新入口能出结果，属于源规则失配', html: found.html, searchUrl: found.searchUrl };
        }
      }
      if (looksLikeEmptyPage(res.text)) return { cause: Cause.SITE, note: '站点搜索页几乎是空白页' };
      if (/没有找到|无结果|未找到|暂无(相关|内容)|no\s+results?/i.test(res.text)) {
        return { cause: Cause.SITE, note: `站内搜索对「${word}」也查不到任何结果，搜索功能疑似失效` };
      }
      // 页面有内容但没有任何列表结构：可能是 JS 渲染，源侧也无能为力
      if (anchors < 3) {
        return { cause: Cause.SITE, note: '站点搜索页没有可用列表（疑似前端渲染/接口失效）' };
      }
    } catch (err) {
      add('search.page', 'error', `${word} → ${err.message}`);
      if (/ENOTFOUND|ECONNREFUSED|CERT/i.test(`${networkCode(err)} ${err.message}`)) return { cause: Cause.SITE, note: '搜索域名不可达' };
    }
  }
  return { cause: Cause.UNKNOWN, note: '搜索页能打开但没有可判定的列表结构' };
}

async function checkDetail({ http, sampleId, add, probe }) {
  try {
    const res = await http.get(sampleId);
    const anchors = countContentAnchors(res.text);
    const chapterish = (String(res.text).match(/第\s*[0-9零一二三四五六七八九十百千]+\s*[章节回卷集]/g) || []).length;
    add('detail.page', res.ok ? 'ok' : 'http-error', `${res.status} · 锚点 ${anchors} · 章节标题 ${chapterish}`);
    const html = String(res.text || '').slice(0, 4000);
    if (!res.ok) {
      if ([404, 410].includes(res.status)) return { cause: Cause.SITE, note: `详情页返回 ${res.status}，内容已下架或路径变更` };
      return { cause: Cause.SITE, note: `详情页返回 ${res.status}` };
    }
    if (looksLikeEmptyPage(res.text)) return { cause: Cause.SITE, note: '详情页是空白页' };
    if (anchors >= 3 || chapterish >= 2) return { cause: Cause.SOURCE, note: '详情页内容正常，是规则没取到章节', html };
    if (probe.detail?.error) return { cause: Cause.SOURCE, note: `详情页正常，规则执行报错：${probe.detail.error.slice(0, 80)}`, html };
    return { cause: Cause.UNKNOWN, note: '详情页能打开但没有章节特征，可能是 JS 渲染站', html };
  } catch (err) {
    add('detail.page', 'error', err.message);
    if (/ENOTFOUND|ECONNREFUSED|CERT/i.test(`${networkCode(err)} ${err.message}`)) return { cause: Cause.SITE, note: '详情域名不可达' };
    return { cause: Cause.UNKNOWN, note: `详情页请求失败：${err.message}` };
  }
}


function finish(cause, note, evidence, failing) {
  const confidence = cause === Cause.UNKNOWN ? 'low' : evidence.some((e) => e.verdict === 'error') ? 'medium' : 'high';
  return { cause, confidence, note, evidence, failing: [...failing] };
}
