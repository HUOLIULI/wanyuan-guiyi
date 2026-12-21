/**
 * 体检里的搜索证据与“搜不到”归因。
 *
 * 这些函数只依赖单条 entry 和 gateway，不碰体检文件读写；单独放一处，
 * 体检主流程只负责调度、合并和落盘。
 */
import { healthScore } from '../../core/quality.js';

/** 体检里「播放证据」是另一组字段；基础体检/复检不跑播放，不能把上一轮已经验证过的播放结果冲掉。 */
export function playEvidenceOf(row = {}) {
  const out = {};
  for (const key of ['play', 'playOk', 'playStatus', 'playMs', 'playBytes', 'playHost', 'playKind', 'playError', 'playAt']) {
    if (row && row[key] !== undefined) out[key] = row[key];
  }
  return out;
}

/** 体检里「搜索证据」是一组字段，浅检/复检不能把它们冲掉，否则 T4 的 searchable 会重新弹回 1。 */
export function searchEvidenceOf(row = {}) {
  const out = {};
  for (const key of ['search', 'searchKw', 'searchError', 'searchTried', 'searchNote']) {
    if (row && row[key] !== undefined) out[key] = row[key];
  }
  return out;
}

/**
 * 按实际跑完的步骤重算「这条源现在到底行不行」。
 *
 * 以前的 ok 只看首屏有没有分类或条目：源首页挂着分类、点进去全是空，
 * 照样是绿的。deep 体检明明跑了搜索/分类/翻页/详情/正文，失败结果却只进
 * steps 给报告看，不回到 ok 上——绿标和实际可用性脱钩，等于假绿。
 * 现在有一步真失败（不是 skipped）就是红，并把失败的步骤名记在 fail 里，
 * 前端能直接显示「哪一步挂的」。
 */
export function settleRow(row) {
  if (!row) return row;
  const fail = [];
  // 首屏和分类都没条目：源打不开内容
  if (!(row.items > 0) && !(row.classes > 0)) fail.push('home');
  // 分类页：空 / 取不到 / 第二页和第一页一模一样（前者站点没内容，后者地址没拼页码）
  if (['empty', 'nofetch', 'dup', 'param'].includes(row.paging)) fail.push('paging');
  if (row.detailFail) fail.push('detail');
  // 有章节链接却解析不出来才算我们的问题；站上本来没目录（site）不背这个锅
  if (row.chapters === 0 && row.tocWhy === 'rule') fail.push('toc');
  if (row.body === 0 && row.unsupported !== 'webjs') fail.push('content');
  // 搜索 0 条但首页有内容：这是搜索能力失败，不是整条源死了。
  // 必须写进 fail/deepFail，报告和修复队列才能看到；但不能进 hardFail 直接掉 T4。
  if (Number(row.items) > 0 && Number(row.search) === 0) fail.push('search');
  // 翻页/搜索都是站点侧能力（很多小说站/采集站本来就只给一页），不能因为“第二页空”
  // 或搜索 0 条把整条源判死；否则一次深度体检就会把 T4 从 203 条打到 150 条。
  // 保留 fail 供报告展示，但 ok 只由硬失败决定；deepOk/deepFail 单独记录严格结论。
  const hardFail = fail.filter((f) => f !== 'paging' && f !== 'search');
  row.ok = hardFail.length === 0;
  row.fail = fail;
  row.hardFail = hardFail;
  row.deepFail = fail;
  row.deepOk = fail.length === 0;
  row.score = healthScore(row);
  return row;
}

/**
 * 探活状态的唯一口径。
 * slow 是「能连上、能出东西，只是慢」，属于可用但降级；empty 是「能跑通、一条不出」，
 * 不能因为接口没抛错就当活源。dead 只有明确不通才允许进入删除队列。
 */
export function probeVerdict(status) {
  const ok = status === 'alive' || status === 'slow';
  return { ok, degraded: status === 'slow', dead: status === 'dead' };
}

/**
 * 「搜不到」到底是哪种搜不到——纯函数，方便测。
 *
 * 一开始我按「页面多大」分了四类（能搜到/规则不对/被挡/搜不动），实测发现分不开：
 * 小海苔的搜索页是 3KB 的「搜索结果 1/1」空壳，说什么词都这样；这种页面跟「规则写错」
 * 在字节层面长得一模一样，硬判成「规则不对」会误导人去删源。
 *
 * 改成拿首页当基准——首页有条目说明源本身能用，那搜索不通就是搜索这一条链路的事：
 *   works       搜到了，原来的 0 是误判（关键词选错、或重试报错）
 *   searchOnly  首页正常、搜索 0 条：源能看书，只是这站搜不出东西，别删
 *   down        首页也拿不到，站点大概率挂了
 *   unsupported 这个源根本没配搜索
 */
export function classifySearchProbe(rows = [], { homeCount = null } = {}) {
  const list = rows.filter(Boolean);
  const hit = list.find((r) => Number(r.total) > 0);
  if (hit) return { verdict: 'works', hit, homeCount };

  const biggest = list.reduce((m, r) => Math.max(m, Number(r.rawLen) || 0), 0);
  if (list.length && list.every((r) => r.error)) {
    // 「不支持搜索」是引擎明说没这个能力（订阅源、部分影视源），不是站点挂了
    const allUnsupported = list.every((r) => /不支持|unsupported/i.test(String(r.error)));
    return {
      verdict: allUnsupported ? 'unsupported' : 'down',
      hit: null,
      biggest,
      homeCount,
      error: list[0].error
    };
  }
  if (homeCount === null) return { verdict: 'none', hit: null, biggest, homeCount };
  if (homeCount > 0) return { verdict: 'searchOnly', hit: null, biggest, homeCount };
  return { verdict: 'down', hit: null, biggest, homeCount };
}

