/**
 * 技能引导的 drpy3 造源。
 *
 * 和 Legado 的结构探测不同，drpy 源是脚本：这里把真实首页/搜索/详情样本和
 * drpy-node-coder 的内置技能提示一起交给模型，产出 ESM 源，再用真实适配器
 * 跑首页/搜索/详情/播放。只有 L3 拿到内容才允许入库，避免“生成了代码”就报成功。
 */
import { HttpClient, hostLabel } from '../core/http.js';
import { resolveUrl } from '../core/text.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { analyzeList, detectSearchForm, guessSearchUrls } from './detect.js';
import { parseSearchRequest, fillSearchRequest } from '../adapters/legado/search-request.js';
import { aiSettings, chatJsonResult } from './provider.js';
import { probeEntry } from '../repo/probe.js';

export const DRPY_MAKE_PROMPT = `你是 drpy-node 源工程师。严格按内置技能工作：先判站点，再定建源路线，最后用真实链路验证。
只输出 JSON，不要 Markdown 代码围栏，不要解释。输出结构：
{"title":"源名称","host":"https://站点根地址","code":"完整 drpy3 ESM 源码","notes":"一句话说明验证到的结构"}

code 必须是可直接执行的完整 ESM，形如：
export default {
  meta: { title: '...', host: '...' },
  rule: {},
  async home() { ... return { class: [{ type_id: '1', type_name: '电影' }], list: [...] }; },
  async category(tid, pg) { ... return { list: [...], page: Number(pg), pagecount: 1 }; },
  async search(wd, quick, pg) { ... return { list: [...] }; },
  async detail(id) { ... return { list: [{ vod_id: id, vod_name: '...', vod_content: '...', vod_play_from: '线路', vod_play_url: '第1集$https://...' }] }; },
  async play(flag, id) { return { parse: 0, url: id }; }
};

硬约束：
- 只用沙箱已有的全局函数：await req(url, options) 发请求，pdfh(html, '选择器&&Text') / pdfa(html, '选择器&&href') 解析 HTML；不要写 ctx.req，不要引用不存在的库。
- 方法签名按 drpy3 适配器：home()、category(tid, pg)、search(wd, quick, pg)、detail(id)、play(flag, id)；不要自己加一层 ctx 参数。
- 列表项统一返回 { vod_id, vod_name, vod_pic, vod_remarks }；详情统一返回 { list: [ ... ] }；不要返回裸数组。
- 搜索词必须真的进入 URL 或请求体；分页参数必须使用传入的 pg。
- 详情页只返回列表项（没有 vod_play_url / vod_content）不算完成；必须进详情取到播放地址或正文。
- play 返回的 url 必须是真实直链或可交给壳子解析的地址；不能把 play.html 当播放地址。
- 不要编造选择器；所有选择器必须来自给定 HTML 样本。站点需要登录/验证码/纯 JS 渲染时，直接返回 {"blocked":"原因"}，不要硬写。`;

function clip(text, max = 6_000) {
  return String(text || '').slice(0, max);
}

