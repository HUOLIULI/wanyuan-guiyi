import iconv from 'iconv-lite';

/**
 * Legado searchUrl 的请求参数解析。
 *
 * Legado 允许把方法、请求体、请求头写进 searchUrl：
 *   https://a.com/search,{"method":"POST","body":"s={{key}}","charset":"utf-8"}
 * 也可以只写 URL。这里只解析参数，不执行模板；调用方负责替换 key/page。
 */

/** "url,{json}" → { url, method, body, headers, charset }。 */
export function parseSearchRequest(input = '') {
  const text = String(input || '').trim();
  let url = text;
  let opts = {};
  const brace = text.search(/,\s*\{/);
  const encodedBrace = text.search(/,\s*%7B/i);
  if (brace > 0 || encodedBrace > 0) {
    const at = brace > 0 ? brace : encodedBrace;
    url = text.slice(0, at).trim();
    let json = text.slice(text.indexOf('{', at) >= 0 ? text.indexOf('{', at) : at);
    if (encodedBrace > 0 && brace < 0) {
      try {
        json = decodeURIComponent(text.slice(at).replace(/^,\s*/, ''));
      } catch {
        json = '';
      }
    }
    try {
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === 'object') opts = parsed;
    } catch {
      // 选项写坏时退回普通 URL，至少不让整个源初始化失败。
      url = text;
    }
  }
  const headers = {};
  if (opts.headers && typeof opts.headers === 'object') {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (v != null && String(v) !== '') headers[String(k)] = String(v);
    }
  }
  return {
    url,
    method: String(opts.method || (opts.body ? 'POST' : 'GET')).toUpperCase(),
    body: opts.body == null ? '' : String(opts.body),
    headers,
    charset: String(opts.charset || '')
  };
}

/** 按源声明的 charset 编码搜索词；未知 charset 退回 UTF-8。 */
export function encodeSearchKeyword(keyword = '', charset = '') {
  const name = String(charset || '').toLowerCase();
  try {
    if (name && !/^utf-?8$/.test(name)) {
      return [...iconv.encode(String(keyword), name)]
        .map((b) => `%${b.toString(16).padStart(2, '0')}`)
        .join('');
    }
  } catch {
    /* 不认识的编码按 UTF-8 */
  }
  return encodeURIComponent(keyword);
}

/**
 * 把 key/page 填进 URL 与请求体。
 * body 里的中文要按表单编码，不能原样塞进 application/x-www-form-urlencoded。
 */
export function fillSearchRequest(request = {}, { keyword = '', page = 1 } = {}) {
  // 源声明 gbk 时，关键词也要按 gbk 编码；只 encodeURIComponent 会发 UTF-8，
  // 老站点收到后就是乱码，搜索自然 0 条。
  const encoded = encodeSearchKeyword(keyword, request.charset);
  const fill = (value) =>
    String(value || '')
      .replace(/\{\{?\s*(?:key|wd|word)\s*\}?\}/gi, () => encoded)
      .replace(/\{\{?\s*page\s*\}?\}/gi, () => String(page));
  return {
    ...request,
    url: fill(request.url),
    body: fill(request.body)
  };
}
