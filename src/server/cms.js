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

export async function handleCms(ctx, url) {
  const q = parseQuery(url);
  const ac = String(q.ac || 'list').toLowerCase();
  const page = Math.max(1, Number(q.pg || q.page) || 1);
  const source = q.source || '';
  const { gateway, registry } = ctx;

  if (ac === 'list' || ac === 'videolist') {
    if (source) {
      const home = await gateway.home(source);
      return { ...pageResponse({ items: home.items || [], page }), class: classesOf(home) };
    }
    // 影视源优先，其次书源/漫画源：只认 video 会让纯书源库返回空 class，壳子直接判站点无内容
    // CMS 也分出口：不认 channel 的壳子只会拿到纯净源，不会漏圣人源
    const pool = registry.list({ enabled: true, channel: String(q.channel || 'pure').toLowerCase() === 'adult' ? 'adult' : 'pure' });
    const rank = { video: 0, comic: 1, novel: 2, audio: 3, rss: 9 };
    const entries = pool
      .filter((e) => (rank[e.mediaType] ?? 9) < 9)
      .sort((a, b) => (rank[a.mediaType] ?? 9) - (rank[b.mediaType] ?? 9));
    const classes = [];
    const lists = [];
    // 串行拉 8 个首页会轻易超过壳子的 10s 超时，这里并发 4，结果仍按源顺序拼
    const rows = await pMap(
      entries.slice(0, 8),
      async (entry) => {
        try {
          const home = await gateway.home(entry.id);
          return {
            classes: (home.classes || []).map((c) => ({
              type_id: `${entry.id}::${c.id}`,
              type_name: `${entry.name}·${c.name}`
            })),
            items: (home.items || []).slice(0, 10).map((item) => ({
              // 聚合模式下 vod_id 必须带源前缀，客户端回传 ids 时才能定位到源
              ...vodOf(item),
              vod_id: `${entry.id}::${item.id}`
            }))
          };
        } catch {
          return { classes: [], items: [] };
        }
      },
      4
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
      try {
        const detail = await gateway.detail(srcId, { id: vodId });
        list.push(vodOf(detail));
      } catch {
        /* 跳过失败的条目 */
      }
    }
    return { list, page: 1, pagecount: 1, limit: list.length, total: list.length };
  }

  if (q.wd) {
    const data = await gateway.search({
      keyword: q.wd,
      page,
      sources: source ? [source] : undefined,
      limit: 30
    });
    const out = pageResponse({ items: data.items, page, pageCount: page, total: data.total });
    if (!source) out.list = out.list.map((v, i) => ({ ...v, vod_id: `${data.items[i]?.sourceId || ''}::${v.vod_id}` }));
    return out;
  }

  // 分类
  const tid = String(q.t || q.type || '');
  if (!tid) throw new AppError(ErrorCode.BAD_REQUEST, '缺少分类 t', 400);

  if (source) {
    const data = await gateway.category(source, { classId: tid, page });
    return pageResponse(data);
  }

  // 聚合模式：type_id 形如 "<sourceId>::<classId>"
  const [srcId, classId] = splitId(tid, '');
  if (!srcId) throw new AppError(ErrorCode.BAD_REQUEST, '分类 id 需为 <source>::<class>', 400);
  const data = await gateway.category(srcId, { classId, page });
  return pageResponse(data);
}

function splitId(value, fallbackSource) {
  const text = String(value || '');
  const idx = text.indexOf('::');
  if (idx > 0) return [text.slice(0, idx), text.slice(idx + 2)];
  return [fallbackSource, text];
}
