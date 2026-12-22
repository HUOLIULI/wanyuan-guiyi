/**
 * AI 造「采集规则 JSON」源。
 *
 * Legado 造源是结构探测 + bookSource 模板；采集规则是完全不同的方言，
 * 这里直接让模型看真实首页/详情页 HTML 产出一份中文 jsoup 规则，
 * 再用 probeEntry 真跑；只有列表和详情都能出东西才允许入库。
 */
import { HttpClient } from '../core/http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { analyzeList, detectSearchForm, guessSearchUrls } from './detect.js';
import { chatJsonResult, aiSettings } from './provider.js';
import { probeEntry } from '../repo/probe.js';
import { isJsonRule, normalizeRule, fillTemplate } from '../adapters/json-rule/rules.js';

const JSON_MAKE_PROMPT = `你是影视采集规则 JSON（海阔视界 / 香雅情一脉）生成器。只输出 JSON，不要 Markdown，不要解释。
只根据给出的真实 HTML 写规则，不要编造站点字段。输出中文 jsoup 规则，尽量包含：
规则名、主页url、首页列表数组规则、首页片单列表数组规则、首页片单标题、首页片单链接、首页片单图片、首页片单副标题、
线路列表数组规则、线路标题、播放列表数组规则、选集列表数组规则、选集标题、选集链接、选集链接加前缀、
搜索url、搜索数组、搜索标题、搜索链接、搜索图片。
规则写法：容器选择器&&片单选择器；字段选择器&&Text / selector&&href；根地址用主页url。
不确定的字段可以省略，但不能把字段写到明显不存在的节点上。`;

function unwrapSource(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.rule && typeof data.rule === 'object') return data.rule;
  if (data.source && typeof data.source === 'object') return data.source;
  return data;
}

function clip(text, max = 6000) {
  return String(text || '').slice(0, max);
}

function findDetailUrl(html, base) {
  const groups = analyzeList(html, base);
  return groups[0]?.sample?.url || '';
}


function searchTarget(template, keyword) {
  const normalized = String(template || '').replace(/\{\{/g, '{').replace(/\}\}/g, '}');
  let target = fillTemplate(normalized, { wd: keyword, key: keyword, word: keyword, searchPg: 1, page: 1 });
  if (!target || target === normalized) {
    target = normalized.replace(/\{\s*(?:key|wd|word)\s*\}/gi, encodeURIComponent(keyword));
  }
  return target;
}

/** 没显式给 searchUrl 时，先从表单拿，再试常见路径；找到能出列表的搜索页再交给模型。 */
async function discoverSearch(http, { base, homeHtml, keyword, logger }) {
  const form = detectSearchForm(homeHtml, base);
  const templates = form?.template ? [form.template] : guessSearchUrls(base);
  for (const template of templates.slice(0, 7)) {
    const target = searchTarget(template, keyword);
    if (!target) continue;
    try {
      const res = await http.get(target);
      if (analyzeList(res.text, res.url).length > 0) return { template, html: clip(res.text) };
    } catch (err) {
      logger?.warn?.('造规则时搜索路径取样失败', { target, error: err.message });
    }
  }
  return { template: '', html: '' };
}

export async function makeJsonRule({
  url,
  searchUrl = '',
  name = '',
  keyword = '测试',
  mediaType = 'video',
  config = {},
  guide = '',
  client = null,
  logger = null
} = {}) {
  if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少站点地址', 400);
  if (!aiSettings(config).enabled) {
    return { ok: false, source: null, report: { error: 'AI 未配置，无法生成采集规则 JSON' }, cause: 'source', reason: 'AI 未配置' };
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
      reason: `站点首页请求失败：${err.message}`
    };
  }
  const base = home.url || url;
  const homeHtml = clip(home.text);
  let detailHtml = '';
  let detailUrl = findDetailUrl(home.text, base);
  if (detailUrl) {
    try {
      const detail = await http.get(detailUrl);
      detailHtml = clip(detail.text);
    } catch (err) {
      logger?.warn?.('造规则时详情页取样失败', { url: detailUrl, error: err.message });
    }
  }

  let searchTemplate = String(searchUrl || '').trim();
  let searchHtml = '';
  if (searchTemplate) {
    try {
      const res = await http.get(searchTarget(searchTemplate, keyword));
      searchHtml = clip(res.text);
    } catch (err) {
      logger?.warn?.('造规则时搜索页取样失败', { error: err.message });
    }
  } else {
    const found = await discoverSearch(http, { base, homeHtml, keyword, logger });
    searchTemplate = found.template;
    searchHtml = found.html;
  }

  const attempts = [];
  let lastProbe = null;
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const payload = {
      url: base,
      name: name || '',
      keyword,
      searchUrl: searchTemplate || '',
      homeHtml,
      detailHtml,
      searchHtml,
      attempt,
      lastFailure: lastProbe
        ? {
            status: lastProbe.status,
            stage: lastProbe.stage,
            count: lastProbe.count,
            error: lastProbe.error || '',
            detail: lastProbe.detail || null
          }
        : null
    };
    let result;
    try {
      result = await chatJsonResult(
        [
          { role: 'system', content: `${JSON_MAKE_PROMPT}\n\n【内置技能：drpy-node-coder 硬约束】\n${String(guide || '').slice(0, 12_000)}` },
          {
            role: 'user',
            content: `请根据真实页面生成一份采集规则 JSON。只输出规则对象。输入：\n${JSON.stringify(payload)}\n`
          }
        ],
        { config }
      );
    } catch (err) {
      attempts.push({ attempt, ok: false, error: err.message });
      lastError = err.message;
      continue;
    }
    attempts.push({ attempt, ok: Boolean(result.data), error: result.error || '' });
    if (!result.data) {
      lastError = result.error || '模型没有返回合法 JSON';
      continue;
    }
    const candidate = normalizeRule(unwrapSource(result.data) || {});
    // 没有真实搜索样本时，不接受模型凭印象编的搜索地址，避免入库即 0 条。
    if (!searchTemplate) {
      delete candidate['搜索url'];
      delete candidate.searchUrl;
    }
    if (!isJsonRule(candidate)) {
      lastError = '模型返回的对象不是可识别的采集规则 JSON';
      continue;
    }
    const probe = await probeEntry(
      {
        id: `ai-json-${Date.now().toString(36)}`,
        name: name || candidate['站名'] || candidate['规则名'] || 'AI 采集规则',
        engine: 'json-rule',
        mediaType,
        raw: candidate,
        url: base
      },
      { config, keyword, deep: true, logger }
    );
    const detailOk = mediaType !== 'video' || (probe.detail?.lines || 0) > 0;
    if (['alive', 'slow'].includes(probe.status) && probe.count > 0 && detailOk) {
      return {
        ok: true,
        source: candidate,
        report: { baseUrl: base, detailUrl, attempts, probe },
        probe,
        cause: 'ok',
        reason: `采集规则 JSON 生成成功（第 ${attempt} 轮）`
      };
    }
    lastProbe = probe;
    lastError = probe.error || `验证未通过：${probe.status}/${probe.stage}`;
  }

  return {
    ok: false,
    source: null,
    report: { baseUrl: base, detailUrl, attempts, probe: lastProbe, error: lastError },
    probe: lastProbe,
    cause: 'source',
    reason: `采集规则 JSON 生成未通过：${lastError || '验证失败'}`
  };
}
