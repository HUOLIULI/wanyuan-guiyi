/**
 * T4 协议层（DsPlayer / TVBox / FongMi 通用壳子协议）。
 *
 *   GET /t4.json            动态配置，sites[].api 指回 /t4/<key>
 *   GET /t4/<key>?filter=1  首页：class / filters / list
 *   GET /t4/<key>?ac=list&t=&pg=&ext=   分类（ext 为 base64(JSON)）
 *   GET /t4/<key>?wd=&pg=   搜索
 *   GET /t4/<key>?ac=detail&ids=        详情（含 vod_play_from/vod_play_url）
 *   GET /t4/<key>?play=&flag=           播放 / 阅读 / 看图
 *
 * 阅读类（小说/漫画/订阅）在这里被翻译成壳子原生支持的两种伪协议：
 *   novel://{"title":"...","content":"..."}     正文一次性内联
 *   pics://url1&&url2&&...                      整话图片一次性内联
 * 这样壳子无需改动就能读 Legado 的书与漫画。
 */
import crypto from 'node:crypto';
import { makePlay } from '../core/model.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { sniffPlayable } from '../adapters/tvbox/sniff.js';
import { resolvePlayPage } from '../core/playpage.js';
import { moduleOffline, moduleInfoOf } from '../core/module-status.js';
import { playScheme } from '../core/play-url.js';
import { profileAllowsEntry } from './profiles.js';
import { healthScore } from '../core/quality.js';
import { LineRankCache, normalizeLineRankConfig, planT4Lines } from '../core/line-rank.js';

export const T4_ENGINE = 't4';

const lineRankCaches = new WeakMap();

function lineRankSettings(ctx, overrides = {}) {
  return normalizeLineRankConfig({
    t4: ctx?.config?.t4,
    repo: ctx?.config?.repo,
    ...overrides
  });
}

function lineRankCacheFor(ctx, config, injected = null) {
  if (injected) return injected;
  if (!ctx || typeof ctx !== 'object') return new LineRankCache(config);

  const signature = JSON.stringify(config);
  const existing = lineRankCaches.get(ctx);
  if (existing?.signature === signature) return existing.cache;

  const cache = new LineRankCache(config);
  lineRankCaches.set(ctx, { signature, cache });
  return cache;
}

function lineFlagOf(line) {
  // 兼容旧详情链路：猫源等适配器历史上使用 `line.flag || line.name`。
  return String(line?.playFlag || line?.flag || line?.originalName || line?.name || '');
}

function episodeFlagOf(episode, line) {
  // 未合并时不额外读取历史上不参与播放参数的 `episode.flag`；
  // 合并阶段会为每集显式写入 `playFlag`，保留被合并线路自己的 flag。
  return String(episode?.playFlag || lineFlagOf(line));
}

function rankMetadata(plan, sourceId, vodId) {
  return plan.evidences.map((evidence) => {
    const out = {
      index: evidence.index,
      name: evidence.name,
      originalName: evidence.originalName,
      score: evidence.score,
      reason: evidence.reason,
      confidence: evidence.confidence,
      latencyMs: evidence.latencyMs ?? null,
      failures: evidence.failures,
      episodes: evidence.episodeCount
    };
    if (evidence.mergedFrom?.length) out.mergedFrom = evidence.mergedFrom;
    if (evidence.unavailable) out.unavailable = true;
    return out;
  });
}

/**
 * 稳定短 key：同一源 id 永远得到同一个 key，壳子收藏/历史不漂移。
 * 默认 8 位；只有极端情况下两个源撞 key 时，后来者才加长到 10/12 位（见 buildT4Config）。
 */
export function t4KeyOf(sourceId, len = 8) {
  return crypto.createHash('sha1').update(String(sourceId)).digest('hex').slice(0, len);
}

/**
 * 壳子靠名称后缀标签归类阅读源（drpy-node 生态约定 + DSPlayer `source_kind.dart`）：
 *   [书] 小说 / [画][漫] 漫画 / [听] 听书
 * DSPlayer 的 `resolveSourceKind` 是「`类型` 字段优先，名称标签兜底」，
 * 所以下面两样都给，任何只认其中一种的壳都能归对书架。
 */
const MEDIA_TAG = { novel: '[书]', comic: '[画]', audio: '[听]' };
const MEDIA_CATEGORY = { novel: '小说', comic: '漫画', audio: '听书', video: '影视', rss: '影视' };
const TAG_PATTERN = /\[(书|画|漫|听)\]/;