/** 去掉脚本/样式，保留结构；模型看 HTML 比看整页 JS 更省 token。 */
function cleanHtml(html, max = 6_000) {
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

async function discover(http, { base, homeHtml, keyword, searchUrl = '', logger = null }) {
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
  let homeGroups = analyzeList(homeHtml, base);
  for (const template of templates.slice(0, 8)) {
    try {
      const { res, target, method } = await fetchTemplate(http, template, base, keyword);
      const groups = analyzeList(res.text, res.url);
      attempts.push({ template, target, method, groups: groups.length, sample: groups[0]?.sample?.title || '' });
      if (groups.length) return { template, html: res.text, pageUrl: res.url, group: groups[0], groups, attempts };
    } catch (err) {
      attempts.push({ template, error: err.message });
      logger?.warn?.('drpy 造源搜索样本失败', { template, error: err.message });
    }
  }

  // 没有搜索入口时，首页本身可能就是分类/列表页；允许用它做样本。
  if (homeGroups.length) {
    return { template: '', html: homeHtml, pageUrl: base, group: homeGroups[0], groups: homeGroups, attempts };
  }
  return { template: '', html: homeHtml, pageUrl: base, group: null, groups: [], attempts };
}

function parseCandidate(data, { name, base }) {
  if (!data || typeof data !== 'object') return null;
  if (data.blocked) return { blocked: String(data.blocked) };
  const code = String(data.code || '').trim();
  const title = String(data.title || name || hostLabel(base) || 'AI drpy 源').slice(0, 40);
  const host = String(data.host || base || '').trim();
  if (!code || !/export\s+default/.test(code)) return null;
  if (!/async\s+home\s*\(/.test(code) && !/home\s*[:(]/.test(code)) return null;
  return { code, title, host, notes: String(data.notes || '').slice(0, 300) };
}

function probePass(report) {
  const detail = report?.detail || {};
  const hasDetail = Number(detail.lines || 0) > 0 || Number(detail.chapters || 0) > 0 || Number(detail.contentLength || 0) > 0;
  const hasPlayable = Boolean(detail.playUrl) || Number(detail.contentLength || 0) > 0;
  return ['alive', 'slow'].includes(report?.status) && Number(report?.count || 0) > 0 && hasDetail && hasPlayable;
}

/**
 * @param {object} opts
 * @param {string} opts.url 站点首页或入口页
 * @param {string} [opts.searchUrl] 已知搜索模板
 * @param {string} [opts.guide] 内置技能提示（由 BuiltinSkills 注入）
 * @param {Function} [opts.chat] 测试注入
 * @param {Function} [opts.probe] 测试注入
 */
export async function makeDrpySource({
  url,
  searchUrl = '',
  name = '',
  mediaType = 'video',
  keyword = '测试',
  guide = '',
  config = {},
  logger = null,
  client = null,
  chat = chatJsonResult,
  probe = probeEntry
} = {}) {
  if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少站点地址', 400);
  if (!aiSettings(config).enabled) {
    return { ok: false, source: null, report: { error: 'AI 未配置，无法生成 drpy 源' }, cause: 'source', reason: 'AI 未配置' };
  }

  const http = client || new HttpClient({ timeout: 15_000, logger });
  let home;
  try {
    home = await http.get(url);
  } catch (err) {
    return {
      ok: false,
      source: null,
      report: { baseUrl: url, error: err.message, attempts: [] },
      cause: 'site',
      reason: `站点入口打不开：${err.message}`
    };
  }

  const base = home.url || url;
  const found = await discover(http, { base, homeHtml: home.text, keyword, searchUrl, logger });
  if (!found.group) {
    return {
      ok: false,
      source: null,
      report: { baseUrl: base, attempts: found.attempts, error: '没找到可用的列表/搜索结构' },
      cause: 'source',
      reason: '站点可达，但首页和搜索页都没有识别出列表结构；需要显式给 searchUrl 或换入口页'
    };
  }

  let detailHtml = '';
  let detailUrl = '';
  try {
    detailUrl = found.group.sample?.url || '';
    if (detailUrl) {
      const detail = await http.get(detailUrl);
      detailHtml = cleanHtml(detail.text, 6_500);
      detailUrl = detail.url || detailUrl;
    }
  } catch (err) {
    logger?.warn?.('drpy 造源详情样本失败', { detailUrl, error: err.message });
  }

  const payload = {
    url: base,
    requestedName: name || '',
    mediaType,
    keyword,
    searchTemplate: found.template,
    listHints: {
      listSelector: found.group.listSelector,
      nameSelector: found.group.nameSelector,
      urlSelector: found.group.urlSelector,
      coverSelector: found.group.coverSelector || '',
      sampleTitle: found.group.sample?.title || '',
      sampleUrl: found.group.sample?.url || '',
      count: found.group.count
    },
    searchSample: cleanHtml(found.html, 5_000),
    detailUrl,
    detailSample: detailHtml,
    attempts: found.attempts,
    lastFailure: null
  };

  const system = `${DRPY_MAKE_PROMPT}\n\n【内置技能：drpy-node-coder 硬约束】\n${clip(guide, 12_000)}\n\n【本项目 drpy3 运行时】本适配器按 home() / category(tid, pg) / search(wd, quick, pg) / detail(id) / play(flag, id) 调用，不传 ctx；技能文档里出现的 ctx.req / ctx.pdfh / ctx.pdfa 请一律换成全局 req / pdfh / pdfa。`;
  const attempts = [];
  let last = null;
  for (let round = 1; round <= 2; round += 1) {
    let result;
    try {
      result = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: `根据真实样本生成 drpy3 源。第 ${round} 轮，输入 JSON：\n${JSON.stringify(payload)}` }
        ],
        { config }
      );
    } catch (err) {
      attempts.push({ round, error: `模型调用失败：${err.message}` });
      return {
        ok: false,
        source: null,
        report: { baseUrl: base, attempts, error: err.message, skill: 'drpy-node-coder' },
        cause: 'source',
        reason: `模型调用失败：${err.message}`,
        skill: { id: 'drpy-node-coder', builtin: true }
      };
    }
    const raw = result?.data;
    if (!raw) {
      attempts.push({ round, error: result?.error || '模型未返回有效 JSON' });
      break;
    }
    if (raw.blocked) {
      return {
        ok: false,
        source: null,
        report: { baseUrl: base, attempts, blocked: raw.blocked, skill: 'drpy-node-coder' },
        cause: 'site',
        reason: `站点侧限制：${raw.blocked}`
      };
    }
    const candidate = parseCandidate(raw, { name, base });
    if (!candidate) {
      attempts.push({ round, error: '模型没有返回可执行的 drpy3 ESM 源' });
      payload.lastFailure = 'code 缺少 export default 或 home 方法';
      continue;
    }

    let report;
    try {
      report = await probe(
        {
          id: 'ai-drpy-preview',
          name: candidate.title,
          engine: 'drpy3',
          mediaType,
          host: candidate.host,
          raw: candidate.code
        },
        { config, keyword, deep: true, logger }
      );
    } catch (err) {
      report = { status: 'error', stage: 'probe', count: 0, error: `探活异常：${err.message}`, detail: null };
    }
    report = report || {};
    attempts.push({
      round,
      title: candidate.title,
      host: candidate.host,
      notes: candidate.notes,
      probe: {
        status: report.status,
        stage: report.stage,
        count: report.count,
        searchCount: report.searchCount,
        detail: report.detail,
        error: report.error
      }
    });
    last = { candidate, report };
    if (probePass(report)) {
      return {
        ok: true,
        source: candidate.code,
        report: {
          baseUrl: base,
          title: candidate.title,
          host: candidate.host,
          notes: candidate.notes,
          search: { template: found.template, page: found.pageUrl },
          list: payload.listHints,
          attempts,
          probe: report,
          skill: { id: 'drpy-node-coder', builtin: true }
        },
        cause: 'ok',
        reason: '',
        skill: { id: 'drpy-node-coder', builtin: true }
      };
    }
    payload.lastFailure = {
      status: report.status,
      stage: report.stage,
      error: report.error || '',
      count: report.count,
      detail: report.detail || null
    };
  }

  return {
    ok: false,
    source: last?.candidate?.code || null,
    report: {
      baseUrl: base,
      title: last?.candidate?.title || '',
      host: last?.candidate?.host || base,
      search: { template: found.template, page: found.pageUrl },
      list: payload.listHints,
      attempts,
      probe: last?.report || null,
      skill: { id: 'drpy-node-coder', builtin: true }
    },
    cause: 'source',
    reason: last
      ? `生成后没有通过 L3：${last.report?.stage || 'init'} ${last.report?.error || '列表/详情没有真实内容'}`
      : '模型没有产出可执行的 drpy3 源',
    skill: { id: 'drpy-node-coder', builtin: true }
  };
}
