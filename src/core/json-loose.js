/**
 * 宽松 JSON：先按标准 JSON 解析，失败后只去掉 //、/* *\/ 注释和尾逗号。
 * 不引入 JSON5 依赖，也不执行任何表达式——采集规则里的注释只是注释。
 */
export function parseLooseJson(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const noComment = stripComments(src);
  const clean = sanitizeControlChars(noComment);
  for (const candidate of [noComment, noComment.replace(/,\s*([}\]])/g, '$1'), clean, clean.replace(/,\s*([}\]])/g, '$1')]) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* 继续试下一版 */
    }
  }
  return null;
}

/** JSON 字符串里不允许裸换行/制表符；上游配置常从网页复制，会带进来。 */
export function sanitizeControlChars(src) {
  let out = '';
  let quote = '';
  let escaped = false;
  for (const ch of String(src || '')) {
    if (quote) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = '';
        out += ch;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === '\n' || ch === '\r') continue;
        out += ch === '\t' ? '\\t' : ' ';
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    out += ch;
  }
  return out;
}

export function stripComments(src) {
  let out = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}
