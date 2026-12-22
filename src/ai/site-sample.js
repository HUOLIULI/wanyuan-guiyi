/**
 * 站点样本采集：造源前先看真实首页、搜索页和详情页。
 *
 * 这里只负责「拿证据」，不负责生成代码；drpy / Python 两条造源链路
 * 共用同一套列表识别和搜索模板探测，避免两套规则各自漂移。
 */
import { resolveUrl } from '../core/text.js';
import { analyzeList, detectSearchForm, guessSearchUrls } from './detect.js';
import { parseSearchRequest, fillSearchRequest } from '../adapters/legado/search-request.js';

export function clip(text, max = 6_000) {
  return String(text || '').slice(0, max);
}

/** 去掉脚本/样式，保留结构；模型看 HTML 比看整页 JS 更省 token。 */
export function cleanHtml(html, max = 6_000) {
  return clip(
    String(html || '')
      .replace(/<script\b[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[\s\S]*?<\/style>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s{2,}/g, ' '),
    max
  );
}

function fillTemplate(template, keyword, page = 1) {
  const kw = encodeURIComponent(keyword);
  return String(template || '')
    .replace(/\*\*/g, kw)
    .replace(/\{\{?\s*(?:key|wd|word)\s*\}?\}/gi, kw)
    .replace(/\{\{?\s*(?:page|pg)\s*\}?\}/gi, String(page));
}

async function fetchTemplate(http, template, base, keyword) {
  const request = fillSearchRequest(parseSearchRequest(fillTemplate(template, keyword)), { keyword, page: 1 });
  const target = resolveUrl(base, request.url);
  const res = request.method === 'POST'
    ? await http.post(target, request.body, { headers: request.headers })
    : await http.get(target, { headers: request.headers });
  return { res, target, method: request.method };
}

/** 从首页表单、显式 searchUrl、常见路径里找一个真的能出列表的搜索入口。 */
export async function discover(http, { base, homeHtml, keyword, searchUrl = '', logger = null }) {
  const templates = [];
  const push = (value) => {
    const text = String(value || '').trim();
    if (text && !templates.includes(text)) templates.push(text);
  };
  push(searchUrl);
  const form = detectSearchForm(homeHtml, base);
  push(form?.template);
  for (const value of guessSearchUrls(base)) push(value);

  const attempts = [];
  const homeGroups = analyzeList(homeHtml, base);
  for (const template of templates.slice(0, 8)) {
    try {
      const { res, target, method } = await fetchTemplate(http, template, base, keyword);
      const groups = analyzeList(res.text, res.url);
      attempts.push({ template, target, method, groups: groups.length, sample: groups[0]?.sample?.title || '' });
      if (groups.length) return { template, html: res.text, pageUrl: res.url, group: groups[0], groups, attempts };
    } catch (err) {
      attempts.push({ template, error: err.message });
      logger?.warn?.('造源搜索样本失败', { template, error: err.message });
    }
  }

  // 没有搜索入口时，首页本身可能就是分类/列表页；允许用它做样本。
  if (homeGroups.length) {
    return { template: '', html: homeHtml, pageUrl: base, group: homeGroups[0], groups: homeGroups, attempts };
  }
  return { template: '', html: homeHtml, pageUrl: base, group: null, groups: [], attempts };
}

/** 造源自检口径：列表有内容、详情有线路/正文、播放能拿到地址。 */
export function probePass(report, { requirePlay = false } = {}) {
  const detail = report?.detail || {};
  const hasDetail = Number(detail.lines || 0) > 0 || Number(detail.chapters || 0) > 0 || Number(detail.contentLength || 0) > 0;
  // 影视脚本源必须真的拿到播放地址；只有正文（小说）不能算播放通过。
  const hasPlayable = requirePlay
    ? Boolean(detail.playUrl)
    : (Boolean(detail.playUrl) || Number(detail.contentLength || 0) > 0);
  return ['alive', 'slow'].includes(report?.status) && Number(report?.count || 0) > 0 && hasDetail && hasPlayable;
}
