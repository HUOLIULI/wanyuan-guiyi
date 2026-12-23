/**
 * 制源 v1：把「已知接口形态」认成 TVBox site 对象。
 *
 * 只做内存识别，不发请求、不执行对方返回内容：
 *   - 裸苹果 CMS 回包（JSON 的 class[] + list[]，或 XML 的 <class>/<list>）
 *   - 单个 TVBox 站点对象 { api, name, type, ... }
 *
 * 这里是 preview 的输入适配层，不是新引擎：识别结果最终仍交给
 * entryFromTvBoxSite() 生成现有的 tvbox-json 注册项。
 */
import { parseLooseJson } from '../json-loose.js';

/** URL 里属于「这次请求动作」的参数，拼进源地址会导致分类/搜索串味。 */
const ACTION_PARAMS = new Set(['ac', 'wd', 'pg', 'p', 't', 'ids', 'limit', 'page', 'pagesize']);

/** 这些地址是播放清单，不是 CMS 接口；误判会把 T4 源指到一个 m3u8。 */
const NON_API_EXT = /\.(?:m3u8|m3u|txt|md5)(?:$|[?#])/i;

/**
 * 把用户贴的接口地址归一成稳定的站点基址。
 *
 * 只删动作参数，保留 token/key/site 这类固定参数；query 排序保证同一接口
 * 的不同参数顺序得到同一个去重签名。
 *
 * @param {string} input
 * @returns {string} http(s) 基址；不是 http(s) 或解析失败返回空串
 */
export function normalizeCmsApi(input) {
  const raw = String(input || '').trim();
  if (!/^https?:\/\//i.test(raw)) return '';
  let u;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (!/^https?:$/.test(u.protocol)) return '';
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (ACTION_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key);
  }
  u.searchParams.sort();
  u.pathname = u.pathname.replace(/\/+$/, '') || '/';
  return u.href.replace(/\/$/, '') || u.origin;
}

/**
 * JSON 回包是不是 CMS 形状。
 * @returns {{isCms:boolean, hasItems:boolean}|null}
 */
export function cmsPayloadShape(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.class) || !Array.isArray(payload.list)) return null;
  const hasClass = payload.class.some(
    (row) => row && typeof row === 'object' && ('type_id' in row || 'type_name' in row)
  );
  const hasList = payload.list.some(
    (row) => row && typeof row === 'object' && ('vod_id' in row || 'vod_name' in row)
  );
  return { isCms: true, hasItems: hasClass || hasList };
}

/** XML 回包是不是 CMS 形状（只有结构判断，不解析 XML）。 */
export function looksLikeCmsXml(text) {
  const t = String(text || '');
  return /<class[\s>]/i.test(t) && /<list[\s>]/i.test(t) && /<(?:ty|video)[\s>]/i.test(t);
}

/** host 去掉 www.，再拼路径末两段；例如 api.example.com/provide/vod。 */
export function defaultCmsName(api) {
  try {
    const u = new URL(api);
    const host = u.hostname.replace(/^www\./i, '');
    const segs = u.pathname.split('/').filter(Boolean);
    return host + (segs.length ? `/${segs.slice(-2).join('/')}` : '');
  } catch {
    return 'CMS 采集源';
  }
}

/**
 * 裸 CMS 回包 → TVBox site。
 *
 * 必须同时满足：URL 是 http(s) 且不是播放清单；回包是 class/list 形状且至少
 * 一条带 type_ 前缀或 vod_ 前缀的字段。空回包返回 null，让上层给「用 ?ac=list 重试」的可行动错误。
 *
 * @param {{url:string,text:string,name?:string,headers?:object}} input
 * @returns {object|null}
 */
export function siteFromCmsResponse({ url, text, name = '', headers = {} } = {}) {
  const api = normalizeCmsApi(url);
  if (!api || NON_API_EXT.test(api)) return null;

  let hasItems = false;
  const payload = parseLooseJson(text);
  if (payload) {
    const shape = cmsPayloadShape(payload);
    hasItems = Boolean(shape?.hasItems);
  } else if (looksLikeCmsXml(text)) {
    hasItems = true;
  }
  if (!hasItems) return null;

  return {
    name: String(name || defaultCmsName(api)).trim() || 'CMS 采集源',
    api,
    type: 0,
    searchable: 1,
    header: { ...(headers || {}) },
    by: 'ai',
    fromUrl: String(url || api),
    generatedAt: new Date().toISOString()
  };
}

/**
 * 单个 TVBox 站点对象 → TVBox site。
 *
 * 只认顶层单站点；带 sites[] 的聚合配置继续交给 expandPayload()，避免
 * 一份配置被这里截成一条。api 为 http(s) 或脚本地址，空值/csp_ 内置名返回 null。
 *
 * @param {object} payload
 * @param {{url?:string, headers?:object}} [opts]
 * @returns {object|null}
 */
export function siteFromTvBoxSitePayload(payload, { url = '', headers = {} } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (Array.isArray(payload.sites)) return null;
  const api = String(payload.api || '').trim();
  if (!api || /^csp_[A-Za-z0-9_]+$/i.test(api)) return null;
  if (!/^https?:\/\//i.test(api) && !/\.(?:js|py)(?:\?|$)/i.test(api)) return null;
  const normalized = /^https?:\/\//i.test(api) ? normalizeCmsApi(api) : api;

  return {
    ...payload,
    name: String(payload.name || payload.key || defaultCmsName(normalized)).trim(),
    api: normalized,
    type: payload.type === undefined ? 0 : payload.type,
    searchable: payload.searchable === undefined ? 1 : payload.searchable,
    header: { ...(payload.header || payload.headers || {}), ...(headers || {}) },
    by: 'ai',
    fromUrl: String(url || api),
    generatedAt: new Date().toISOString()
  };
}
