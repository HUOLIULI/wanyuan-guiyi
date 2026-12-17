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
  const apiKey = ai.apiKey || process.env.WANYUAN_AI_KEY || '';
  const baseUrl = String(ai.baseUrl || process.env.WANYUAN_AI_BASE || DEFAULT_BASE).replace(/\/+$/, '');
  return {
    enabled: Boolean(ai.enabled !== false && apiKey),
    apiKey,
    baseUrl,
    model: ai.model || process.env.WANYUAN_AI_MODEL || DEFAULT_MODEL,
    timeout: Number(ai.timeout) || 60_000,
    temperature: Number(ai.temperature ?? 0.2)
  };
}

/**
 * 让模型返回一段 JSON。失败（未配置 / 网络 / 解析）一律返回 null，由调用方降级。
 * @returns {Promise<object|null>}
 */
export async function chatJson(messages, { config = {}, settings } = {}) {
  const cfg = settings || aiSettings(config);
  if (!cfg.enabled) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeout);
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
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
    if (!res.ok) return null;
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || '';
    return parseJsonLoose(text);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
- 不要编造站点字段，只根据给出的 HTML 片段推断。`;
