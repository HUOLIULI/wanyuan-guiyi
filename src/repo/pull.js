/**
 * 上游拉取：把「一个地址」变成「一批候选源」。
 *
 * 支持的载体与注册表一致：
 *   - Legado 书源/订阅源导出（JSON 数组）
 *   - TVBox 配置（sites[]，包含 .js/.py 站点）
 *   - 单个 .js / .py 脚本
 * 解析口径复用 registry.expandPayload，保证仓库与手动导入不会出现两套识别规则。
 */
import { AppError, ErrorCode } from '../core/errors.js';
import { expandPayload, detectEngine, ENGINE } from '../core/registry.js';

const UA = 'Mozilla/5.0 (compatible; WanYuanRepo/1.0; +https://github.com/)';

export async function fetchUpstream(url, { headers = {}, timeout = 20_000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': UA, ...headers },
      redirect: 'follow',
      signal: controller.signal
    });
    if (!res.ok) {
      throw new AppError(ErrorCode.UPSTREAM_HTTP, `拉取上游失败：HTTP ${res.status} ${url}`, 502);
    }
    const text = await res.text();
    return {
      text,
      finalUrl: res.url || url,
      contentType: res.headers.get('content-type') || ''
    };
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new AppError(ErrorCode.UPSTREAM_TIMEOUT, `拉取上游超时（${timeout}ms）：${url}`, 504);
    }
    throw err instanceof AppError
      ? err
      : new AppError(ErrorCode.UPSTREAM_HTTP, `拉取上游失败：${err.message}`, 502);
  } finally {
    clearTimeout(timer);
  }
}

export function parseUpstreamBody(text) {
  const trimmed = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) throw new AppError(ErrorCode.PARSE_ERROR, '上游返回空内容', 502);

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return { type: 'json', payload: JSON.parse(trimmed) };
    } catch (err) {
      // 带注释/尾逗号的“伪 JSON”很常见，宽松再试一次
      const loosened = trimmed
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/,\s*([}\]])/g, '$1');
      try {
        return { type: 'json', payload: JSON.parse(loosened) };
      } catch {
        throw new AppError(ErrorCode.PARSE_ERROR, `上游 JSON 解析失败：${err.message}`, 502);
      }
    }
  }
  return { type: 'script', payload: trimmed };
}

/**
 * 「源仓库索引页」型上游（如 yck2026 的 /yuedu/shuyuan/index.html）。
 *
 * 索引页本身是 HTML 列表，每页 25 条，指向 /shuyuan/content/id/1234.html；
 * 真实书源在 /shuyuan/json/id/1234.json。这里只做「翻页 → 收 id → 拉 json → 展开」，
 * 不猜站点其它结构，失败了就按上游整体失败上报。
 */
export async function expandIndexUpstream(upstream, { fetchImpl = fetch, pages, max } = {}) {
  const index = new URL(upstream.url);
  // 索引页翻页上限 50，防止误配 pages=99999 把站点打穿
  const pageCount = Math.min(50, Math.max(1, Number(pages || upstream.pages) || 1));
  const limit = Math.min(500, Math.max(1, Number(max || upstream.max) || 20));
  const ids = [];

  for (let page = 1; page <= pageCount; page += 1) {
    const target = new URL(index.href);
    target.searchParams.set('page', String(page));
    const { text } = await fetchUpstream(target.href, {
      headers: upstream.headers,
      timeout: upstream.timeout,
      fetchImpl
    });
    for (const m of text.matchAll(/(?:content\/id\/|json\/id\/)(\d+)/g)) {
      if (!ids.includes(m[1])) ids.push(m[1]);
    }
    if (ids.length >= limit) break;
  }

  const dir = index.pathname.replace(/[^/]+$/, '');
  const picked = ids.slice(0, limit);
  const candidates = [];
  const failed = [];
  for (const id of picked) {
    const jsonUrl = `${index.origin}${dir}json/id/${id}.json`;
    try {
      const { text } = await fetchUpstream(jsonUrl, {
        headers: upstream.headers,
        timeout: upstream.timeout,
        fetchImpl
      });
      const { type, payload } = parseUpstreamBody(text);
      if (type !== 'json') throw new Error('不是 JSON');
      const list = await expandPayload(payload, { origin: jsonUrl });
      candidates.push(...list);
    } catch (err) {
      failed.push({ id, error: err.message });
    }
  }

  return { candidates, ids: picked, failed, type: 'index' };
}

/**
 * 拉取并展开成候选源。
 * @returns {Promise<{candidates: object[], raw: string, finalUrl: string, type: string}>}
 */
export async function pullUpstream(upstream, options = {}) {
  const isIndex = upstream.kind === 'index' || upstream.kind === 'yck' ||
    /\/shuyuan\/index\.html(?:$|[?#])/.test(String(upstream.url));
  if (isIndex) {
    const { candidates, ids, failed, type } = await expandIndexUpstream(upstream, options);
    return { candidates, raw: '', finalUrl: upstream.url, type, ids, failed };
  }

  const { text, finalUrl, contentType } = await fetchUpstream(upstream.url, {
    headers: upstream.headers,
    timeout: upstream.timeout,
    fetchImpl: options.fetchImpl
  });
  const { type, payload } = parseUpstreamBody(text);

  let candidates = [];
  if (type === 'json') {
    candidates = await expandPayload(payload, { origin: upstream.url });
  } else {
    const engine = upstream.engine || guessScriptEngine(text);
    candidates = [
      {
        name: upstream.name || guessNameFromUrl(finalUrl),
        engine,
        mediaType: upstream.mediaType,
        raw: text,
        origin: upstream.url
      }
    ];
  }

  // 过滤掉无法判定的条目（例如纯配置里的空 site）
  candidates = candidates.filter((c) => c && (c.raw !== undefined || c.url || c.file));
  return { candidates, raw: text, finalUrl, type, contentType };
}

export function guessScriptEngine(code) {
  try {
    return detectEngine(String(code).slice(0, 4000), {});
  } catch {
    return /^\s*(import|from)\s|def\s+\w+\s*\(/m.test(String(code)) ? ENGINE.PYTHON : ENGINE.DRPY2;
  }
}

export function guessNameFromUrl(url) {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(last).replace(/\.(js|py|json)$/i, '');
  } catch {
    return '上游源';
  }
}
