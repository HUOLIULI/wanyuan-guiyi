/**
 * 文本解析：把用户粘进来的「一段东西」拆成可处理的条目。
 *
 * 只做切分，不判断引擎——那种事交给 registry.detectEngine 与 classify。
 * 关键取舍：一段没有地址的文本不按行拆。整份 JSON 配置和一段多行 JS
 * 都是「一整块」，按行拆会把它们切成二十个碎片。
 */
import { expandXmlConfig } from '../registry.js';

export { expandXmlConfig };

/** 一行是不是地址清单里的条目。 */
const URL_LINE = /^(.*?)[\s,，|]+(https?:\/\/\S+)$/i;
const BARE_URL = /^(https?:\/\/\S+)$/i;

/**
 * 把「一行一个地址」的清单拆成 [{name, url}]。
 * 支持 `名称 地址`、`名称, 地址`、纯地址、`#` 与 `//` 注释。
 * 不是地址的行原样放进 `text`，交给上层按内容判断。
 */
export function parseSourceList(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = URL_LINE.exec(line) || BARE_URL.exec(line);
    if (!m) {
      out.push({ name: '', url: '', text: line });
      continue;
    }
    const url = m[2] || m[1];
    const name = m[2] ? m[1].trim() : '';
    out.push({ name, url: url.trim() });
  }
  return out;
}

/** 这段文本里有没有地址行。没有就说明是「一整块内容」。 */
export function looksLikeUrlList(text) {
  return parseSourceList(text).some((r) => r.url);
}
