/**
 * 猫源站点 → 统一源条目。
 *
 * 猫源的地址是本地子进程端口，每次启动都可能变，所以**不能**把 URL 写进条目里：
 * 条目只记 `hostId + key`，运行时由 CatVodAdapter 向宿主要地址。
 * 这样 sources.runtime.json 里的记录跨重启依然有效。
 */
import { ENGINE } from '../core/registry.js';

const MEDIA_PREFIX = {
  video: '',
  novel: '[书]',
  comic: '[画]',
  audio: '[听]'
};

export function catEntryOf(site = {}) {
  const hostId = String(site.hostId || '');
  const key = String(site.key || '');
  if (!hostId || !key) throw new Error(`猫源站点缺少 hostId/key：${JSON.stringify(site).slice(0, 120)}`);
  const prefix = MEDIA_PREFIX[site.mediaType] || '';
  const id = `cat-${hostId}-${key}`.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  return {
    id,
    name: `${prefix}${site.name || key}`,
    engine: ENGINE.CATVOD,
    mediaType: site.mediaType || 'video',
    group: `猫源/${site.hostName || hostId}`,
    url: '',
    headers: {},
    comment: `猫源 ${site.configKey || key}`,
    raw: {
      hostId,
      key,
      configKey: site.configKey || key,
      searchable: site.searchable !== false,
      filterable: site.filterable !== false,
      type: site.type ?? 3
    }
  };
}

export function catEntriesOf(sites = []) {
  const out = [];
  for (const s of sites) {
    try {
      out.push(catEntryOf(s));
    } catch {
      /* 单个站点缺字段就跳过，不拖垮整批导入 */
    }
  }
  return out;
}
