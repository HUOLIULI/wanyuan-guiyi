/**
 * T4 / Python 造源。
 *
 * 产物是 TVBox / hipy BaseSpider 兼容的 Python 源，由项目自带的 python 适配器
 * 拉起并跑真实链路。和 drpy 造源共用站点样本采集，但运行协议不同：
 * homeContent / searchContent / detailContent / playerContent。
 */
import { HttpClient, hostLabel } from '../core/http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { aiSettings, chatJsonResult } from './provider.js';
import { probeEntry } from '../repo/probe.js';
import { cleanHtml, discover, probePass } from './site-sample.js';

export const PY_MAKE_PROMPT = `你是 T4 Python 源工程师。产物必须能被 TVBox / hipy BaseSpider 宿主直接加载，并对外提供 T4 接口。
只输出 JSON，不要 Markdown 代码围栏，不要解释。输出结构：
{"title":"源名称","host":"https://站点根地址","code":"完整 Python 源码","notes":"一句话说明验证到的结构"}

code 必须是可以直接执行的完整文件，形如：
from base.spider import Spider as BaseSpider
import json, re

class Spider(BaseSpider):
    def init(self, extend=''):
        self.base = 'https://...'
        self.headers = {'User-Agent': self.ua}

    def homeContent(self, filter):
        html = self.fetch(self.base + '/')
        items = []
        for href, name in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>([^<]+)</a>', html):
            items.append({'vod_id': href, 'vod_name': name.strip()})
        return {'class': [{'type_id': '1', 'type_name': '电影'}], 'list': items[:24]}

    def categoryContent(self, tid, pg, filter, extend):
        return {'list': [], 'page': int(pg), 'pagecount': 1}

    def searchContent(self, key, quick, pg='1'):
        html = self.fetch(self.base + '/search?wd=' + key)
        items = []
        for href, name in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>([^<]+)</a>', html):
            items.append({'vod_id': href, 'vod_name': name.strip()})
        return {'list': items}

    def detailContent(self, ids):
        url = ids[0] if isinstance(ids, list) else ids
        html = self.fetch(url)
        return {'list': [{'vod_id': url, 'vod_name': '片名', 'vod_content': '简介',
                          'vod_play_from': '线路', 'vod_play_url': '第1集$https://.../1.m3u8'}]}

    def playerContent(self, flag, id, vipFlags=None):
        return {'parse': 0, 'url': id}

硬约束：
- 只用 Python 标准库和宿主已提供的 self.fetch / self.regStr / self.cleanText；不要 import requests、bs4、lxml 等外部库。
- 方法签名固定：init(self, extend='')、homeContent(self, filter)、categoryContent(self, tid, pg, filter, extend)、searchContent(self, key, quick, pg='1')、detailContent(self, ids)、playerContent(self, flag, id, vipFlags=None)。
- vod_id 必须是能再次请求的绝对详情地址；搜索词和分页必须真的进入 URL 或请求参数。
- 列表项统一 {vod_id, vod_name, vod_pic, vod_remarks}；详情必须返回 {list:[...]}，并带 vod_play_from + vod_play_url。
- vod_play_url 用「集名$地址」，# 分集，$$$ 分线路；播放地址必须是真实直链或可交给壳子解析的地址。
- 不要编造选择器；所有正则 / 选择器必须来自给定 HTML 样本。
- 站点需要登录、验证码或纯 JS 渲染时，直接返回 {"blocked":"原因"}，不要硬写。`;

function parseCandidate(data, { name, base }) {
  if (!data || typeof data !== 'object') return null;
  if (data.blocked) return { blocked: String(data.blocked) };
  const code = String(data.code || '').trim();
  const title = String(data.title || name || hostLabel(base) || 'AI Python 源').slice(0, 40);
  const host = String(data.host || base || '').trim();
  if (!code || !/class\s+Spider\s*\(/.test(code)) return null;
  for (const method of ['searchContent', 'detailContent', 'playerContent']) {
    if (!new RegExp(`def\\s+${method}\\s*\\(`).test(code)) return null;
  }
  return { code, title, host, notes: String(data.notes || '').slice(0, 300) };
}

/**
 * @param {object} opts
 * @param {string} opts.url 站点首页或入口页
 * @param {string} [opts.searchUrl] 已知搜索模板
 * @param {Function} [opts.chat] 测试注入
 * @param {Function} [opts.probe] 测试注入
 */
export async function makePySource({
  url,
  searchUrl = '',
  name = '',
  keyword = '测试',
  config = {},
  logger = null,
  client = null,
  chat = chatJsonResult,
  probe = probeEntry
} = {}) {
  if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少站点地址', 400);
  if (!aiSettings(config).enabled) {
    return { ok: false, source: null, report: { error: 'AI 未配置，无法生成 Python 源' }, cause: 'source', reason: 'AI 未配置' };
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
    logger?.warn?.('Python 造源详情样本失败', { detailUrl, error: err.message });
  }

  const payload = {
    url: base,
    requestedName: name || '',
    mediaType: 'video',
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

  const system = `${PY_MAKE_PROMPT}\n\n【本项目 Python 运行时】源由 src/adapters/python/host.py 加载：可用 self.fetch、self.regStr、self.cleanText，方法参数按上面的固定签名；播放结果会被 T4 出口统一转换。`;
  const attempts = [];
  let last = null;
  for (let round = 1; round <= 2; round += 1) {
    let result;
    try {
      result = await chat(
        [
          { role: 'system', content: system },
          { role: 'user', content: `根据真实样本生成 T4 Python 源。第 ${round} 轮，输入 JSON：\n${JSON.stringify(payload)}` }
        ],
        { config }
      );
    } catch (err) {
      attempts.push({ round, error: `模型调用失败：${err.message}` });
      return {
        ok: false,
        source: null,
        report: { baseUrl: base, attempts, error: err.message },
        cause: 'source',
        reason: `模型调用失败：${err.message}`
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
        report: { baseUrl: base, attempts, blocked: raw.blocked },
        cause: 'site',
        reason: `站点侧限制：${raw.blocked}`
      };
    }
    const candidate = parseCandidate(raw, { name, base });
    if (!candidate) {
      attempts.push({ round, error: '模型没有返回可执行的 Python BaseSpider 源' });
      payload.lastFailure = 'code 缺少 class Spider(...) 或 searchContent / detailContent / playerContent';
      continue;
    }

    let report;
    try {
      report = await probe(
        {
          id: 'ai-py-preview',
          name: candidate.title,
          engine: 'tvbox-py',
          mediaType: 'video',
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
    if (probePass(report, { requirePlay: true })) {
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
          runtime: 'python'
        },
        cause: 'ok',
        reason: '',
        runtime: 'python',
        engine: 'tvbox-py'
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
      runtime: 'python'
    },
    cause: 'source',
    reason: last
      ? `生成后没有通过 L3：${last.report?.stage || 'init'} ${last.report?.error || '列表/详情没有真实内容'}`
      : '模型没有产出可执行的 Python 源',
    runtime: 'python',
    engine: 'tvbox-py'
  };
}

