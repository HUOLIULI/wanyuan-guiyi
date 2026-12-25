/**
 * drpy-node 形态的单源入口与 DSPlayer 配置。
 *
 * 为什么要有这一层：drpy-node 在 DSPlayer 里的标准姿势是
 *   { "sites": [{ "type": 4, "api": "http://host/api/源名" }] }
 * 也就是「一条 api 对应一个源」，路径是 /api/<源名>，壳子往后面拼 ac/t/ids/wd。
 * 我们内部一直是 /t4/<key>，壳子能用，但**照 drpy-node 的习惯贴地址**的人会 404。
 *
 * 这里做两件事：
 *   1. /api/<key|源名>  → 与 /t4/<key> 同一实现（T4/CMS 两套参数都吃）
 *   2. /json/all.json   → 与 drpy-node 的 /json 输出同结构的配置（type=4，每源一条）
 */
import { buildT4Config, findEntryByKey, handleT4 } from './t4.js';
import { AppError, ErrorCode } from '../core/errors.js';

/**
 * 单源接口：target 可以是 T4 key、源 id、源名（含 `[书]` 后缀）。
 * 参数语义与 /t4/<key> 完全一致：无参=首页，ac=list&t=分类，ac=detail&ids=，wd=搜索，play=播放。
 */
export async function handleSiteApi(ctx, target, query, baseUrl, token = ctx.config?.token || '', profile = null) {
  const key = String(target || '').trim();
  if (!key) throw new AppError(ErrorCode.BAD_REQUEST, '缺少源标识', 400);
  return handleT4(ctx, key, query, baseUrl, token, profile);
}

/**
 * DSPlayer / TVBox 配置（drpy-node 同结构）。
 * type=4 是 drpy-node 的固定值：纯 HTTP，不需要插件，壳子按 T4 参数发请求。
 */
export function buildDsConfig({ registry, baseUrl, token = '', only = '', liveUrl = '', channel = '', group = '', exclude = null, parses = [], modules = null, searchOff = null, profile = null, healthRows = null }) {
  // 兼容层不再维护第二套 sites 结构：T4 才是唯一协议，/api 只是同一批站点
  // 换一条 api 路径。这样 searchable/filterable/类型/[书] 标签不会两边漂移。
  const t4 = buildT4Config({ registry, baseUrl, token, liveUrl, channel, group, exclude, parses, modules, searchOff, profile, healthRows });
  const sites = t4.sites
    .filter((site) => !only || only === site.key || only === site.wanyuanId)
    .map((site) => ({
      ...site,
      api: `${baseUrl}/api${token ? `/${encodeURIComponent(token)}` : ''}/${site.key}`
    }));
  return {
    sites,
    parses: t4.parses,
    lives: t4.lives,
    flags: t4.flag,
    spider: '',
    rule: ''
  };
}

/** 单源配置：/json/<key>.json，只含这一条。 */
export function buildSingleConfig(opts, target) {
  const entry = findEntryByKey(opts.registry, target);
  if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${target}`, 404);
  return buildDsConfig({ ...opts, only: entry.id, exclude: null });
}

export { buildT4Config };