export function tagNameOf(name, mediaType) {
  const text = String(name || '').trim();
  const tag = MEDIA_TAG[mediaType];
  if (!tag || TAG_PATTERN.test(text)) return text;
  return text + tag;
}

export function categoryOf(mediaType) {
  return MEDIA_CATEGORY[mediaType] || '影视';
}

function sidecarOf(entry, healthRows) {
  const row = healthRows?.[entry.id];
  if (!row) return {};
  const out = {};
  const score = Number(row.score ?? healthScore(row));
  const ms = Number(row.ms);
  if (Number.isFinite(score)) out.score = Math.round(score);
  if (Number.isFinite(ms) && ms > 0) out.ms = Math.round(ms);
  return out;
}

export function buildT4Config({ registry, baseUrl, token = '', exclude = null, liveUrl = '', channel = '', group = '', parses = [], modules = null, searchOff = null, profile = null, healthRows = null }) {
  const sites = [];
  const used = new Set();
  // 按出口过滤：纯净出口永远不含圣人源；圣人出口只含圣人源
  for (const entry of registry.list({ enabled: true, channel, group: group || undefined })) {
    // 配置档范围是出口合同：即使调用方没先筛，构建器也不把范围外的源写进配置。
    if (profile && !profileAllowsEntry(profile, entry)) continue;
    // 未测/失败/停用都进 exclude，不进默认配置
    if (exclude && exclude.has(entry.id)) continue;
    // 模块停了但源记录还在时，不能把 /m/<id>/ 的死地址继续导给壳子。
    if (modules && entry.module && moduleOffline(modules, entry.module)) continue;
    const caps = guessCapabilities(entry, searchOff);
    // 8 位 sha1 在几千个源时存在生日碰撞概率：撞了就逐步加长，保证不串源
    let key = '';
    for (let len = 8; len <= 20; len += 2) {
      key = t4KeyOf(entry.id, len);
      if (!used.has(key)) break;
    }
    used.add(key);
    sites.push({
      key,
      // 名称带 [书]/[画]/[听] 后缀：只看名字归类的壳（TVBox 系）据此进阅读/漫画书架
      name: tagNameOf(entry.name, entry.mediaType),
      type: 4,
      // token 放路径：壳子会在 api 后拼 ?ac=.../&wd=...，用 query 容易被二次拼接弄坏
      api: token
        ? `${baseUrl}/t4/${encodeURIComponent(token)}/${key}`
        : `${baseUrl}/t4/${key}`,
      searchable: caps.search ? 1 : 0,
      quickSearch: 0,
      filterable: caps.category ? 1 : 0,
      ext: '',
      icon: entry.icon || '',
      // 非标准字段，便于自研壳子识别；标准壳子会忽略
      wanyuanId: entry.id,
      mediaType: entry.mediaType,
      // DSPlayer 读 `类型`（T4Site.category），字面优先于名称标签
      '类型': categoryOf(entry.mediaType),
      // 非标准 sidecar：壳子可用来排序/展示；标准壳子忽略。没有体检行就不写。
      ...sidecarOf(entry, healthRows)
    });
  }
  // 直播挂 lives：type=0 = txt/DIYP 口径，playerType=1 = 播放器直连。
  // 不吃 lives 的壳子会忽略这个字段，没有副作用。
  const lives = liveUrl ? [{ name: '万源归一', type: 0, url: liveUrl, playerType: 1 }] : [];
  return { spider: '', sites, parses: Array.isArray(parses) ? parses : [], lives, wallpaper: '', flag: ['youku', 'qq', 'iqiyi', 'qiyi', 'letv', 'sohu', 'tudou', 'pptv', 'mgtv', 'wasu', 'bilibili'] };
}


