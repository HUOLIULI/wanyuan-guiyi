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

const DEFAULT_TIMEOUT = 15_000;
const MIN_LIMIT = 12_000;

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
 * @returns {Promise<{id,status,stage,ms,count,searchCount,searchError,caps,sample,detail,error}>}
 *   status: alive | slow | empty | timeout | dead
 */
export async function probeEntry(entry, { logger = null, config = {}, timeout, deep = false, keyword = '测试' } = {}) {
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
    error: ''
  };
  const started = Date.now();
  let adapter = null;
  let searchCount = 0;
  let searchError = '';

  try {
    const prepared = prepareEntry(entry);
    report.engine = prepared.engine;
    adapter = createAdapter(prepared, { logger, config });
    await withTimeout(adapter.init(), limit, `初始化超时（${limit}ms）`);

    const caps = adapter.capabilities();
    report.caps = caps;
    const collected = [];

    if (caps.search) {
      report.stage = 'search';
      report.keyword = keyword;
      try {
        const res = await withTimeout(adapter.search({ keyword, page: 1 }), limit, `搜索超时（${limit}ms）`);
        searchCount = res.items?.length || 0;
        collected.push(...(res.items || []));
      } catch (err) {
        // 搜索接口被站点拦截/临时 5xx 时，首页仍可能是好的。
        // 先把搜索错误记下来，继续试首页，避免把可用源整体判死。
        searchError = err?.message || String(err);
      }
    }
    if (!collected.length && caps.home) {
      report.stage = 'home';
      const home = await withTimeout(adapter.home(), limit, `首页超时（${limit}ms）`);
      collected.push(...(home.items || []));
      if (!collected.length && caps.category && home.classes?.[0]) {
        report.stage = 'category';
        const list = await withTimeout(
          adapter.category({ id: home.classes[0].id, classId: home.classes[0].id, page: 1 }),
          limit,
          `分类超时（${limit}ms）`
        );
        collected.push(...(list.items || []));
      }
    }

    // 搜索词本身可能没结果（比如冷门关键词），不能据此判搜索坏。
    // 首页已出内容时，再用首页真实标题回搜一次，作为搜索能力的可信证据。
    if (caps.search && !searchCount && collected[0]?.title) {
      try {
        const again = await withTimeout(
          adapter.search({ keyword: String(collected[0].title).slice(0, 12), page: 1 }),
          limit,
          `搜索回搜超时（${limit}ms）`
        );
        searchCount = again.items?.length || 0;
        if (searchCount > 0) searchError = '';
      } catch {
        /* 回搜失败不影响列表可用性，保持 0 */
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
      report.detail = await probeDeep(adapter, collected[0], caps, limit);
    }
  } catch (err) {
    report.error = err?.message || String(err);
    report.status = /超时/.test(report.error) ? 'timeout' : 'dead';
    if (err?.code) report.code = err.code;
  } finally {
    try {
      await adapter?.dispose?.();
    } catch {
      /* ignore */
    }
  }

  report.ms = Date.now() - started;
  if (report.status === 'alive' && report.ms > Math.max(3000, limit * 0.5)) report.status = 'slow';
  return report;
}

async function probeDeep(adapter, media, caps, limit) {
  const out = { id: media.id, title: media.title, chapters: 0, tocChapters: 0, lines: 0, contentLength: 0, playUrl: '' };
  try {
    // 不同适配器的详情入参不一致：Legado/TVBox 认 id，采集规则 JSON 认 url。
    // 同时传，避免探活把本来正常的规则源误判成「缺少详情地址」。
    const detail = await withTimeout(adapter.detail({ id: media.id, url: media.id }), limit, `详情超时（${limit}ms）`);
    out.title = detail.title || out.title;
    out.chapters = detail.chapters?.length || 0;
    out.lines = detail.lines?.length || 0;

    // 详情里的 chapters 只代表「详情接口顺手返回的目录」，不等于 ruleToc 可用。
    // 很多 Legado 源详情正常、目录单独一个接口；不单独打一次 toc，
    // AI 修源会把 toc 坏的源误判成“已验证”，体检报告却仍然是 failed。
    if (caps.toc) {
      try {
        const toc = await withTimeout(
          adapter.toc({ id: media.id, book: detail }),
          limit,
          `目录超时（${limit}ms）`
        );
        out.tocChapters = toc.chapters?.length || 0;
      } catch (err) {
        out.tocError = err.message;
      }
    }

    if (caps.content && detail.chapters?.[0]) {
      const content = await withTimeout(
        adapter.content({ id: detail.chapters[0].url, chapterUrl: detail.chapters[0].url }),
        limit,
        '正文超时'
      );
      out.contentLength = content.text?.length || content.images?.length || 0;
    } else if (caps.play) {
      const ep = detail.lines?.[0]?.episodes?.[0];
      if (ep) {
        const play = await withTimeout(
          adapter.play({ id: ep.url, flag: detail.lines[0].name }),
          limit,
          '播放超时'
        );
        out.playUrl = play.url || '';
      }
    }
  } catch (err) {
    out.error = err.message;
  }
  return out;
}

/** 简单并发池，保持结果顺序。 */
export async function pMap(items, worker, concurrency = 4) {
  const list = [...items];
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor++;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}
