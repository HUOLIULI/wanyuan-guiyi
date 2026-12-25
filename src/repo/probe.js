/**
 * 探活：给一个候选源打分，决定「入库 / 观察 / 丢弃」。
 *
 * 判定顺序与真实用户一致：能搜到 → 能进详情 → 能拿正文/播放。
 * 不启动完整网关（不缓存、不熔断），避免污染线上运行态。
 */
import { createAdapter } from '../adapters/index.js';
import { withTimeout } from '../core/gateway.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { detectEngine, mediaTypeOf } from '../core/registry.js';
import { pMap } from '../core/pmap.js';
import { fetchText } from '../core/safe-fetch.js';

// 兼容旧引用：历史上 pMap 定义在本文件，外部一直从 probe.js 取。
export { pMap };

const DEFAULT_TIMEOUT = 15_000;
const MIN_LIMIT = 12_000;
// HTTP 复核的单次超时与总预算：复核只做「站还在不在、有没有字节/标记」，
// 不解析规则，默认最多 4s；主页与媒体地址并行，避免一次探活被二次复核拖成分钟级。
const DEFAULT_FALLBACK_TIMEOUT = 4_000;
const MAX_FALLBACK_TIMEOUT = 8_000;
const DEFAULT_TOTAL_BUDGET = 45_000;
const FALLBACK_MAX_BYTES = 4_096;
const HTTP_MARKERS = [
  /<!doctype/i,
  /<html[\s>]/i,
  /<title[\s>]/i,
  /charset\s*=/i,
  /<script[\s>]/i,
  /__next_data__/i,
  /window\./i
];
// 明确「主页地址不存在」的状态；401/403/429 是反爬/鉴权，站仍然活着。
const NOT_FOUND_STATUS = new Set([404, 410]);
const REACHABLE_HTTP_STATUS = (status) => status >= 200 && status < 500 && !NOT_FOUND_STATUS.has(status);

function parseHttpStatus(text) {
  if (!text) return 0;
  const m = /HTTP\s*(\d{3})/.exec(String(text));
  return m ? Number(m[1]) : 0;
}

export function prepareEntry(entry) {
  const out = { ...entry };
  if (!out.engine) {
    try {
      out.engine = detectEngine(out.raw, out);
    } catch (err) {
      throw new AppError(ErrorCode.BAD_REQUEST, `无法识别源类型：${err.message}`, 400);
    }
  }
  out.mediaType = out.mediaType || mediaTypeOf(out);
  out.name = out.name || out.id || '未命名源';
  return out;
}

/**
 * @param {object} entry 候选源（engine 可缺省，会自动识别）
 * @param {object} [opts]
 * @param {Function} [opts.adapter] 仅测试注入：跳过 createAdapter 的真实建源
 * @param {number} [opts.fallbackTimeout] HTTP 复核单次超时（默认 4s，上限 8s）
 * @param {number} [opts.totalTimeout] 二次复核的总时间预算（默认 45s）；
 *   已用时间超过剩余预算时跳过复核，不改变原判定
 * @param {boolean} [opts.allowPrivate] 允许复核内网/回环地址（测试或局域网自建源）；
 *   默认 false，仍走 assertPublicUrl 的 SSRF 闸门
 * @returns {Promise<{id,status,stage,ms,count,searchCount,searchError,caps,sample,detail,error,
 *   timings,adapterHttpStatus,http,fallback,degraded,degradedReason}>}
 *   status: alive | slow | empty | timeout | dead | api-degraded
 *   - api-degraded：适配器接口阶段失败（5xx/空结果/解析异常/超时后有 HTTP 证据），
 *     但 HTTP 复核证明主页或媒体地址可达；不自动入库，供人工判断。
 *   - 二次复核自身超时/网络错误时不把旧结论改成 dead：证据不足时保留原状态，
 *     并在 fallback.outcome='inconclusive' / 'timeout' 中写明。
 */
