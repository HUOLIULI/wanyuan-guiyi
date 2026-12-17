/** 请求头归一化：所有源引擎共用一份，避免 raw.header / source.headers 两套口径。 */

/** JSON 字符串、对象、空值都收成一个普通对象；非 JSON 字符串当空处理。 */
export function headerObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || v === null || v === '') continue;
      out[k] = String(v);
    }
    return out;
  }
  if (typeof value !== 'string') return {};
  try {
    return headerObject(JSON.parse(value));
  } catch {
    return {};
  }
}

/** 后者覆盖前者；Cookie / cookie 视为同一个名字，统一落成 Cookie。 */
export function mergeHeaders(...parts) {
  const out = {};
  const set = (name, value) => {
    if (value === undefined || value === null || value === '') return;
    if (/^cookie$/i.test(name)) {
      out.Cookie = String(value);
      delete out.cookie;
      return;
    }
    out[name] = String(value);
  };
  for (const part of parts) {
    for (const [name, value] of Object.entries(headerObject(part))) set(name, value);
  }
  return out;
}
