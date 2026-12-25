import { resolveUrl } from '../core/text.js';
import { parseSearchRequest, fillSearchRequest } from '../adapters/legado/search-request.js';
/**
 * 造源：给一个站点地址，自动探测结构并产出一份可用的 Legado 书源，再自检验证。
 *
 * 流程：首页 → 找搜索入口（表单/常见路径）→ 列表结构 → 详情页 → 目录 → 正文
 *       → 生成 bookSource JSON → 用真实适配器跑一遍 search/detail/content
 */
import { HttpClient, hostLabel } from '../core/http.js';
import { createAdapter } from '../adapters/index.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { analyzeList, analyzeDetail, analyzeContent, detectSearchForm, guessSearchUrls } from './detect.js';

/**
 * @param {object} opts
 * @param {string} opts.url 站点首页或任意入口页
 * @param {string} [opts.searchUrl] 已知搜索地址模板（可含 {key} 或 {{key}}）
 * @param {string} [opts.name]
 * @param {string} [opts.keyword] 用于探测的关键词
 * @param {boolean} [opts.verify] 是否跑真实链路自检（默认 true）
 */
export async function generateSource({
  url,
  searchUrl = '',
  name = '',
  mediaType = 'novel',
  keyword = '测试',
  verify = true,
  client = null,
  logger = null,
  skills = null
} = {}) {
  if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少站点地址', 400);
  const http = client || new HttpClient({ timeout: 15_000, logger });

  // 1) 首页
  const home = await http.get(url);
  const baseUrl = home.url || url;
  const form = detectSearchForm(home.text, baseUrl);

  // 2) 找一个能出列表的搜索入口：显式指定 → 技能库学到的 → 页面表单 → 常见路径
  const learned = skills?.best?.({ kind: 'source', host: hostLabel(baseUrl) });
  const learnedTemplate =
    learned?.patch?.searchUrl && /\{\{?\s*(?:key|wd|word)\s*\}?\}/i.test(learned.patch.searchUrl)
      ? String(learned.patch.searchUrl).trim()
      : '';
  const templates = searchUrl ? [searchUrl] : [];
  if (learnedTemplate && !templates.includes(learnedTemplate)) templates.push(learnedTemplate);
  if (form && !templates.includes(form.template)) templates.push(form.template);
  const attempts = [];
  for (const extra of guessSearchUrls(baseUrl)) {
    if (!templates.includes(extra)) templates.push(extra);
  }

  let picked = null;
  for (const template of templates.slice(0, 8)) {
    const request = fillSearchRequest(parseSearchRequest(template), { keyword, page: 1 });
    const target = resolveUrl(baseUrl, request.url);
    try {
      const res = request.method === 'POST'
        ? await http.post(target, request.body, { headers: request.headers })
        : await http.get(target, { headers: request.headers });
      const groups = analyzeList(res.text, res.url).filter((g) => g.count >= 2 && g.sample?.title);
      attempts.push({ template, url: target, method: request.method, groups: groups.length, sample: groups[0]?.sample?.title || '' });
      if (groups.length) {
        picked = { template, res, group: groups[0], groups };
        break;
      }
    } catch (err) {
      attempts.push({ template, url: target, method: request.method, error: err.message });
    }
  }
  if (!picked) {
    throw new AppError(
      ErrorCode.PARSE_ERROR,
      `未找到可用的搜索/列表结构，请显式指定 searchUrl 或换一个入口页（已尝试 ${attempts.length} 个）`,
      422,
      { attempts }
    );
  }

  // 3) 详情 → 目录 → 正文
  let reportTocSource = '';
  const detailUrl = picked.group.sample.url;
  const detailRes = await http.get(detailUrl);
  const detail = analyzeDetail(detailRes.text, detailRes.url);

  let toc = detail.toc;
  // 详情页上常常还有「目录 / 全部章节」入口：正文页不在详情里时顺着它再探一层
  if (!toc?.sample?.url) {
    for (const candidate of tocCandidates(detailRes.text, detailRes.url)) {
      try {
        const res = await http.get(candidate);
        const next = analyzeDetail(res.text, res.url).toc;
        if (next?.sample?.url) {
          toc = next;
          reportTocSource = res.url;
          break;
        }
      } catch (err) {
        attempts.push({ toc: candidate, error: err.message });
      }
    }
  }
  let contentSelector = '';
  let contentSample = '';
  const chapterUrl = toc?.sample?.url;
  if (chapterUrl) {
    try {
      const chapterRes = await http.get(chapterUrl);
      const content = analyzeContent(chapterRes.text);
      if (content) {
        contentSelector = content.selector;
        contentSample = content.text.slice(0, 80);
      }
    } catch (err) {
      logger?.warn('正文探测失败', { err: err.message });
    }
  }

  const source = buildBookSource({
    baseUrl,
    name: name || detail.name || hostLabel(baseUrl),
    mediaType,
    searchTemplate: picked.template,
    list: picked.group,
    detail,
    toc,
    contentSelector,
    keyword
  });

  const report = {
    baseUrl,
    search: { template: picked.template, groups: picked.groups.length, sample: picked.group.sample },
    list: {
      listSelector: picked.group.listSelector,
      nameSelector: picked.group.nameSelector,
      urlSelector: picked.group.urlSelector,
      count: picked.group.count
    },
    detail: {
      url: detailRes.url,
      name: detail.name,
      author: detail.author,
      cover: Boolean(detail.cover),
      introLength: detail.intro.length
    },
    toc: toc ? { selector: toc.listSelector, count: toc.count, page: reportTocSource || detailRes.url } : null,
    content: contentSelector ? { selector: contentSelector, sample: contentSample } : null,
    attempts
  };

  if (verify) report.verify = await verifySource(source, { keyword, allowPrivate: client?.allowPrivate !== false });
  if (skills && (report.verify?.ok || !verify)) {
    report.skill = await skills.learn({
      kind: 'source',
      host: hostLabel(baseUrl),
      patch: { searchUrl: picked.template, ...pickRules(source) },
      ok: Boolean(report.verify?.ok ?? true),
      note: '造源自检通过',
      sourceId: source.bookSourceName
    });
  }
  return { source, report };
}