function guessCapabilities(entry, searchOff = null) {
  const caps = (() => {
    if (entry.mediaType === 'video') {
      // 猫源条目自带 searchable 标记（site.searchable === false）；以前这里固定 true，
      // 把站方明确不支持搜索的源也导成了可搜索，壳子里点搜索永远是空。
      return { search: entry.searchable !== false && entry.raw?.searchable !== false, category: true, home: true };
    }
    if (entry.engine === 'legado') {
      const searchable = Boolean(entry.raw?.searchUrl);
      // 没有 exploreUrl 也能靠「分类词 → 搜索」出内容
      return { search: searchable, category: Boolean(entry.raw?.exploreUrl) || searchable, home: true };
    }
    // RSS 适配器只读列表，不执行 Legado 的 searchUrl JS；不要给壳子声明一个按下去必空的搜索能力。
    if (entry.engine === 'legado-rss') {
      return { search: false, category: true, home: true };
    }
    return { search: true, category: true, home: true };
  })();
  // 体检已经实测过「搜索 0 条 / 报错」的猫源，只关搜索，首页和分类照常可用。
  if (searchOff && searchOff.has(entry.id)) caps.search = false;
  return caps;
}

/** 只改「指向本机回环」的内部链接；上游自己的 localhost 地址不碰。 */
// vod_play_url 是「第1集$http://…#第2集$http://…」一整串，回环地址不一定在开头
const SELF_ANY = /https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0)(?::\d+)?\/(jdd\/|hg\/|m\/jdd|m\/hongguo|t4\/)/gi;

/** 自家桥接播放端点（/jdd/play、/m/jdd/media）：302 直达媒体，壳子不该再嗅探。 */
export function isSelfBridgePlay(raw) {
  try {
    const u = new URL(String(raw || ''));
    return /^\/(jdd\/(play|media)|hg\/play|m\/jdd\/media|m\/hongguo\/v1\/media\/.*)$/.test(u.pathname);
  } catch {
    return false;
  }
}

export function retargetSelfLinks(value, baseUrl) {
  if (!baseUrl) return value;
  if (typeof value === 'string') return value.replace(SELF_ANY, `${baseUrl}/$1`);
  if (Array.isArray(value)) return value.map((v) => retargetSelfLinks(v, baseUrl));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = retargetSelfLinks(v, baseUrl);
    return out;
  }
  return value;
}

/**
 * T4 入口：算完再把「回环地址」的播放/封面链接换成请求用的对外地址。
 * 否则壳子从局域网地址进来自家源，详情里却是 127.0.0.1:7788，手机上点开就是黑屏。
 */
export async function handleT4(ctx, key, query, baseUrl = '', token = ctx.config?.token || '', profile = null) {
  const out = await handleT4Inner(ctx, key, query, baseUrl, token, profile);
  return retargetSelfLinks(out, baseUrl);
}