/**
 * 搜索实测：换几个词当场搜一遍，告诉用户「这站真没这本书」还是「它把我挡了」。
 * 光看体检的 0 条没法分辨，而这两种情况的处置正好相反（一个留着，一个修）。
 */
export async function probeSearch(ctx, entry, { keywords = [], limit = 5 } = {}) {
  const id = entry.id;
  // 猫源的搜索不走 searchUrl，而是由适配器直接发站内搜索；不能按「没写 searchUrl」判成不支持。
  if (!String(entry.raw?.searchUrl || '').trim() && entry.engine !== 'catvod') {
    return { id, name: entry.name, verdict: 'unsupported', note: '这个源没有搜索能力', rows: [] };
  }
  // 首页顺手拿两样：第一个书名当搜索词，条目数当「源本身还能不能用」的基准。
  // 这一步本来就要走（不然没词可搜），所以判定 searchOnly 不多花请求
  // 首页也会抖：同一个源刚才回 12 条，连着再请求一次可能就空。
  // 一次空不算数，等一下重试一次，不然会把好源标成「站点挂了」
  let home = await ctx.gateway.home(id).catch(() => null);
  if (!Array.isArray(home?.items) || !home.items.length) {
    await new Promise((r) => setTimeout(r, 600));
    home = (await ctx.gateway.home(id).catch(() => null)) || home;
  }
  let homeCount = Array.isArray(home?.items) ? home.items.length : 0;
  let sampleTitle = String(home?.items?.[0]?.title || '');

  // 猫源经常首页只有分类、没有条目：拿分类第一页的片名当搜索样本。
  if (!sampleTitle && entry.engine === 'catvod') {
    const classId = home?.classes?.[0]?.id;
    if (classId !== undefined && classId !== null && String(classId) !== '') {
      const p1 = await ctx.gateway.category(id, { classId, page: 1 }).catch(() => null);
      if (Array.isArray(p1?.items) && p1.items.length) {
        sampleTitle = String(p1.items[0]?.title || '');
        homeCount = Math.max(homeCount, p1.items.length);
      }
    }
  }

  let kws = keywords.map((k) => String(k || '').trim()).filter(Boolean);
  if (!kws.length) {
    // 关键词优先用首页第一本书的完整书名：首页能解析出这本书，说明站点确实有它，
    // 拿它去搜还搜不到，就不是「没这本书」，而是站点搜索这条链路的事。
    // 取前两个字当备选（有些站的书名带长注释），再补一个大众词兜底
    const t = String(sampleTitle || '')
      .replace(/[\s《》\[\]【】()（）]/g, '')
      .replace(/[（(\[【].*$/, '');
    const fallback = entry.engine === 'catvod' && entry.mediaType === 'video' ? '庆余年' : '斗罗';
    kws = [...new Set([t.slice(0, 12), t.slice(0, 2), fallback].filter((x) => x && x.length >= 2))].slice(0, 3);
  }
  const fallback = entry.engine === 'catvod' && entry.mediaType === 'video' ? '庆余年' : '斗罗';
  if (!kws.length) kws = [fallback];

  const rows = [];
  for (const kw of kws) {
    const started = Date.now();
    const r = await ctx.gateway
      .search({ keyword: kw, sources: [id], limit })
      .catch((err) => ({ total: 0, sources: [{ error: err.message }] }));
    const src = (r.sources || [])[0] || {};
    rows.push({
      kw,
      total: Number(r.total) || 0,
      rawLen: Number(src.rawLen) || 0,
      ms: Date.now() - started,
      error: src.error || ''
    });
  }

  const { verdict, hit, biggest, error } = classifySearchProbe(rows, { homeCount });
  // 同样是 0 条，回 1KB 的是空结果页，回 20KB+ 的是回了一整页却没有条目；
  // 这个只用来描述现象，不拿它推断「谁的规则坏了」——页面里没条目，两种原因分不开
  const hint = verdict === 'searchOnly' ? (biggest >= 8000 ? 'bulk' : 'empty') : '';
  const kb = biggest ? `${Math.round(biggest / 1024)}KB` : '';
  let note;
  if (verdict === 'works') {
    note = `能搜到：「${hit.kw}」${hit.total} 条`;
  } else if (verdict === 'searchOnly' || verdict === 'none') {
    // 关键词取自首页书名（站点自己展示的书），连它都搜不到，就该怪站点搜索链路，不该怪解析规则
    note = `首页正常（${homeCount} 条），拿首页那本书的书名也搜不到，搜索回了 ${kb || '空'}：这站搜索链路本身不通，别删`;
  } else if (verdict === 'unsupported') {
    note = `这个源没有搜索能力${error ? '：' + error : ''}`;
  } else {
    note = `首页也拿不到东西${error ? '：' + error : ''}，站点大概率挂了`;
  }
  return { id, name: entry.name, verdict, hint, note, keywords: kws, rows, hit: hit || null, biggest, homeCount };
}
