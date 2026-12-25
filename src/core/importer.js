/**
 * 「从一个远程地址把源拉进来」——v1 接口、订阅刷新、批量导入都走这里。
 *
 * 之所以单独抽出来：订阅是「同一个地址隔几小时再拉一次」，如果订阅自己写一套 fetch +
 * 判断 JSON/XML/js，两边的识别规则早晚会分叉，出现「手动导入能进、订阅拉不进来」这种鬼问题。
 */
import { AppError, ErrorCode } from './errors.js';
import { fetchText } from './safe-fetch.js';
import { ENGINE, expandXmlConfig } from './registry.js';
import { parseLooseJson } from './json-loose.js';

/** 地址猜引擎：.py 是 Python 源，.js 交给 detectEngine 看源码形态，其它交给内容判断。 */
export function guessEngineByUrl(u) {
  if (/\.py(\?|$)/i.test(u)) return ENGINE.PYTHON;
  if (/\.js(\?|$)/i.test(u)) return null;
  return null;
}

/**
 * 拉一个地址并入库。
 * @returns {{count:number, kind:'json'|'xml'|'script', sources:Array}}
 */
export async function importFromUrl({
  registry,
  gateway = null,
  catvod = null,
  url,
  name = '',
  headers = {},
  timeout = 20_000,
  dedupe = true,
  origin = '',
  // 显式局域网/本机场景（自建订阅、自建 TVBox 配置）需要透传；默认仍拦截内网地址。
  allowPrivate = false
}) {
  if (!url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url', 400);
  const res = await fetchText(url, { headers, timeout, allowPrivate: allowPrivate === true });
  const text = res.text;

  // 猫源：.md5 只有 32 字节校验值，本体是 302 到的一张「jpg」，进不了注册表，
  // 得交给猫源宿主下载、校验、起实例。放在 JSON 判断之前，免得把校验值当正文。
  if (/\.md5(\?|$)/i.test(url)) {
    if (!catvod) {
      throw new AppError(ErrorCode.BAD_REQUEST, '这个地址是猫源（.md5），但猫源宿主没启用', 400);
    }
    const host = await catvod.store.upsert({ url, name: name || undefined });
    await catvod.reload();
    return { count: 0, kind: 'catvod', sources: [], catvodHost: host.id, catvodSites: host.sites || 0 };
  }

  const isJson = /^\s*(?:\{|\[|\/\/|\/\*)/.test(text);
  // TVBox 的 XML 配置也是「一份配置展开成多个站点」，与 JSON 同等对待
  const isXml = !isJson && !!expandXmlConfig(text);

  if (isJson || isXml) {
    let payload = text;
    if (isJson) {
      payload = parseLooseJson(text);
      if (!payload) throw new AppError(ErrorCode.PARSE_ERROR, '远程 JSON 解析失败（含注释/尾逗号也无法修复）', 400);
    }
    const added = await registry.importPayload(payload, { origin: origin || url, dedupe });
    if (gateway) for (const item of added) await gateway.invalidate(item.id);
    return { count: added.length, kind: isJson ? 'json' : 'xml', sources: added };
  }

  const entry = await registry.register({
    name: name || undefined,
    engine: guessEngineByUrl(url),
    url,
    raw: text,
    origin: origin || url
  });
  if (gateway) await gateway.invalidate(entry.id);
  return { count: 1, kind: 'script', sources: [entry] };
}