async function handleT4Inner(ctx, key, query, baseUrl = '', token = ctx.config?.token || '', profile = null) {
  const { registry, gateway } = ctx;
  const entry = findEntryByKey(registry, key);
  if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `T4 源不存在：${key}`, 404);
  if (entry.module && moduleOffline(ctx.modules, entry.module)) {
    const mod = moduleInfoOf(ctx.modules, entry.module);
    throw new AppError(ErrorCode.SOURCE_DISABLED, `来源模块未运行：${mod.name}（${mod.statusLabel}）`, 503);
  }
  // 圣人源即便被猜到 key，出口没开也不给数据：闸门必须落在数据出口上，不能只藏配置
  if (entry.channel === 'adult' && ctx.channels && !ctx.channels.isOpen('adult')) {
    throw new AppError(ErrorCode.FORBIDDEN, `圣人出口未启用：${ctx.channels.state.adult.reason || ''}`, 403);
  }

  if (profile && !profileAllowsEntry(profile, entry)) {
    throw new AppError(ErrorCode.FORBIDDEN, '该源不在当前配置档范围内', 403);
  }
  const sourceId = entry.id;
  const params = query;

  // 分发优先级对齐 drpyS api.js：play > wd > ids > 分类 ac > home
  if (params.play !== undefined) return playResponse(ctx, sourceId, params, entry, baseUrl, token);
  if (params.wd !== undefined) {
    const page = Number(params.pg) || 1;
    const data = await gateway.search({
      keyword: params.wd,
      page,
      sources: [sourceId],
      mediaType: entry.mediaType,
      concurrency: 1
    });
    return pageResponse({ items: data.items, page, pageCount: page, total: data.total });
  }
  // 分类与详情的参数形态是冲突的：TVBox / Koreplay 的分类是 `?ac=detail&t=<type_id>&pg=1`，
  // 详情才是 `?ac=detail&ids=`。所以必须「先看 ids 有没有值，再看 t」，不能一见到 ac=detail 就要 ids
  // —— 否则壳子每次点分类都会拿到 400「缺少 ids 参数」。
  const idsText = String(params.ids ?? params.id ?? '').trim();
  if (idsText) {
    const ids = idsText
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
      .slice(0, 20);
    const list = [];
    for (const id of ids) {
      try {
        const detail = await gateway.detail(sourceId, { id }, { token });
        list.push(await detailVod(ctx, detail, entry, baseUrl, key, { token }));
      } catch (err) {
        if (ids.length === 1) throw err;
      }
    }
    return { list };
  }

  const classId = params.t ?? params.type;
  if (classId !== undefined && classId !== null && String(classId) !== '') {
    const page = Number(params.pg) || 1;
    const extend = decodeExt(params.ext);
    const data = await gateway.category(sourceId, { classId: String(classId), page, extend });
    return pageResponse(data);
  }

  // CMS 口径里 ac=detail 不带 ids 就是「取最新一页」（TVBox 系首页会这么打），
  // 只有带 ids 才是详情；这里退回首页列表，别丢 400 让壳子判断成源坏了。
  if (params.ac === 'detail' && params.ids) throw new AppError(ErrorCode.BAD_REQUEST, '详情参数异常', 400);
  if (params.ac === 'list' || params.ac === 'videolist' || params.ac === 'category') {
    const page = Number(params.pg) || 1;
    const home = await gateway.home(sourceId);
    const base = {
      type: typeNameOf(entry),
      class: classesOf(home),
      filters: filtersOf(home)
    };
    // 首页/推荐页没有「第二页」：以前不管 pg 是几都把首页那批再回一遍，
    // 壳子自动加载下一页时拿到同一批内容，表现就是列表卡住不动、一直重复。
    if (page > 1) {
      return { ...pageResponse({ items: [], page, pageCount: 1 }), ...base };
    }
    return { ...pageResponse({ items: home.items || [], page, pageCount: 1 }), ...base };
  }

  const home = await gateway.home(sourceId);
  return {
    type: typeNameOf(entry), // drpyS 的 home 带 type，壳子按它做书架归类
    class: classesOf(home),
    filters: filtersOf(home),
    list: (home.items || []).map((m) => vodOf(m, entry, baseUrl, token))
  };
}

/**
 * drpy / TVBox 的 vod_play_url 是「名称$地址」口径，壳子回传 play 参数时可能整串带回来。
 * 不剥的话，地址会被当相对路径拼到源首页上，拼出一条
 * `https://site/第1集$http://real.mp3` 的畸形地址——壳子必然播不出来。
 */
function splitPlayTarget(raw) {
  const s = String(raw ?? '');
  const i = s.indexOf('$');
  if (i < 0) return s;
  const tail = s.slice(i + 1);
  // 磁力/ed2k/thunder 也是播放地址，只是不是 HTTP；不能因为不是 http 就退回整串。
  return playScheme(tail) !== 'http' ? tail : s;
}

/**
 * 旧版详情会把播放页地址提前包装成本服务的 play 端点（`/t4/<key>?play=<真实地址>`）。
 * 壳子再把它当 play 参数回传时，我们就收到一个指向自己的地址——照原样播就是死循环。
 * 这里把内层的真实地址和线路名解出来，无论壳子传的是哪一种形态都能走通。
 */
