/**
 * 干跑：把载荷 / 地址 / 文本变成一列「卡片」，一个字节都不落盘。
 *
 * 三种载荷可以混着给：payload（已解析的结构）、urls（多个地址）、text（清单或整块内容）。
 * 地址用小的并发池拉，别让一百个请求同时打出去；单个失败只记错误，不中断整批。
 */
import { AppError, ErrorCode } from '../errors.js';
import { fetchText } from '../safe-fetch.js';
import { assertPublicUrl } from '../http.js';
import { parseLooseJson } from '../json-loose.js';
import { detectEngine, endpointKey, expandPayload, expandXmlConfig } from '../registry.js';
import { describe, knownEndpoints } from './classify.js';
import { cmsPayloadShape, looksLikeCmsXml, siteFromCmsResponse, siteFromTvBoxSitePayload } from './cms.js';
import { parseSourceList } from './parse.js';

/** 把识别器产出的卡打上「这是制源生成、不是用户已有源」的标记（additive）。 */
function markGenerated(items, fromUrl) {
  const generatedAt = new Date().toISOString();
  for (const card of items) {
    card.generated = true;
    card.entry = { ...card.entry, by: 'ai', fromUrl, generatedAt };
  }
  return items;
}

const CMS_PAYLOAD_HINT =
  '这看起来是 CMS 采集回包，但缺少接口地址：请把完整接口 URL（例如 https://api.example.com/api.php/provide/vod?ac=list）作为 urls 传入，而不是只贴回包';

/** 干跑一份 JSON 载荷（书源数组 / TVBox 配置 / 单条书源 / XML 文本）。 */
export async function previewPayload(payload, { registry, origin = '' } = {}) {
  const shape = cmsPayloadShape(payload);
  if (shape?.isCms) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      shape.hasItems
        ? CMS_PAYLOAD_HINT
        : '像 CMS 回包，但 class/list 是空的：请用 ?ac=list 重试，或确认接口没有关闭',
      400
    );
  }

  const known = knownEndpoints(registry);
  const seen = new Map();
  const items = [];
  const expanded = await expandPayload(payload, { origin });
  if (!expanded.length) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      '没有解析出任何源：不认识这个结构（既不是书源数组，也不是 TVBox 配置）',
      400
    );
  }
  for (const entry of expanded) {
    const card = describe(entry, { known, seen, origin });
    if (card.endpoint && !card.duplicateOf) seen.set(card.endpoint, card.id);
    items.push(card);
  }
  return items;
}

/** 干跑一段源码（js / py）。 */
export function previewSource(text, { name = '', origin = '', registry } = {}) {
  const raw = String(text || '');
  if (!raw.trim()) throw new AppError(ErrorCode.BAD_REQUEST, '源码是空的', 400);
  const engine = detectEngine(raw, { name });
  return describe({ name, engine, raw, origin }, { known: knownEndpoints(registry), origin });
}