export async function probeEntry(entry, {
  logger = null,
  config = {},
  timeout,
  deep = false,
  keyword = '测试',
  adapter: injectedAdapter = null,
  fallbackTimeout,
  totalTimeout,
  allowPrivate = false
} = {}) {
  // 书源自带的 timeout 是 Legado 客户端口径，常写成 5s/8s，
  // 在服务器上走一趟 DNS + TLS + 首包根本不够，直接照搬会把好源判死。
  // 低于下限的一律抬到下限，用户显式传的 timeout 才当上限用。
  const raw = Number(timeout || entry.timeout || config.probeTimeout || DEFAULT_TIMEOUT);
  const limit = timeout ? raw : Math.max(raw, MIN_LIMIT);
  const report = {
    id: entry.id || '',
    name: entry.name || '',
    engine: entry.engine || '',
    status: 'dead',
    stage: 'init',
    ms: 0,
    count: 0,
    caps: null,
    sample: [],
    detail: null,
    error: '',
    // 各阶段耗时（毫秒）；没跑到的阶段保持 0，不伪造数值。
    timings: { init: 0, search: 0, home: 0, category: 0, searchAgain: 0, detail: 0, toc: 0, content: 0, play: 0 },
    // 第二阶段 HTTP 复核证据；未执行时为 null。字段语义见 runHttpFallback。
    http: null,
    fallback: null,
    degraded: false,
    degradedReason: '',
    // 适配器错误里解析出的 HTTP 状态（如 500/502）；没有则为 0。
    adapterHttpStatus: 0
  };
  const started = Date.now();
  let adapter = null;
  let searchCount = 0;
  let searchError = '';
  let collected = [];

  // 阶段计时：异常也会在 finally 里留下耗时，然后继续向外抛。
  async function timed(key, fn) {
    const t = Date.now();
    try {
      return await fn();
    } finally {
      report.timings[key] = Date.now() - t;
    }
  }

  try {
    const prepared = prepareEntry(entry);
    report.engine = prepared.engine;
    adapter = injectedAdapter || createAdapter(prepared, { logger, config });
    await timed('init', () => withTimeout(adapter.init(), limit, `初始化超时（${limit}ms）`));

    const caps = adapter.capabilities();
    report.caps = caps;

    if (caps.search) {
      report.stage = 'search';
      report.keyword = keyword;
      try {
        const res = await timed('search', () =>
          withTimeout(adapter.search({ keyword, page: 1 }), limit, `搜索超时（${limit}ms）`)
        );
        searchCount = res.items?.length || 0;
        collected.push(...(res.items || []));
      } catch (err) {
        // 搜索接口被站点拦截/临时 5xx 时，首页仍可能是好的。
        // 先把搜索错误记下来，继续试首页，避免把可用源整体判死。
        searchError = err?.message || String(err);
        report.adapterHttpStatus = report.adapterHttpStatus
          || Number(err?.status) || parseHttpStatus(searchError);
      }
    }
    if (!collected.length && caps.home) {
      report.stage = 'home';
      const home = await timed('home', () => withTimeout(adapter.home(), limit, `首页超时（${limit}ms）`));
      collected.push(...(home.items || []));
      if (!collected.length && caps.category && home.classes?.[0]) {
        report.stage = 'category';
        await timed('category', () => withTimeout(
          adapter.category({ id: home.classes[0].id, classId: home.classes[0].id, page: 1 }),
          limit,
          `分类超时（${limit}ms）`
        )).then((list) => collected.push(...(list.items || [])));
      }
    }

    // 搜索词本身可能没结果（比如冷门关键词），不能据此判搜索坏。
    // 首页已出内容时，再用首页真实标题回搜一次，作为搜索能力的可信证据。
    if (caps.search && !searchCount && collected[0]?.title) {
      try {
        const again = await timed('searchAgain', () => withTimeout(
          adapter.search({ keyword: String(collected[0].title).slice(0, 12), page: 1 }),
          limit,
          `搜索回搜超时（${limit}ms）`
        ));
        searchCount = again.items?.length || 0;
        if (searchCount > 0) searchError = '';
      } catch (err) {
        /* 回搜失败不影响列表可用性，保持 0；记录 HTTP 状态供复核参考 */
        report.adapterHttpStatus = report.adapterHttpStatus
          || Number(err?.status) || parseHttpStatus(err?.message);
      }
    }
    report.searchCount = searchCount;
    if (searchError) report.searchError = searchError;
    report.count = collected.length;
    report.sample = collected.slice(0, 3).map((m) => ({
      id: m.id,
      title: m.title,
      cover: m.cover,
      remarks: m.remarks || m.lastChapter || ''
    }));
    report.status = collected.length ? 'alive' : 'empty';

    if (deep && collected[0]) {
      report.detail = await probeDeep(adapter, collected[0], caps, limit, report.timings);
    }
  } catch (err) {
    report.error = err?.message || String(err);
    report.status = /超时/.test(report.error) ? 'timeout' : 'dead';
    if (err?.code) report.code = err.code;
    report.adapterHttpStatus = report.adapterHttpStatus
      || Number(err?.status) || parseHttpStatus(report.error);
  } finally {
    try {
      await adapter?.dispose?.();
    } catch {
      /* ignore */
    }
  }

  // 第二阶段：适配器接口失败且没有拿到内容时，用同一条受控出站出口做 HTTP 复核。
  // 复核自己的网络错误/超时不允许把源改成 dead：证据不足时保留适配器原结论。
  const needsFallback = ['empty', 'dead', 'timeout'].includes(report.status);
  if (needsFallback) {
    const fallback = await runHttpFallback({
      entry,
      collected,
      report,
      started,
      limit,
      fallbackTimeout,
      totalTimeout,
      allowPrivate
    });
    report.http = fallback.http;
    report.fallback = fallback.meta;
    if (fallback.decision?.status) {
      report.status = fallback.decision.status;
      report.degraded = report.status === 'api-degraded';
      report.degradedReason = fallback.decision.reason || '';
    }
  }

  report.ms = Date.now() - started;
  if (report.status === 'alive' && report.ms > Math.max(3000, limit * 0.5)) report.status = 'slow';
  return report;
}

