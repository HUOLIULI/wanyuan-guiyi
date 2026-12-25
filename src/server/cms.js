/**
 * TVBox CMS 兼容层：/api.php/provide/vod
 *
 * 面向只认 CMS 采集协议的老壳子（TVBox / 影视仓等）。
 * 不带 source 参数时聚合全部影视类源；带 source 时只查该源。
 */
import { parseQuery } from './http.js';
import { vodOf, pageResponse, classesOf } from './t4.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { pMap } from '../repo/probe.js';
import { profileAllowsEntry } from './profiles.js';

export async function handleCms(ctx, url, { profile = null, token = '' } = {}) {
  const q = parseQuery(url);
  const ac = String(q.ac || 'list').toLowerCase();
  const page = Math.max(1, Number(q.pg || q.page) || 1);
  const source = q.source || '';
  const { gateway, registry } = ctx;
  // 配置档是只读纯净订阅：CMS 也必须按同一套谓词筛源。
  // 以前这里完全不看 profile，配置档令牌走 /api.php/provide/vod/<token>
  // 能列出全池，等于把逐源范围绕过去了。
  const askedAdult = String(q.channel || '').toLowerCase() === 'adult';
  const pool = registry.list({ enabled: true, channel: profile || !askedAdult ? 'pure' : 'adult' });
  const allowed = profile ? pool.filter((e) => profileAllowsEntry(profile, e)) : pool;
  const allowedIds = new Set(allowed.map((e) => e.id));
  const assertAllowed = (id) => {
    const key = String(id || '');
    if (profile && (!key || !allowedIds.has(key))) {
      throw new AppError(ErrorCode.FORBIDDEN, '该源不在当前配置档范围内', 403);
    }
    return key;
  };
  if (source) assertAllowed(source);

  // TVBox 的标准搜索是 `ac=videolist&wd=关键词`，不是裸 `?wd=`。
  // 旧实现先判断 ac=list/videolist，搜索请求会直接掉进目录分支，永远返回首页。
  if (q.wd) {
    if (profile && !source && !allowed.length) {
      return pageResponse({ items: [], page, pageCount: 1, total: 0 });
    }
    const data = await gateway.search({
      keyword: q.wd,
      page,
      sources: source ? [source] : (profile ? allowed.map((e) => e.id) : undefined),
      // CMS 是影视壳子的出口，搜索先只取 video；否则小说源会排在最前面，
      // 老壳子拿到一堆书却点不出影片。
      mediaType: source ? undefined : 'video',
      limit: 30,
      // TVBox 老壳子的搜索超时通常 10 秒；18 秒的全量预算会让它先断开。
      deadlineMs: Number(ctx.config?.cmsSearchDeadlineMs) || 6_000
    });
    const out = pageResponse({ items: data.items, page, pageCount: page, total: data.total });
    if (!source) out.list = out.list.map((v, i) => ({ ...v, vod_id: `${data.items[i]?.sourceId || ''}::${v.vod_id}` }));
    return out;
  }

  if (ac === 'list' || ac === 'videolist') {
    if (source) {
      const home = await gateway.home(source);
      return { ...pageResponse({ items: home.items || [], page }), class: classesOf(home) };
    }
    // 影视源优先，其次书源/漫画源：只认 video 会让纯书源库返回空 class，壳子直接判站点无内容
    // CMS 也分出口：不认 channel 的壳子只会拿到纯净源，不会漏圣人源
    const rank = { video: 0, comic: 1, novel: 2, audio: 3, rss: 9 };
    const entries = allowed
      .filter((e) => (rank[e.mediaType] ?? 9) < 9)
      .sort((a, b) => (rank[a.mediaType] ?? 9) - (rank[b.mediaType] ?? 9));
    const classes = [];
    const lists = [];
    // 以前固定 8 个源 × 10 条，老壳子首页看起来「只有 80 部」。
    // 改成可配置的 24 × 20；仍然限并发、限总量，避免把老 TVBox 的 10 秒超时拖爆。
    const sourceLimit = Math.max(1, Math.min(80, Number(ctx.config?.cmsSourceLimit) || 20));
    const perSource = Math.max(1, Math.min(50, Number(ctx.config?.cmsItemsPerSource) || 20));
    const rows = await pMap(
      entries.slice(0, sourceLimit),
      async (entry) => {
        try {
          const home = await gateway.home(entry.id);
          return {
            classes: (home.classes || []).map((c) => ({
              type_id: `${entry.id}::${c.id}`,
              type_name: `${entry.name}·${c.name}`
            })),
            items: (home.items || []).slice(0, perSource).map((item) => ({
              // 聚合模式下 vod_id 必须带源前缀，客户端回传 ids 时才能定位到源
              ...vodOf(item),
              vod_id: `${entry.id}::${item.id}`
            }))
          };
        } catch {
          return { classes: [], items: [] };
        }
      },
      Math.max(2, Math.min(8, Number(ctx.config?.cmsConcurrency) || 8))
    );
    for (const row of rows) {
      classes.push(...row.classes);
      lists.push(...row.items);
    }
    return { class: classes, list: lists, page: 1, pagecount: 1, limit: lists.length, total: lists.length };
  }

  if (q.ids !== undefined) {
    const ids = String(q.ids).split(',');
    const list = [];
    for (const id of ids) {
      const [srcId, vodId] = splitId(id, source);
      if (!srcId || !vodId) continue;
      if (profile && !allowedIds.has(srcId)) continue;
      try {
        const detail = await gateway.detail(srcId, { id: vodId });
        list.push(vodOf(detail));
      } catch {
        /* 跳过失败的条目 */
      }
    }
    return { list, page: 1, pagecount: 1, limit: list.length, total: list.length };
  }

  // 分类
  const tid = String(q.t || q.type || '');
  if (!tid) throw new AppError(ErrorCode.BAD_REQUEST, '缺少分类 t', 400);

  if (source) {
    assertAllowed(source);
    const data = await gateway.category(source, { classId: tid, page });
    return pageResponse(data);
  }

  // 聚合模式：type_id 形如 "<sourceId>::<classId>"
  const [srcId, classId] = splitId(tid, '');
  if (!srcId) throw new AppError(ErrorCode.BAD_REQUEST, '分类 id 需为 <source>::<class>', 400);
  if (profile && !allowedIds.has(srcId)) {
    throw new AppError(ErrorCode.FORBIDDEN, '该源不在当前配置档范围内', 403);
  }
  const data = await gateway.category(srcId, { classId, page });
  return pageResponse(data);
}

function splitId(value, fallbackSource) {
  const text = String(value || '');
  const idx = text.indexOf('::');
  if (idx > 0) return [text.slice(0, idx), text.slice(idx + 2)];
  return [fallbackSource, text];
}