function buildBookSource({ baseUrl, name, mediaType, searchTemplate, list, detail, toc, contentSelector }) {
  const typeMap = { novel: 0, audio: 1, comic: 2, file: 3 };
  const rule = {
    bookSourceName: String(name || hostLabel(baseUrl)).slice(0, 40),
    bookSourceGroup: 'AI 生成',
    bookSourceType: typeMap[mediaType] ?? 0,
    bookSourceUrl: baseUrl,
    bookSourceComment: `万源归一自动生成 · ${new Date().toISOString().slice(0, 10)}`,
    enabled: true,
    header: '',
    searchUrl: searchTemplate,
    ruleSearch: {
      bookList: `@css:${list.listSelector}`,
      name: `${list.nameSelector}@text`,
      bookUrl: `${list.urlSelector}@href`,
      coverUrl: list.coverSelector ? `${list.coverSelector}@src` : '',
      author: '',
      kind: '',
      intro: '',
      lastChapter: ''
    },
    ruleExplore: {},
    ruleBookInfo: {
      name: bookInfoRule(detail, 'name'),
      author: bookInfoRule(detail, 'author'),
      intro: bookInfoRule(detail, 'intro'),
      coverUrl: bookInfoRule(detail, 'cover'),
      tocUrl: ''
    },
    ruleToc: {
      chapterList: toc ? `@css:${toc.listSelector}` : '',
      chapterName: toc ? toc.nameSelector : '',
      chapterUrl: toc ? toc.urlSelector : '',
      nextTocUrl: ''
    },
    ruleContent: {
      content: contentSelector ? `@css:${contentSelector}@html##<script[\\s\\S]*?</script>` : ''
    }
  };

  return rule;
}

const META_CANDIDATES = {
  name: ['og:novel:book_name', 'og:title', 'book:title'],
  author: ['og:novel:author', 'book:author'],
  intro: ['og:novel:description', 'description'],
  cover: ['og:image']
};

/** 详情字段规则：og meta 优先，其次用详情页 CSS 结构兜底。 */
function bookInfoRule(detail, field) {
  const metas = detail?.metas || {};
  const hit = (META_CANDIDATES[field] || []).find((key) => metas[key]);
  if (hit) {
    const attr = hit.startsWith('og:') ? 'property' : 'name';
    return `//meta[@${attr}="${hit}"]/@content`;
  }
  const sel = detail?.selectors?.[field];
  if (!sel) return '';
  if (field === 'cover') return `@css:${sel}@src`;
  return `@css:${sel}@text##\\s+## `;
}

function pickRules(source) {
  const out = {};
  for (const key of ['ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent']) {
    if (source?.[key] && Object.keys(source[key]).length) out[key] = source[key];
  }
  return out;
}

/** 用真实适配器跑一遍链路，判断生成的源是否可用。 */
export async function verifySource(raw, { keyword = '测试', allowPrivate = true } = {}) {
  const entry = {
    id: 'draft-verify',
    name: raw.bookSourceName || 'draft',
    engine: 'legado',
    mediaType: 'novel',
    raw
  };
  const adapter = createAdapter(entry, { logger: null, config: {}, allowPrivate });
  const steps = { search: 0, detail: 0, toc: 0, content: 0, error: '' };
  try {
    await adapter.init();
    const searched = await adapter.search({ keyword });
    steps.search = searched.items?.length || 0;
    if (!steps.search) return { ok: false, steps, reason: '搜索无结果' };

    const detail = await adapter.detail({ id: searched.items[0].id });
    steps.detail = detail.chapters?.length || detail.lines?.length || 0;
    steps.toc = detail.chapters?.length || 0;
    if (!steps.detail) return { ok: false, steps, reason: '详情/目录为空' };

    // 详情接口给的 chapters 可能是“顺手带的”，真正目录接口仍可能是坏的。
    // 单独打一次 toc，修复结果才算真通过，不能拿详情列表冒充目录。
    if (!steps.toc) {
      const toc = await adapter.toc({ id: searched.items[0].id, book: detail }).catch(() => null);
      steps.toc = toc?.chapters?.length || 0;
    }
    if (!steps.toc) return { ok: false, steps, reason: '目录接口为空' };

    if (detail.chapters?.[0]) {
      const content = await adapter.content({ id: detail.chapters[0].url });
      steps.content = (content.text || '').length;
    }
    if (!steps.content) return { ok: false, steps, reason: '正文为空' };
    return { ok: steps.search > 0 && steps.detail > 0 && steps.toc > 0 && steps.content > 0, steps };
  } catch (err) {
    steps.error = err.message;
    return { ok: false, steps, reason: err.message };
  } finally {
    try {
      await adapter.dispose?.();
    } catch {
      /* ignore */
    }
  }
}

/** 从详情页里找「目录/章节列表」入口，作为 toc 的二次探测目标。 */
export function tocCandidates(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]{0,60}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html)))) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, '').trim();
    const looksToc = /目录|章节|全部章|章节目录|查看目录/i.test(text) || /(list|mulu|chapters?|dir|index)\b/i.test(href);
    if (!looksToc) continue;
    if (/^(javascript:|#)/i.test(href)) continue;
    let url;
    try {
      url = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(url) || url === baseUrl) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= 5) break;
  }
  return out;
}