/** 从候选各字段中找一个 http(s) 主页/接口根地址；inline 规则串不是 URL。 */
function entryHomeUrl(entry = {}) {
  const raw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
  const candidate = entry.site
    || entry.url
    || raw.bookSourceUrl
    || raw.rssSourceUrl
    || raw.api
    || entry.endpoint
    || '';
  return /^https?:\/\/[^\s"']+/i.exec(String(candidate).trim())?.[0] || '';
}

/**
 * 可选的媒体/直链证据：优先首条内容封面，其次播放地址；
 * 只有「确实有地址」时才请求。详情深检拿到的 playUrl 也在其中。
 */
function entryMediaUrl(entry, collected = [], report = {}) {
  const first = collected[0] || {};
  const candidate = first.cover
    || first.playUrl
    || report.detail?.playUrl
    || entry.cover
    || entry.mediaUrl
    || '';
  const url = /^https?:\/\/[^\s"']+/i.exec(String(candidate).trim())?.[0] || '';
  // 封面常是图片 CDN，和主页不同源；只记录主机，不把它当成接口同源证据。
  return url;
}

function safeHttpUrl(url) {
  try {
    const u = new URL(url);
    return { host: u.hostname, path: u.pathname.slice(0, 200) || '/' };
  } catch {
    return { host: '', path: '' };
  }
}

function detectContentMarkers(text = '', contentType = '') {
  if (!text) return [];
  if (/image\//i.test(contentType)) return ['image'];
  if (/audio\/|video\/|m3u8|mpegurl/i.test(contentType)) return ['media'];
  const hits = [];
  for (const re of HTTP_MARKERS) {
    if (re.test(text)) hits.push(re.source.replace(/\\s+/g, '').slice(0, 24));
    if (hits.length >= 4) break;
  }
  return hits;
}

async function probeOneHttp(url, { timeout, allowPrivate }) {
  const startedAt = Date.now();
  const target = safeHttpUrl(url);
  try {
    // maxBytes 只取前 4KB：复核只判断状态/长度/标记，不下载页面正文或媒体文件。
    const res = await fetchText(url, {
      timeout,
      maxBytes: FALLBACK_MAX_BYTES,
      acceptHttpErrors: true,
      allowPrivate
    });
    const markers = detectContentMarkers(res.text, res.contentType);
    const contentLength = Number(res.headers?.get?.('content-length'));
    return {
      attempted: true,
      ok: true,
      status: res.status,
      bytes: res.buffer?.length || 0,
      contentLength: Number.isFinite(contentLength) ? contentLength : null,
      contentType: String(res.contentType || '').slice(0, 80),
      markers,
      host: target.host,
      path: target.path,
      ms: Date.now() - startedAt
    };
  } catch (err) {
    const message = String(err?.message || err || '').slice(0, 200);
    const timeoutLike = /timeout|abort|timed out|超时/i.test(message);
    return {
      attempted: true,
      ok: false,
      status: 0,
      bytes: 0,
      contentLength: null,
      contentType: '',
      markers: [],
      host: target.host,
      path: target.path,
      ms: Date.now() - startedAt,
      error: message,
      code: err?.code || '',
      outcome: timeoutLike ? 'timeout' : 'network-error'
    };
  }
}

/**
 * 决定第二阶段结论。关键原则：
 *  - 只有主页明确 404/410（且没有可达媒体地址）才升级为 dead；
 *  - 主页/媒体任一有 HTTP 响应（含 401/403/429/5xx）即「站有响应、接口失败」；
 *  - 复核超时/网络错误且适配器也没有 HTTP 状态证据时，不覆盖原结论（inconclusive）。
 */
function decideFallback({ home, media, adapterHttpStatus, originalStatus, skipped }) {
  if (skipped) {
    return {
      decision: null,
      meta: { attempted: false, skipped: 'total-budget' },
      http: { home: null, media: null, adapterHttpStatus, verdict: 'skipped' }
    };
  }
  const anyResponse = (r) => r?.attempted && r.ok;
  const homeNotFound = home?.attempted && NOT_FOUND_STATUS.has(home.status);
  // 状态码优先：404/410 的错误页即使带正文也不算「主页可达」。
  // 200/401/403/429 等明确 HTTP 响应（含 5xx 源站错误）即证明网络与 HTTP 层有响应；
  // 字节数/标记只写进证据字段，不用于推翻 404/410。
  const homeReachable = home?.attempted && home.ok && (
    REACHABLE_HTTP_STATUS(home.status) || home.status >= 500
  );
  const mediaReachable = media?.attempted && media.ok && (
    REACHABLE_HTTP_STATUS(media.status) || media.status >= 500
  );

  const http = {
    home: home || null,
    media: media || null,
    adapterHttpStatus: adapterHttpStatus || 0,
    verdict: 'inconclusive'
  };

  if (homeNotFound && !mediaReachable) {
    http.verdict = 'not-found';
    return {
      http,
      meta: {
        attempted: true,
        verdict: 'not-found',
        reason: `主页返回 HTTP ${home.status}，且没有可用媒体地址，按站点地址不存在处理`
      },
      decision: {
        status: 'dead',
        reason: `主页 HTTP ${home.status}（${home.host || ''}），二次复核未发现可达媒体地址`
      }
    };
  }

  if (homeReachable || mediaReachable) {
    const via = mediaReachable && !homeReachable ? 'media' : 'home';
    const statuses = [home?.status, media?.status].filter(Boolean).join('/');
    http.verdict = via === 'media' ? 'media-reachable' : 'reachable';
    return {
      http,
      meta: {
        attempted: true,
        verdict: http.verdict,
        via,
        reason: `HTTP 复核在${via === 'media' ? '媒体地址' : '主页'}拿到响应（${statuses || 'unknown'}），但适配器接口未返回可用内容`
      },
      decision: {
        status: 'api-degraded',
        reason: `站点可达但接口失败：${via === 'media' ? '媒体地址' : '主页'} HTTP ${statuses || '未知'}，`
          + `耗时 ${(via === 'media' ? media?.ms : home?.ms) || 0}ms；不自动入库，需人工判断`
      }
    };
  }

  // 没有拿到主页/媒体的成功响应。若适配器错误本身带 5xx，说明接口层曾明确响应，
  // 仍可判为「接口异常但站点有响应证据」；否则保留原状态（可能是 timeout/dead）。
  if (adapterHttpStatus >= 500) {
    http.verdict = 'adapter-server-error';
    return {
      http,
      meta: {
        attempted: true,
        verdict: 'adapter-server-error',
        reason: `适配器阶段收到 HTTP ${adapterHttpStatus}，但二次复核未取得主页证据`
      },
      decision: {
        status: 'api-degraded',
        reason: `适配器接口返回 HTTP ${adapterHttpStatus}；HTTP 复核未完成（${home?.outcome || media?.outcome || 'unknown'}），`
          + '保留站点异常线索，不自动入库'
      }
    };
  }

  http.verdict = 'inconclusive';
  return {
    http,
    meta: {
      attempted: true,
      verdict: 'inconclusive',
      reason: `二次复核未取得可达证据（${home?.error || home?.outcome || 'no-response'}），保留原状态 ${originalStatus}`
    },
    decision: null
  };
}

async function runHttpFallback({
  entry, collected, report, started, limit, fallbackTimeout, totalTimeout, allowPrivate
}) {
  const budget = Number(totalTimeout) > 0
    ? Number(totalTimeout)
    : Math.max(DEFAULT_TOTAL_BUDGET, limit + DEFAULT_FALLBACK_TIMEOUT + 5_000);
  const elapsed = Date.now() - started;
  const remaining = budget - elapsed;
  if (remaining < 500) {
    return decideFallback({
      home: null, media: null,
      adapterHttpStatus: report.adapterHttpStatus,
      originalStatus: report.status,
      skipped: true
    });
  }
  const timeout = Math.min(
    MAX_FALLBACK_TIMEOUT,
    Math.max(800, Number(fallbackTimeout) || DEFAULT_FALLBACK_TIMEOUT),
    Math.max(500, remaining)
  );
  const homeUrl = entryHomeUrl(entry);
  const mediaUrl = entryMediaUrl(entry, collected, report);

  const [home, media] = await Promise.all([
    homeUrl ? probeOneHttp(homeUrl, { timeout, allowPrivate }) : Promise.resolve(null),
    mediaUrl ? probeOneHttp(mediaUrl, { timeout, allowPrivate }) : Promise.resolve(null)
  ]);

  return decideFallback({
    home,
    media,
    adapterHttpStatus: report.adapterHttpStatus,
    originalStatus: report.status,
    skipped: false
  });
}

async function probeDeep(adapter, media, caps, limit, timings = null) {
  const out = { id: media.id, title: media.title, chapters: 0, tocChapters: 0, lines: 0, contentLength: 0, playUrl: '' };
  const mark = (key, fn) => {
    const t = Date.now();
    return Promise.resolve(fn()).finally(() => {
      if (timings) timings[key] = Date.now() - t;
    });
  };
  try {
    // 不同适配器的详情入参不一致：Legado/TVBox 认 id，采集规则 JSON 认 url。
    // 同时传，避免探活把本来正常的规则源误判成「缺少详情地址」。
    const detail = await mark('detail', () =>
      withTimeout(adapter.detail({ id: media.id, url: media.id }), limit, `详情超时（${limit}ms）`)
    );
    out.title = detail.title || out.title;
    out.chapters = detail.chapters?.length || 0;
    out.lines = detail.lines?.length || 0;

    // 详情里的 chapters 只代表「详情接口顺手返回的目录」，不等于 ruleToc 可用。
    // 很多 Legado 源详情正常、目录单独一个接口；不单独打一次 toc，
    // AI 修源会把 toc 坏的源误判成“已验证”，体检报告却仍然是 failed。
    if (caps.toc) {
      try {
        const toc = await mark('toc', () => withTimeout(
          adapter.toc({ id: media.id, book: detail }),
          limit,
          `目录超时（${limit}ms）`
        ));
        out.tocChapters = toc.chapters?.length || 0;
      } catch (err) {
        out.tocError = err.message;
      }
    }

    if (caps.content && detail.chapters?.[0]) {
      const content = await mark('content', () => withTimeout(
        adapter.content({ id: detail.chapters[0].url, chapterUrl: detail.chapters[0].url }),
        limit,
        '正文超时'
      ));
      out.contentLength = content.text?.length || content.images?.length || 0;
    } else if (caps.play) {
      const ep = detail.lines?.[0]?.episodes?.[0];
      if (ep) {
        const play = await mark('play', () => withTimeout(
          adapter.play({ id: ep.url, flag: detail.lines[0].name }),
          limit,
          '播放超时'
        ));
        out.playUrl = play.url || '';
      }
    }
  } catch (err) {
    out.error = err.message;
  }
  return out;
}
