/**
 * 可选的大模型通道（OpenAI 兼容 /chat/completions）。
 *
 * 设计原则：AI 只是增强，不是依赖。
 * 没配 apiKey 时全部能力仍可用（走结构启发式），配了则多做一层规则改写与解释。
 */
const DEFAULT_BASE = 'https://api.openai.com/v1';
const DEFAULT_MODEL = 'gpt-4o-mini';

export function aiSettings(config = {}) {
  const ai = config.ai || {};
  // 环境变量优先：临时 Key / 私有网关只放 .env（不入库、不进安装包），
  // 管理台保存的配置仍可作为长期默认值。
  const apiKey = process.env.WANYUAN_AI_KEY || ai.apiKey || '';
  const baseUrl = String(process.env.WANYUAN_AI_BASE || ai.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  return {
    enabled: Boolean(ai.enabled !== false && apiKey),
    apiKey,
    baseUrl,
    model: process.env.WANYUAN_AI_MODEL || ai.model || DEFAULT_MODEL,
    timeout: Number(ai.timeout) || 60_000,
    temperature: Number(ai.temperature ?? 0.2)
  };
}

/**
 * 让模型返回 JSON，并保留失败原因，供“测试连接”显示具体是哪一步出错。
 * 业务调用仍用 chatJson()，失败时拿 null 走本地规则兜底。
 * @returns {Promise<{data: object|null, status: number, error: string, ms: number}>}
 */
export async function chatJsonResult(messages, { config = {}, settings } = {}) {
  const cfg = settings || aiSettings(config);
  if (!cfg.enabled) return { data: null, status: 0, error: '未配置 API Key', ms: 0 };

  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeout);
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // 一些 OpenAI 兼容网关挂在 Cloudflare 后面，会按 TLS/UA 指纹拦 Node 默认请求；
        // 带上常规浏览器 UA 只影响网关准入，不改变请求体和鉴权。
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: cfg.temperature,
        response_format: { type: 'json_object' },
        messages
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      let body = '';
      try { body = String(await res.text()).replace(/\s+/g, ' ').slice(0, 180); } catch { /* 忽略读取失败 */ }
      return { data: null, status: res.status, error: `HTTP ${res.status}${body ? ` · ${body}` : ''}`, ms: elapsed() };
    }
    let payload = null;
    try { payload = await res.json(); } catch {
      return { data: null, status: res.status, error: '接口返回的不是 JSON', ms: elapsed() };
    }
    const text = payload?.choices?.[0]?.message?.content || '';
    if (!text) return { data: null, status: res.status, error: '模型没有返回内容', ms: elapsed() };
    const data = parseJsonLoose(text);
    if (!data) return { data: null, status: res.status, error: '模型返回的不是合法 JSON', ms: elapsed() };
    return { data, status: res.status, error: '', ms: elapsed() };
  } catch (err) {
    const cause = err?.cause;
    const detail = cause?.code || cause?.message || err?.message || '网络错误';
    const reason = err?.name === 'AbortError' ? `请求超时（${cfg.timeout}ms）` : `请求失败：${detail}`;
    return { data: null, status: 0, error: reason, ms: elapsed() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 让模型返回一段 JSON。失败（未配置 / 网络 / 解析）一律返回 null，由调用方降级。
 * @returns {Promise<object|null>}
 */
export async function chatJson(messages, { config = {}, settings } = {}) {
  return (await chatJsonResult(messages, { config, settings })).data;
}

export function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw);
  const body = fenced ? fenced[1] : raw;
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(body.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export const AI_SYSTEM_PROMPT = `你是 Legado 书源规则工程师。只输出 JSON，不要解释。
规则语法要点：
- bookList/chapterList 用 CSS 选择器，可加 @css: 前缀；字段规则可写 "a@text"、"a@href"、"img@src"。
- 支持 XPath（以 // 开头，取属性写 /@content）与 JSONPath（以 $. 开头）。
- "##正则##替换" 做清洗；":regex" 做提取。
- 不要编造站点字段，只根据给出的 HTML 片段推断；sampleHtml 是首页/失败页，searchSampleHtml 是搜索页。`;