/** 拉一个地址并按内容类型分流成卡片。 */
async function previewUrl(url, {
  registry,
  name = '',
  headers = {},
  timeout = 20_000,
  fetchImpl,
  lookup
} = {}) {
  const res = await fetchText(url, {
    headers,
    timeout,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(lookup ? { lookup } : {})
  });
  const text = res.text;
  const finalUrl = res.url || url;
  const trimmed = text.trimStart();

  if (/^</.test(trimmed)) {
    // CMS 的 XML 回包不是 TVBox 配置；先认它，再走原来的 XML 配置解析。
    const site = siteFromCmsResponse({ url: finalUrl, text, name, headers });
    if (site) return markGenerated(await previewPayload({ sites: [site] }, { registry, origin: finalUrl }), finalUrl);
    if (looksLikeCmsXml(text)) {
      throw new AppError(
        ErrorCode.BAD_REQUEST,
        '像 CMS XML 回包，但没解析出可用条目：请用 ?ac=list 重试，或确认接口没有关闭',
        400
      );
    }
    const cfg = expandXmlConfig(text);
    if (cfg) return previewPayload(cfg, { registry, origin: finalUrl });
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      '拿到的是 HTML 页面而不是源文件。若是「阅读」的书源索引页，请去「源仓库」→ 添加上游，那边会分页爬取并入库',
      400
    );
  }
  if (/^(?:\{|\[|\/\/|\/\*)/.test(trimmed)) {
    const payload = parseLooseJson(text);
    if (!payload) throw new AppError(ErrorCode.PARSE_ERROR, '远程 JSON 解析失败（含注释/尾逗号也无法修复）', 400);

    // 裸 CMS 回包：从请求地址反推 api 基址，变成一条 tvbox-json 源。
    const site = siteFromCmsResponse({ url: finalUrl, text, name, headers });
    if (site) return markGenerated(await previewPayload({ sites: [site] }, { registry, origin: finalUrl }), finalUrl);
    const shape = cmsPayloadShape(payload);
    if (shape?.isCms) {
      throw new AppError(
        ErrorCode.BAD_REQUEST,
        shape.hasItems
          ? CMS_PAYLOAD_HINT
          : '像 CMS 回包，但 class/list 是空的：请用 ?ac=list 重试，或确认接口没有关闭',
        400
      );
    }

    // 单个 TVBox 站点 {api}：aggregate sites[] 仍走 expandPayload。
    const single = siteFromTvBoxSitePayload(payload, { url: finalUrl, headers });
    if (single) {
      // 顶层 URL 过了安全拉取，不代表 site.api 也是公网地址；先验再生成源。
      if (/^https?:\/\//i.test(single.api)) await assertPublicUrl(single.api, lookup ? { lookup } : undefined);
      return markGenerated(await previewPayload({ sites: [single] }, { registry, origin: finalUrl }), finalUrl);
    }

    return previewPayload(payload, { registry, origin: finalUrl });
  }
  const card = previewSource(text, { name, origin: finalUrl, registry });
  card.entry = { ...card.entry, url };
  return [card];
}

/** 一段没有地址的内容：整份 JSON 或一段源码，按整块识别。 */
async function previewWhole(text, { registry, origin }) {
  const whole = String(text).trim();
  if (/^(?:\{|\[|\/\/|\/\*)/.test(whole)) {
    const payload = parseLooseJson(whole);
    if (!payload) throw new AppError(ErrorCode.PARSE_ERROR, 'JSON 解析失败（含注释/尾逗号也无法修复）', 400);
    return previewPayload(payload, { registry, origin });
  }
  return [previewSource(whole, { registry, origin })];
}

/**
 * 批量干跑：payload / urls / text 三选一或混着给。
 * 返回 {items, errors, summary}，不落盘。
 */
export async function preview({
  registry,
  payload,
  urls,
  text,
  origin = '',
  concurrency = 4,
  fetchImpl,
  lookup
} = {}) {
  const items = [];
  const errors = [];

  if (payload !== undefined && payload !== null) {
    items.push(...(await previewPayload(payload, { registry, origin: origin || 'payload' })));
  }

  const tasks = [];
  if (Array.isArray(urls)) {
    for (const u of urls) {
      const one = typeof u === 'string' ? { url: u } : u || {};
      if (one.url) tasks.push(one);
    }
  }

  if (text) {
    const lines = parseSourceList(text);
    if (!lines.some((l) => l.url)) {
      try {
        items.push(...(await previewWhole(text, { registry, origin: origin || 'paste' })));
      } catch (err) {
        errors.push({ ref: String(text).trim().slice(0, 60), error: err.message });
      }
    } else {
      for (const row of lines) {
        if (row.url) tasks.push({ url: row.url, name: row.name });
        else if (row.text) {
          try {
            items.push(previewSource(row.text, { registry, origin: 'paste' }));
          } catch (err) {
            errors.push({ ref: row.text.slice(0, 60), error: err.message });
          }
        }
      }
    }
  }

  // 小并发池：游标推进，谁的活先干完谁接下一件
  let cursor = 0;
  const size = Math.max(1, Math.min(concurrency, tasks.length || 1));
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (cursor < tasks.length) {
        const task = tasks[cursor++];
        try {
          items.push(...(await previewUrl(task.url, {
            registry,
            name: task.name || '',
            headers: task.headers || {},
            fetchImpl,
            lookup
          })));
        } catch (err) {
          errors.push({ ref: task.url, error: err.message });
        }
      }
    })
  );

  return { items, errors, summary: summarize(items, errors) };
}

/** 汇总：给管理台一行「小说 32 / 漫画 2 / 影视 2，其中重复 5、有风险 3」。 */
export function summarize(items = [], errors = []) {
  const by = (field) => {
    const m = {};
    for (const it of items) m[it[field]] = (m[it[field]] || 0) + 1;
    return m;
  };
  return {
    total: items.length,
    byEngine: by('engineLabel'),
    byMedia: by('mediaType'),
    duplicates: items.filter((i) => i.duplicateOf).length,
    warned: items.filter((i) => i.warn.length).length,
    failed: errors.length
  };
}

export { endpointKey };
