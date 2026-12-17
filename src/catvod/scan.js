/**
 * 猫源站点表兜底：从 bundle 源码里静态捞出站点清单。
 *
 * 少数 bundle 的 `/config` 依赖 App 注入的 server 装饰（数据库、弹幕配置之类），
 * 脱离 App 直接 500。但站点清单本身是写死在代码里的：
 *     { meta:{key:"guazi",name:"\u6708\u4F6C\u{1F349}\u74DC\u5B50\u5F71\u89C6"}, init... }
 * 所以接口挂了也能把站点名和 key 抠出来，`/spider/<key>/3/*` 照常可用。
 */
import fs from 'node:fs/promises';

const META_RE = /meta:\s*\{\s*key:\s*"([^"]+)"\s*,\s*name:\s*"((?:[^"\\]|\\.)*)"/g;

export async function scanSitesFromBundle(file, { hostId = '', hostName = '', mediaType = 'video' } = {}) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const seen = new Set();
  const out = [];
  let m;
  META_RE.lastIndex = 0;
  while ((m = META_RE.exec(text))) {
    const key = m[1];
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      configKey: `nodejs_${key}`,
      name: unescapeJs(m[2]) || key,
      type: 3,
      api: `/spider/${key}/3`,
      mediaType,
      searchable: true,
      quickSearch: true,
      filterable: true,
      indexs: 1,
      ext: '',
      group: '',
      hostId,
      hostName,
      fromScan: true
    });
  }
  return out;
}

/** JS 字符串里的转义（含 `\u{1F349}` 这种码点写法）还原成可读文本。 */
export function unescapeJs(input = '') {
  return String(input)
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return '';
      }
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\n/g, ' ')
    .replace(/\\t/g, ' ')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}