function unwrapSelfPlay(raw, baseUrl) {
  const s = String(raw ?? '');
  if (!/\/t4\//.test(s) || !/[?&]play=/.test(s)) return { target: s, flag: '' };
  try {
    const u = new URL(s, baseUrl || 'http://localhost');
    const inner = u.searchParams.get('play');
    if (!inner || inner === s) return { target: s, flag: '' };
    return { target: inner, flag: u.searchParams.get('flag') || '' };
  } catch {
    return { target: s, flag: '' };
  }
}

export async function playResponse(ctx, sourceId, params, entry, baseUrl = '', token = ctx.config?.token || '') {
  const { gateway } = ctx;
  const unwrapped = unwrapSelfPlay(params.play, baseUrl);
  const target = splitPlayTarget(unwrapped.target);
  const flag = params.flag || unwrapped.flag || '';

  if (entry.mediaType === 'novel' || entry.mediaType === 'comic' || entry.mediaType === 'rss' || entry.mediaType === 'audio') {
    // mode=txt：不内联正文，给一个 /novel 纯文本地址。有些壳不认 novel://，
    // 这种形态它当普通文本地址去 GET 就行（参考 legado-node 的 /novel?f=）。
    const wantsText = /^(txt|text|plain|webview)$/.test(String(params.mode || '').toLowerCase());
    if (wantsText) {
      const key = t4KeyOf(sourceId);
      const prefix = token ? `/novel/${encodeURIComponent(token)}/${key}` : `/novel/${key}`;
      const qs = new URLSearchParams({ f: String(target), flag: String(flag) });
      return { parse: 0, url: `${baseUrl}${prefix}?${qs.toString()}`, header: {}, flag };
    }

    const content = await gateway.content(sourceId, { id: target, chapterUrl: target }, { token });
    const headers = content.headers || {};
    if (content.type === 'image') {
      const direct = content.imageMode === 'direct';
      const images = (content.images || []).filter(Boolean).map((u) => absUrl(baseUrl, u));
      const urls = direct ? images.map((u) => withPicHeader(u, headers)) : images;
      // 直链时只把取图真正要用的两个头交给壳子，Cookie 之类不外发
      const picHeaders = direct ? pickPicHeaders(headers) : headers;
      return { parse: 0, url: `pics://${urls.join('&&')}`, header: picHeaders, flag };
    }
    if (content.type === 'audio') {
      // 听书：`music://` 是壳子的「这条产物是音频」显式声明（剥离前缀后仍是 direct）。
      // 有了它，地址是不是 .mp3 结尾都无所谓（php 中转、B 站 DASH 音轨都没有后缀），
      // 壳子会直接交给音乐播放器整季懒解析，不会掉进视频内核播成黑屏。
      const u = absUrl(baseUrl, content.proxyUrl || content.url || '');
      return { parse: 0, url: u.startsWith('music://') ? u : `music://${u}`, header: headers, flag };
    }
    if (content.type === 'video') {
      // 短剧/影视订阅源：直出 m3u8/mp4，壳子自己播
      return { parse: 0, url: absUrl(baseUrl, content.url || ''), header: headers, flag };
    }
    return {
      parse: 0,
      url: `novel://${JSON.stringify({ title: content.title || flag || '', content: content.text || '' })}`,
      header: headers,
      flag
    };
  }

  const play = await gateway.play(sourceId, { id: target, flag }, { token });
  let playUrl = play.url || '';
  let playParse = Number(play.parse) || 0;
  const headers = { ...(play.headers || {}) };

  // 磁力/ed2k 不是 HTTP 流：原样交给壳子，别再做播放页嗅探或 JX 解析。
  // 服务端不做 BT 下载/转码，能力边界明确标在 protocol 上。
  const protocol = playScheme(playUrl);
  if (protocol !== 'http') {
    return { parse: 0, url: playUrl, header: {}, flag, protocol };
  }

  // 出口层兜底：适配器没解析、地址又不像媒体流（无 .m3u8/.mp4 后缀）的，在这里再试一次
  // 抠播放页里的直链。抠到就直接播（少一跳），抠不到才交给壳子的解析器。
  // 注意只碰视频：小说给的是 novel://、漫画给 pics://、听书给 music://，都不该被改写。
  if (entry.mediaType === 'video' && /^https?:\/\//i.test(playUrl) && !/\.(m3u8|mp4|flv|mkv|ts|m4v)(\?|$)/i.test(playUrl)) {
    let resolved = false;
    // 适配器已经标了 parse=1 的播放页，通用嗅探往往也抠不到，直接给 JX 规则一次机会；
    // parse=0 的仍先走通用嗅探，尽量少一跳。
    if (playParse === 0) {
      const direct = await resolvePlayPage(playUrl, { timeout: 6000 });
      if (direct && direct !== playUrl) {
        headers.Referer = headers.Referer || headers.referer || playUrl;
        playUrl = direct;
        resolved = true;
      }
    }
    if (!resolved) {
      // 嗅探不到 / 适配器已标解析时交给 JX 规则层：它比通用播放页嗅探更懂
      // 「哪个平台该找哪个解析器」。没有配置规则或全部失败时保持原行为。
      const parsed = await ctx.jx?.parseFor?.(playUrl, { flag });
      if (parsed?.url && parsed.url !== playUrl) {
        headers.Referer = headers.Referer || headers.referer || playUrl;
        Object.assign(headers, parsed.headers || {});
        playUrl = parsed.url;
        playParse = 0;
        resolved = true;
      }
    }
    if (!resolved && playParse === 0) playParse = 1;
  }

  const body = {
    parse: playParse,
    url: playUrl,
    header: headers
  };
  // 自家 /jdd/play 是 302 到 CDN 的端点：302 播放器自己会跟，不能标成「需要嗅探」，
  // 否则壳子拿这个地址去嗅探，探到的是 302 响应，最后就是黑屏。
  if (isSelfBridgePlay(playUrl)) {
    body.parse = 0;
    body.header = {};
  }
  if (play.jx) body.jx = play.jx;
  // 规则存在但服务端没解析成功时，让壳子拿着 T4 配置里的 parses 再试一次。
  else if (playParse === 1 && ctx.jx?.hasRules?.()) body.jx = 1;
  if (play.danmaku) body.danmaku = play.danmaku;
  return body;
}

/**
 * 直链取图：给地址挂 `@Referer=…` 尾缀（壳子按第一个 `@` 拆，尾缀里的 `=` 是键值分隔）。
 * 地址里已经有 `@` 就不挂，免得壳子从错误的位置切开。
 */
export function withPicHeader(url, headers = {}) {
  const referer = headers.Referer || headers.referer || '';
  const u = String(url || '');
  if (!referer || u.includes('@')) return u;
  return `${u}@Referer=${referer}`;
}

/** 直链模式只带 Referer / UA：Cookie 之类的会话凭据留在网关，不外发给壳子。 */
export function pickPicHeaders(headers = {}) {
  const out = {};
  const ua = headers['User-Agent'] || headers['user-agent'];
  const ref = headers.Referer || headers.referer;
  if (ref) out.Referer = ref;
  if (ua) out['User-Agent'] = ua;
  return out;
}

/** 把相对地址补成绝对地址：壳子拿到 `/proxy?...` 往往不去拼 host，图片就裂了。 */
function absUrl(baseUrl, u) {
  const s = String(u || '');
  if (!s || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  if (!baseUrl) return s;
  return `${baseUrl}${s.startsWith('/') ? '' : '/'}${s}`;
}

/** 统一 Media / Detail → T4 vod_* */
export function vodOf(media, entry, baseUrl = '', token = '') {
  const detail = media;
  const inline = buildPlayStrings(detail, entry);
  return {
    vod_id: String(detail.id || ''),
    // 少数源详情只给章节/线路，不带标题（听书电台、TXT 下载最常见）。
    // 这时退回源名，避免壳子详情页出现“未命名”。
    vod_name: (() => {
      const title = String(detail.title || '').trim();
      if (title && title !== '未命名' && title !== 'Untitled') return title;
      return entry?.name || title || '';
    })(),
    vod_pic: absUrl(baseUrl, detail.coverProxy || detail.cover || ''),
    vod_remarks: detail.remarks || detail.lastChapter || countRemark(detail, entry),
    vod_content: detail.intro || '',
    vod_year: detail.year || '',
    vod_area: detail.area || '',
    vod_lang: '',
    vod_actor: '',
    vod_director: '',
    vod_class: detail.kind || '',
    vod_score: detail.score || '',
    vod_play_from: inline.from,
    vod_play_url: inline.url,
    vod_tag: ''
  };
}

/**
 * 详情页专用：修苹果 CMS 上游两种常见的脏数据。
 *
 *  1. `vod_play_from` 报了 2 条线路，`vod_play_url` 却只给 1 组，拆出来一条空线路，
 *     壳子里会出现一个点进去什么都沒有线路名。这里只保留真有集数的线路。
 *  2. 同一线路里 m3u8 直链和站点自己的播放页混着放。直链给壳子直接播最省事，
 *     但播放页当直链播就是黑屏——这类集改写成走本服务的 play 接口，壳子拿到 parse=1
 *     才会去调解析器。直链线路一个字节都不动，保持少一跳。
 */
export async function detailVod(
  ctx,
  detail,
  entry,
  baseUrl,
  key,
  {
    sniff = sniffPlayable,
    token = '',
    history = null,
    lineRanker = null,
    lineRankConfig = null
  } = {}
) {
  const vod = vodOf(detail, entry, baseUrl, token);
  const lines = (detail.lines || []).filter((l) => (l.episodes || []).length);
  if (!lines.length) return vod;

  let outputLines = lines;
  let rankPlan = null;
  if (entry.mediaType === 'video') {
    const rankConfig = lineRankSettings(ctx, lineRankConfig ? { ...lineRankConfig } : {});
    if (rankConfig.enabled) {
      const ranker = lineRankCacheFor(ctx, rankConfig, lineRanker);
      const probes = ranker.snapshot();
      const lineHistory = history ?? ctx?.lineHistory ?? ctx?.t4LineHistory ?? null;
      rankPlan = planT4Lines(lines, {
        sourceId: entry.id,
        vodId: detail.id,
        history: lineHistory,
        probes,
        config: rankConfig
      });
      outputLines = rankPlan.lines;

      // 只读首包探测绝不阻塞当前详情：缓存未命中时本轮仍输出上游原序，
      // 后台结果写入进程内缓存，下一次详情才应用排序/降权。
      void ranker.schedule(rankPlan.rawEvidences);

      // 已经在末尾的连败线路可能没有位置变化，但仍要把降权证据透出；
      // 无证据且排序/合并均未发生时不增加非标准字段，尽量保持壳子响应稳定。
      const hasUnavailableEvidence = rankPlan.evidences.some((evidence) => evidence.unavailable);
      if (rankPlan.changed || hasUnavailableEvidence) {
        vod.vod_line_rank = rankMetadata(rankPlan, entry.id, detail.id);
        ctx?.logger?.debug?.('[t4.line-rank]', {
          sourceId: entry.id,
          vodId: detail.id,
          order: outputLines.map((l) => l.name),
          mergeGroups: rankPlan.mergeGroups.length,
          decisions: rankPlan.rank.decisions.filter((d) => d.changed),
          unavailable: rankPlan.evidences.filter((e) => e.unavailable).map((e) => e.name)
        });
      }
    }
  }

  const render = (perLine) => outputLines.map((l) => l.episodes.map(perLine ?? ((e) => `${sanitizeName(e.name)}$${e.url}`)).join('#')).join('$$$');

  // 空集线路已在前面过滤；启用合并时名称可能带“（合并：…）”，未启用时仍逐字使用上游线路名。
  vod.vod_play_from = outputLines.map((l) => l.name).join('$$$');
  vod.vod_play_url = render();

  if (entry.mediaType !== 'video') return vod;

  // 猫源（CatVod/T3）：播放地址是网盘分享的 base64 token，不是能直接播的媒体地址。
  // 壳子拿到 token 当直链播只会黑屏，所以详情必须把这串地址包成走本服务 play 端点，
  // 由 /play 去换出真正的直链（或带 parse 的播放页）。
  if (entry.engine === 'catvod') {
    const prefix = token
      ? `${baseUrl}/t4/${encodeURIComponent(token)}/${key}`
      : `${baseUrl}/t4/${key}`;
    vod.vod_play_url = outputLines
      .map((l) =>
        l.episodes
          .map((e) => {
            // 合并后的展示名可能带标注；回传给猫源适配器的 flag 仍用被合并线路的原始名称，
            // 避免把“线路A（合并：线路B）”当成猫源里不存在的播放标志。
            const qs = new URLSearchParams({ play: String(e.url || ''), flag: episodeFlagOf(e, l) });
            return `${sanitizeName(e.name)}$${prefix}?${qs.toString()}`;
          })
          .join('#')
      )
      .join('$$$');
    return vod;
  }

  // 默认不把播放页包装成本服务的 play 端点。真机日志（DSPlayer v1.3.4）里，这种
  // `/t4/<key>?play=…` 的地址被壳子直接当直链塞给 exo，报 `t20 Source error`；
  // 正确口径是详情给上游原始播放页地址，壳子播放时再带 `?play=<该地址>&flag=<线路>`
  // 回传，由 playResponse 决定 parse。想退回旧行为可设 WANYUAN_T4_PLAY_VIA_API=1。
  if (String(process.env.WANYUAN_T4_PLAY_VIA_API || '0') !== '1') return vod;

  // 每条线路嗅探第一集就够（结果有 5 分钟缓存），判错也只错一条线路
  const kinds = await Promise.all(
    outputLines.map((l) => {
      const first = l.episodes[0]?.url || '';
      return playScheme(first) !== 'http' ? Promise.resolve('client') : (first ? sniff(first) : Promise.resolve('unknown'));
    })
  );
  if (!kinds.includes('page')) return vod;

  const prefix = token
    ? `${baseUrl}/t4/${encodeURIComponent(token)}/${key}`
    : `${baseUrl}/t4/${key}`;

  vod.vod_play_url = outputLines
    .map((l, i) =>
      l.episodes
        .map((e) => {
          const raw = String(e.url || '');
          const via =
            kinds[i] === 'page' && /^https?:\/\//i.test(raw)
              ? `${prefix}?play=${encodeURIComponent(raw)}&flag=${encodeURIComponent(episodeFlagOf(e, l))}`
              : raw;
          return `${sanitizeName(e.name)}$${via}`;
        })
        .join('#')
    )
    .join('$$$');
  return vod;
}

/**
 * 站点不给「最新章节」时，至少告诉用户这本有多少章——列表上光秃秃一行字
 * 和「共 278 章」在壳子里是两种观感。
 */
function countRemark(detail, entry) {
  const n = detail.lines?.[0]?.episodes?.length || detail.chapters?.length || 0;
  if (!n) return '';
  const unit = entry?.mediaType === 'comic' ? '话' : entry?.mediaType === 'rss' ? '条' : '章';
  return `共 ${n} ${unit}`;
}

function buildPlayStrings(detail, entry) {
  if (detail.lines?.length) {
    return {
      from: detail.lines.map((l) => l.name).join('$$$'),
      url: detail.lines
        .map((l) => l.episodes.map((e) => `${sanitizeName(e.name)}$${e.url}`).join('#'))
        .join('$$$')
    };
  }
  if (detail.chapters?.length) {
    return {
      from: '正文',
      url: detail.chapters.map((c) => `${sanitizeName(c.title)}$${c.url || c.id}`).join('#')
    };
  }
  return { from: '', url: '' };
}

function sanitizeName(name) {
  return String(name || '').replace(/[#$]/g, ' ').trim();
}

const TYPE_NAMES = { novel: '小说', comic: '漫画', audio: '听书', rss: '资讯', video: '影视' };

export function typeNameOf(entry = {}) {
  return TYPE_NAMES[entry.mediaType] || '影视';
}

export function pageResponse({ items = [], page = 1, pageCount = 1, limit, total }) {
  const p = Number(page) || 1;
  const rows = Array.isArray(items) ? items : [];
  // 空页要把页码退回去：搜索类源没有真分页，壳子按 pagecount 翻到第 2 页却拿到空，
  // 会一直往下翻（表现为"列表空了但还能点下一页"）。pagecount = 上一页即可停住。
  const pc = rows.length === 0 && p > 1 ? Math.max(1, p - 1) : Number(pageCount) || p;
  return {
    list: rows.map((m) => vodOf(m)),
    page: p,
    pagecount: pc,
    limit: Number(limit) || rows.length,
    total: Number(total) || 0
  };
}

export function classesOf(home) {
  return (home.classes || []).map((c) => ({ type_id: String(c.id), type_name: String(c.name) }));
}

/** 统一 filters（扁平）→ T4 filters（按分类分组）。 */
export function filtersOf(home) {
  const list = home.filters || [];
  if (!list.length) return {};
  const out = {};
  const classIds = (home.classes || []).map((c) => String(c.id));
  const ids = classIds.length ? classIds : [''];
  for (const id of ids) {
    out[id] = list.map((f) => ({
      key: String(f.id || f.name),
      name: String(f.name || f.id),
      value: (f.values || []).map((v) => ({ v: String(v.id ?? v.name), n: String(v.name ?? v.id) }))
    }));
  }
  return out;
}

export function decodeExt(ext) {
  if (!ext) return undefined;
  try {
    const json = Buffer.from(String(ext), 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function findEntryByKey(registry, key) {
  const raw = String(key || '').trim();
  const target = raw.toLowerCase();
  const isShortKey = /^[0-9a-f]{8,20}$/.test(target);
  for (const entry of registry.list({ enabled: true })) {
    if (entry.id === raw || entry.id === target) return entry;
    if (isShortKey && t4KeyOf(entry.id, target.length) === target) return entry;
  }
  // 按源名找：drpy-node 的路径习惯就是 /api/<源名>，照抄地址的人不该 404
  for (const entry of registry.list({ enabled: true })) {
    const name = String(entry.name || '').trim();
    if (name && (name === raw || tagNameOf(name, entry.mediaType) === raw)) return entry;
  }
  return null;
}
