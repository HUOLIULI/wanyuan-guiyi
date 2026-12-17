/**
 * 干跑：把载荷 / 地址 / 文本变成一列「卡片」，一个字节都不落盘。
 *
 * 三种载荷可以混着给：payload（已解析的结构）、urls（多个地址）、text（清单或整块内容）。
 * 地址用小的并发池拉，别让一百个请求同时打出去；单个失败只记错误，不中断整批。
 */
import { AppError, ErrorCode } from '../errors.js';
import { detectEngine, endpointKey, expandPayload, expandXmlConfig } from '../registry.js';
import { describe, knownEndpoints } from './classify.js';
import { parseSourceList } from './parse.js';

/** 干跑一份 JSON 载荷（书源数组 / TVBox 配置 / 单条书源 / XML 文本）。 */
export async function previewPayload(payload, { registry, origin = '' } = {}) {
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
async function previewUrl(url, { registry, name = '', headers = {}, timeout = 20_000 } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 wanyuan/0.6', ...headers },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) throw new AppError(ErrorCode.UPSTREAM_HTTP, `拉取失败：HTTP ${res.status}`, 502);
  const text = await res.text();
  const trimmed = text.trimStart();

  if (/^</.test(trimmed)) {
    const cfg = expandXmlConfig(text);
    if (cfg) return previewPayload(cfg, { registry, origin: url });
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      '拿到的是 HTML 页面而不是源文件。若是「阅读」的书源索引页，请去「源仓库」→ 添加上游，那边会分页爬取并入库',
      400
    );
  }
  if (/^[[{]/.test(trimmed)) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (err) {
      throw new AppError(ErrorCode.PARSE_ERROR, `远程 JSON 解析失败：${err.message}`, 400);
    }
    return previewPayload(payload, { registry, origin: url });
  }
  const card = previewSource(text, { name, origin: url, registry });
  card.entry = { ...card.entry, url };
  return [card];
}

/** 一段没有地址的内容：整份 JSON 或一段源码，按整块识别。 */
async function previewWhole(text, { registry, origin }) {
  const whole = String(text).trim();
  if (/^[[{]/.test(whole)) {
    return previewPayload(JSON.parse(whole), { registry, origin });
  }
  return [previewSource(whole, { registry, origin })];
}

/**
 * 批量干跑：payload / urls / text 三选一或混着给。
 * 返回 {items, errors, summary}，不落盘。
 */
export async function preview({ registry, payload, urls, text, origin = '', concurrency = 4 } = {}) {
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
          items.push(...(await previewUrl(task.url, { registry, name: task.name || '', headers: task.headers || {} })));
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
