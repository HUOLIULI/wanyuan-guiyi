/**
 * 诊断与体检：给「壳子里点进去是空的」这类问题一个能自己查的入口。
 *
 *   GET /diag?t=<key|源id>   单源五步冒烟（home → category → detail → 正文），带每步耗时
 *   GET /health-report        所有源的最近体检结果（缓存）
 *   GET /health-report?refresh=1  现场跑一遍（并发 4，写盘 .runtime/health.json）
 *
 * /t4.json 默认会按这份结果过滤：体检明确的失败源不出现在配置里；?quality=all 可看全量，
 * 免得壳子里一堆点进去空白的源。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from '../core/atomic.js';
import path from 'node:path';
import { t4KeyOf } from './t4.js';
import { pMap, probeEntry } from '../repo/probe.js';
import { boardOf } from '../core/registry.js';
import { healthScore, isTrustedQuality, playbackTrusted, qualityOf, summarizeDispositions, summarizeFailures, summarizeRepairGroups, summarizeRepairPlan } from '../core/quality.js';
import { readJsonBody } from './http.js';
import { probePlayback, playHost } from '../core/play-probe.js';

const STEP_TIMEOUT = 12_000;

function withTimeout(task, ms = STEP_TIMEOUT) {
  let timer = null;
  return Promise.race([
    Promise.resolve().then(task),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`超时 ${ms}ms`)), ms);
      timer.unref?.();
    })
  ]).finally(() => timer && clearTimeout(timer));
}

function findEntry(registry, raw) {
  const text = String(raw || '');
  if (!text) return null;
  const list = registry.list({ enabled: true });
  return (
    list.find((e) => e.id === text) ||
    list.find((e) => t4KeyOf(e.id) === text) ||
    list.find((e) => t4KeyOf(e.id, 10) === text) ||
    null
  );
}

/** 单源五步冒烟：任何一步失败都不中断，按顺序把问题定位到具体环节。 */
export async function diagSource(ctx, entry) {
  const { gateway } = ctx;
  const id = entry.id;
  const steps = [];

  const step = async (name, fn, summary, isValid) => {
    const started = Date.now();
    try {
      const value = await withTimeout(fn);
      const text = summary ? summary(value) : '';
      // 有分类却一条都取不到，就是「点进去空白」本身，不能算通过
      const bad = isValid && !isValid(value);
      steps.push({
        name,
        ok: !bad,
        ms: Date.now() - started,
        summary: text,
        ...(bad ? { error: `${text}（空结果）` } : {})
      });
      return value;
    } catch (err) {
      steps.push({ name, ok: false, ms: Date.now() - started, error: err.message });
      return null;
    }
  };

  const home = await step(
    'home',
    () => gateway.home(id, { skipCache: true }),
    (h) => `分类 ${h.classes?.length || 0} · 首屏 ${h.items?.length || 0} 条`,
    // 分类和条目全都没有，等于这个源打不开内容，不能算通过
    (h) => (h.classes?.length || 0) + (h.items?.length || 0) > 0
  );

  // 搜索单独一步：它能回答「这个源到底搜不搜得到东西」，
  // 而这恰恰是用户最容易感觉到、也最难自己判断的一项
  if (String(entry.raw?.searchUrl || '').trim() && home?.items?.length) {
    const t = String(home.items[0].title || '').replace(/[\s《》\[\]【】()（）]/g, '');
    const kws = [...new Set([t.slice(0, 2), '斗罗'].filter((x) => x && x.length >= 2))];
    await step(
      'search',
      async () => {
        const tried = [];
        for (const kw of kws) {
          const r = await gateway.search({ keyword: kw, sources: [id], limit: 5 });
          tried.push({ kw, total: r.total, err: (r.sources || [])[0]?.error || '' });
          if (r.total > 0) return { kw, total: r.total, tried };
        }
        return { kw: kws[kws.length - 1], total: 0, tried };
      },
      (r) => (r.total ? `「${r.kw}」→ ${r.total} 条` : `「${r.kw}」→ 0 条${r.tried.map((x) => x.err).filter(Boolean).slice(0, 1).join('') ? '（' + r.tried.map((x) => x.err).filter(Boolean)[0] + '）' : ''}`),
      (r) => r.total > 0
    );
  }

  const classId = home?.classes?.[0]?.id;
  const category = classId
    ? await step(
        'category',
        () => gateway.category(id, { classId, page: 1 }),
        (d) => `分类「${home.classes[0].name}」→ ${d.items?.length || 0} 条`,
        (d) => (d.items?.length || 0) > 0
      )
    : (steps.push({ name: 'category', ok: false, skipped: true, ms: 0, error: '源没有分类，跳过' }), null);

  // 翻页是不是真的能翻：壳子里「点第二页还是第一页」是最常见的一类反馈，
  // 一半以上是站点本身不支持（静态页、域名迁到首页），得让用户看得见
  if (classId && (category?.items?.length || 0) > 0) {
    await step(
      'paging',
      async () => {
        const p2 = await gateway.category(id, { classId, page: 2 });
        const a = new Set((category.items || []).map((x) => String(x.id)));
        const b = (p2.items || []).map((x) => String(x.id));
        const dup = b.filter((x) => a.has(x)).length;
        return { got: b.length, dup };
      },
      (r) => (r.got === 0 ? '第二页空（站点可能只有一页）' : r.dup === r.got ? `第二页与首页相同 ${r.got} 条（站点侧）` : `第二页 ${r.got} 条，新内容 ${r.got - r.dup} 条`),
      (r) => r.got > 0
    );
  }

  const first = (category?.items || home?.items || [])[0];
  const detail = first
    ? await step(
        'detail',
        () => gateway.detail(id, { id: first.id }),
        (d) => {
          const n = d.chapters?.length || 0;
          if (n) return `《${d.title || first.title || ''}》${n} 章/集`;
          // 0 章要说清是谁的锅：站上本来没目录（修不动）还是我们没解析出来（能修）
          const why = d.tocDiag?.kind === 'site' ? ' · 站上无目录' : d.tocDiag?.kind === 'rule' ? ' · 目录规则待修' : '';
          return `《${d.title || first.title || ''}》0 章/集${why}`;
        }
      )
    : (steps.push({ name: 'detail', ok: false, skipped: true, ms: 0, error: '没有条目可取，跳过' }), null);

  const chapter = detail?.chapters?.[0];
  if (chapter) {
    await step(
      'content',
      () => gateway.content(id, { id: chapter.url || chapter.id, chapterUrl: chapter.url || chapter.id }),
      (c) => {
        if (c.type === 'image') return `图片 ${c.images?.length || 0} 张`;
        if (c.type === 'audio') return '音频地址';
        return `正文 ${(c.text || '').length} 字`;
      }
    );
  } else {
    steps.push({ name: 'content', ok: false, skipped: true, error: '没有章节可取，跳过' });
  }

  const failed = steps.filter((s) => !s.ok && !s.skipped);
  return {
    source: { id, name: entry.name, mediaType: entry.mediaType, engine: entry.engine, key: t4KeyOf(id) },
    ok: failed.length === 0,
    totalMs: steps.reduce((n, s) => n + (s.ms || 0), 0),
    steps
  };
}

/**
 * 体检结果落在 config 目录旁边，不再依赖 process.cwd()。
 * 绿色包可能从任意目录启动，旧实现用 cwd 拼路径，换个目录启动就「体检结果全没了」，
 * 定时停源这类自动化也就会拿着空数据做判断。
 */
function healthFile(ctx = null) {
  const dir = ctx?.configDir || path.resolve(process.cwd(), '.runtime');
  return path.join(dir, 'health.json');
}

/** 老位置（cwd/.runtime/health.json）：只读一次做迁移，之后以新位置为准。 */
function legacyHealthFile() {
  return path.resolve(process.cwd(), '.runtime', 'health.json');
}

function pickEntry(entry) {
  return {
    name: entry.name,
    mediaType: entry.mediaType,
    engine: entry.engine,
    key: t4KeyOf(entry.id)
  };
}

/**
 * 源注释里常写明「站内搜索有人机验证/验证码」。这不是我们没处理，
 * 是站点侧门槛；体检把它带出来，归因才能落到「站点限制」而不是「搜索规则坏」。
 * 只截一小段证据，不把整段书源注释塞进 health.json。
 */
function siteLimitNote(entry) {
  const text = String(entry?.raw?.bookSourceComment || '');
  const m = /验证码|captcha|challenge|人机验证|滑块|访问验证/i.exec(text);
  if (!m) return '';
  const start = Math.max(0, m.index - 40);
  return text.slice(start, Math.min(text.length, start + 160)).replace(/\s+/g, ' ').trim();
}

// 这类源的 home 是脚本里写死的分类表，不发请求也算「有分类」，
// 只看 home 会把过期源全判成绿的。它们必须走 probeEntry 真跑到搜索。
const SCRIPT_ENGINES = new Set(['drpy2', 'drpy3', 'tvbox-py']);

async function checkOne(ctx, entry, deep = false) {
  const started = Date.now();
  if (SCRIPT_ENGINES.has(entry.engine)) return checkScript(ctx, entry, deep);
  // 需要 WebView 的源（@webjs:）先记一笔，正文那步失败时按「跑不了」处理，不算「能修的坏」
  const needsWebview = Boolean(entry.needsWebview);
  try {
    // skipCache：体检要的是「现在还行不行」。不跳过 TTL 缓存的话，刚打开过的源
    // 3ms 就「通过」，报告上看着一片绿，壳子里点进去还是空白
    let home = null;
    let firstErr = null;
    let retried = false;
    try {
      home = await withTimeout(() => ctx.gateway.home(entry.id, { skipCache: true }), 15_000);
    } catch (err) {
      firstErr = err;
    }
    // 首屏偶发超时/空页是站点抖动，不是源坏：隔 600ms 再取一次，
    // 只有连续两次都拿不到才落失败。报告里用 retried 标出这次是重试后才好的。
    if (!home || !((home.classes?.length || 0) + (home.items?.length || 0))) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      const again = await withTimeout(() => ctx.gateway.home(entry.id, { skipCache: true }), 15_000).catch(() => null);
      if (again && ((again.classes?.length || 0) + (again.items?.length || 0)) > 0) {
        home = again;
        retried = true;
      }
    }
    if (!home) throw firstErr || new Error('首屏连续两次为空');
    const classes = home.classes?.length || 0;
    const items = home.items?.length || 0;
    const row = {
      id: entry.id,
      ...pickEntry(entry),
      ok: classes + items > 0,
      ms: Date.now() - started,
      classes,
      items,
      at: Date.now(),
      retried: retried || undefined,
      // 首屏样本给 AI 分类用：只靠站名很难分清「听书站」和「小说站」
      samples: (home.items || []).slice(0, 8).map((x) => String(x?.title || '').trim()).filter(Boolean),
      sampleClasses: (home.classes || []).slice(0, 10).map((x) => String(x?.name || x?.title || '').trim()).filter(Boolean),
      // 传给深检，正文那步据此区分「跑不了」与「规则坏」
      needsWebview,
      ...(siteLimitNote(entry) ? { siteNote: siteLimitNote(entry) } : {})
    };
    if (deep && row.ok) {
      await deepFill(ctx, entry, home, row);
    }
    // 不管深检还是快检都按实际拿到的字段重算一次：首屏为空却没有任何 fail
    // 是旧报告里 153 条「红得没原因」的来源，归因面板会因此漏掉最大一类。
    settleRow(row);
    return row;
  } catch (err) {
    return { id: entry.id, ...pickEntry(entry), ok: false, ms: Date.now() - started, error: err.message, at: Date.now() };
  }
}

/**
 * 脚本类源的体检：不复用 gateway.home，直接跑 probeEntry（init/home/category/search）。
 * 慢一些，但「3ms 通过」那种假绿不会再出现。
 */
async function checkScript(ctx, entry, deep = false) {
  // probeEntry 默认用「测试」当关键词，很多影视源对这个词本来就没有结果。
  // 影视用「庆余年」、阅读/听书用「斗罗」，命中率更高；列表仍由 probeEntry 自己决定是否回退首页。
  const keyword = entry.mediaType === 'video' ? '庆余年' : '斗罗';
  let report = await probeEntry(entry, { keyword, config: ctx.config, logger: ctx.logger, deep });
  // 单关键词探活会误杀：优酷用「庆余年」搜 0 条，用「斗罗」能出 18 条。
  // 只有 empty 才换词重试；dead/timeout 重试没有意义，反而拖慢全量体检。
  if (report.status === 'empty') {
    const alt = entry.mediaType === 'video' ? '斗罗' : '庆余年';
    const second = await probeEntry(entry, { keyword: alt, config: ctx.config, logger: ctx.logger, deep }).catch(() => null);
    if (second?.count) report = second;
  }
  const verdict = probeVerdict(report.status);
  const row = {
    id: entry.id,
    ...pickEntry(entry),
    // 「能跑」不等于「能用」：empty（能跑但一条不出）不算通过；slow 可用但降级。
    ok: verdict.ok,
    degraded: verdict.degraded,
    fail: verdict.ok ? [] : [report.stage || 'probe'],
    ms: report.ms,
    classes: report.caps?.category ? 1 : 0,
    items: report.count,
    keyword: report.keyword || keyword,
    searchKw: report.count ? report.keyword || keyword : undefined,
    stage: report.stage,
    status: report.status,
    error: report.error || '',
    checked: deep ? 'probe' : 'probe-lite',
    ...(siteLimitNote(entry) ? { siteNote: siteLimitNote(entry) } : {}),
    // 脚本类源没有走 deepFill，但 probeEntry(deep) 已经跑了 init/home/category/search，
    // 这里把严格结论一并落盘，避免深度报告只统计 legado 源、把脚本源当「未深检」。
    deepOk: deep ? verdict.ok : undefined,
    deepFail: deep && !verdict.ok ? [report.stage || 'probe'] : [],
    hardFail: verdict.ok ? [] : [report.stage || 'probe'],
    at: Date.now()
  };
  row.score = healthScore(row);
  return row;
}

/**
 * 深度体检：首屏能出东西只是及格线，真正决定体验的是「第二页能不能翻、
 * 搜得到搜不到、点进去有没有正文」。四项各 12 秒超时，任何一项挂掉都不影响
 * 其它项——体检报告要的是全貌，不是第一个报错。
 */
async function deepFill(ctx, entry, home, row) {
  const tryDo = (fn, ms = 20_000) => withTimeout(fn, ms).catch(() => null);

  const classId = home.classes?.[0]?.id;
  const hasClass = classId !== undefined && classId !== null && String(classId) !== '';
  const fetchCategoryFirst = async () => {
    // 分类第一页也会抽：先是站点 503、再是超时，重试一次再判，
    // 不然同一批源每跑一次「分类取不到」的数量都不一样
    let p1 = await tryDo(() => ctx.gateway.category(entry.id, { classId, page: 1 }));
    if (!(p1?.items || []).length) {
      await new Promise((r) => setTimeout(r, 500));
      const again = await tryDo(() => ctx.gateway.category(entry.id, { classId, page: 1 }));
      if ((again?.items || []).length) p1 = again;
    }
    return p1;
  };

  let first = sampleItems(home.items)[0];
  let p1 = null;
  // 大量猫源首页只有分类、没有条目。旧逻辑拿不到 first 就直接 search=-1，
  // 于是 129 条猫源的搜索能力从来没被真实测过。这里先用分类第一页取一个
  // 真实片名当样本，再走搜索；样本也只取一次，后面的翻页复用同一页。
  if (!first && hasClass) {
    p1 = await fetchCategoryFirst();
    first = sampleItems(p1?.items)[0];
  }

  // 先搜再翻页，顺序不能反：翻页要连发两次分类请求，有些站随后会
  // 把同一 IP 的搜索请求挡掉，于是「源明明能搜」却被记为搜不到。
  // 搜索是最能代表可用性的一项，让它先跑，拿到的才是源本身的水平。
  // 例外是上面「首页无条目」的猫源：分类只取了一次，且已经拿到样本。
  const canSearch = entry.raw?.searchable !== false
    && (Boolean(String(entry.raw?.searchUrl || '').trim()) || entry.engine === 'catvod');
  if (!first) {
    row.search = -1;
  } else if (canSearch) {
    // 关键词别只取首页标题的前三个字：书源搜的是书名或作者，
    // 拿「斗罗武」这种半截词十有八九搜不到，结果把好源误判成「搜不到东西」
    // （实测红叶书斋用「斗罗」搜 20 条，用标题前三个字搜 0 条）。
    // 先用前两个字，不中再退一个通用高频词；猫源多用前四个字再试一次。
    const title = String(first.title || '').replace(/[\s《》\[\]【】()（）]/g, '');
    const fallback = entry.engine === 'catvod' && entry.mediaType === 'video' ? '庆余年' : '斗罗';
    const cands = [...new Set([
      title.slice(0, 2),
      ...(entry.engine === 'catvod' ? [title.slice(0, 4)] : []),
      fallback
    ].filter((x) => x && x.length >= 2))];
    row.search = 0;
    row.searchTried = [];
    for (const kw of cands) {
      const s = await tryDo(() => ctx.gateway.search({ keyword: kw, sources: [entry.id], limit: 5 }));
      // 记下每次试的词和条数：搜 0 条时这是唯一的证据，
      // 有了它才能区分「站里确实没这本书」和「这个词本身就不该有结果」
      row.searchTried.push({ kw, total: s?.total ?? null, ms: s?.sources?.[0]?.ms ?? null });
      if (s?.total) {
        row.search = s.total;
        row.searchKw = kw;
        row.searchError = '';
        break;
      }
      const failed = s?.sources?.find((x) => x && x.ok === false && x.error);
      if (failed) row.searchError = failed.error;
    }
  } else {
    row.search = -1; // 源本身没写 searchUrl / 明确声明不可搜，不是质量差，是没这能力
  }
  // 0 条不等于源坏：实测同一批源，新进程首次能搜到、连续请求几次后
  // 站点回一张 994 字节的空页（反爬/限流）。结论里要说清这层不确定，
  // 否则用户会把好源当坏的删掉
  if (row.search === 0) row.searchNote = '搜不到：可能是站点限流，也可能确实没有这几个词的书';

  if (!hasClass) {
    // 源本身不带分类页（很多订阅源、聚合源如此），不是毛病
    row.paging = 'noclass';
  } else {
    if (!p1) p1 = await fetchCategoryFirst();
    const first1 = p1?.items || [];
    if (!first1.length) {
      // 请求本身失败（超时/5xx）和「请求成功但页面没条目」要分开：前者等会儿再看，后者是站点没内容
      row.paging = p1 ? 'empty' : 'nofetch';
    } else {
      // 第二页也会抖：同一条源这次回空、下次回第一页。空就跟一次重试再判，
      // 不然「翻页重复 / 单页 / 正常」三种结论每次体检都在变，谁也看不懂
      let p2 = await tryDo(() => ctx.gateway.category(entry.id, { classId, page: 2 }));
      if (!(p2?.items || []).length) {
        await new Promise((r) => setTimeout(r, 500));
        const again = await tryDo(() => ctx.gateway.category(entry.id, { classId, page: 2 }));
        if ((again?.items || []).length) p2 = again;
      }
      const a = new Set(first1.map((x) => String(x.id)));
      const b = (p2?.items || []).map((x) => String(x.id));
      // 第二页的请求地址和第一页一模一样，说明页码压根没拼进去（我们的模板问题，能修）；
      // 地址不同但内容一样，才是站点不认页码（修不动）
      const sameUrl = Boolean(p1?.url && p2?.url && p1.url === p2.url);
      row.paging = !b.length
        ? 'single'
        : b.filter((x) => a.has(x)).length === b.length
          ? sameUrl
            ? 'param'
            : 'dup'
          : 'ok';
      if (row.paging === 'param' || row.paging === 'dup') row.pagingUrl = p2?.url || '';
    }
  }

  if (!first) return;

  // 慢书源详情经常 20s+（正文页/目录页在源站本身就慢）；20s 截断会把
  // “慢但可用”误记成 detailFail。给详情/正文单独放宽到 35s。
  const d = await tryDo(() => ctx.gateway.detail(entry.id, { id: first.id }), 35_000);
  // 详情挂了不能留空：留空在前端既不算 0 也不算 >0，会被当成「已体检」，
  // 215 条里就有几条这样假绿。用 -1 明确表示「没测到」。
  if (!d) {
    row.detailFail = 1;
    row.chapters = -1;
    return;
  }
  // 影视/听书源的「集」在 lines[].episodes，不在 chapters；只看第一条 line 会漏掉多线路源
  const episodes = Array.isArray(d.lines)
    ? d.lines.reduce((n, line) => n + (Array.isArray(line?.episodes) ? line.episodes.length : 0), 0)
    : 0;
  row.chapters = d.chapters?.length || episodes || 0;
  // 0 章时记一下归因：site=站上没目录（修不动），rule=规则没解析出来（能修）
  if (!row.chapters && d.tocDiag?.kind) row.tocWhy = d.tocDiag.kind;
  row.cover = d.cover ? 1 : 0;
  row.intro = d.intro ? 1 : 0;
  row.remark = d.remarks || d.lastChapter ? 1 : 0;
  const ch = d.chapters?.[0];
  if (!ch) return;
  const target = ch.url || ch.id;
  const c = await tryDo(() => ctx.gateway.content(entry.id, { id: target, chapterUrl: target }), 35_000);
  if (!c) return;
  // 不能一律用「文字长度」衡量：听书返回的是音频直链（text 天然为空），
  // 漫画返回图片列表，影视返回播放地址。按类型各看各的产物，
  // 否则 B 站听书这种「地址真能播」的源会被判成正文 0 字，红标假警报。
  if (c.type === 'image') row.body = c.images?.length || 0;
  else if (c.type === 'audio' || c.type === 'video') row.body = c.url || c.proxyUrl ? 1 : 0;
  else row.body = (c.text || '').length;
  row.bodyKind = c.type === 'image' ? 'pics' : c.type;
  // 正文规则是 @webjs: 的源，Node 侧永远取不到字：这是能力边界，不是可修的坏
  if (row.body === 0 && row.needsWebview) {
    row.unsupported = 'webjs';
    row.bodyNote = '正文规则用 @webjs:（WebView 里的 DOM 脚本），Node 侧跑不了';
  }
}

/** 体检里「播放证据」是另一组字段；基础体检/复检不跑播放，不能把上一轮已经验证过的播放结果冲掉。 */
function playEvidenceOf(row = {}) {
  const out = {};
  for (const key of ['play', 'playOk', 'playStatus', 'playMs', 'playBytes', 'playHost', 'playKind', 'playError', 'playAt']) {
    if (row && row[key] !== undefined) out[key] = row[key];
  }
  return out;
}

/** 体检里「搜索证据」是一组字段，浅检/复检不能把它们冲掉，否则 T4 的 searchable 会重新弹回 1。 */
function searchEvidenceOf(row = {}) {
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

export async function probeSearchBatch(ctx, entries = [], { limit = 40, concurrency = 4 } = {}) {
  const batch = entries.slice(0, Math.max(1, Number(limit) || 40));
  const rows = await pMap(
    batch,
    async (entry) => {
      try {
        return await probeSearch(ctx, entry, {});
      } catch (err) {
        return { id: entry.id, name: entry.name, verdict: 'down', note: err.message, rows: [] };
      }
    },
    Math.min(6, Math.max(1, Number(concurrency) || 4))
  );

  const buckets = { works: [], searchOnly: [], down: [], unsupported: [], none: [] };
  for (const r of rows) (buckets[r.verdict] || buckets.down).push(r);

  // 分完就地写回体检报告，列表刷新后还认得这次结论——
  // 搜到的把条数改对（不再挂个红让人误删），没搜到的也记下原因，别只留一个「搜不到?」
  const health = await loadHealth(ctx);
  let wrote = false;
  for (const r of rows) {
    const row = health.sources?.[r.id];
    if (!row) continue;
    // down 可能只是这一次没连上，不往报告里写死；下次实测会更新
    if (r.verdict === 'down') continue;
    row.searchProbe = r.verdict;
    row.searchNote = r.note;
    if (r.verdict === 'works') {
      row.search = Math.max(Number(row.search) || 0, Number(r.hit?.total) || 1);
      row.searchKw = r.hit?.kw || row.searchKw;
      row.searchNote = `实测能搜到：「${r.hit?.kw}」${r.hit?.total} 条`;
    }
    wrote = true;
  }
  if (wrote) {
    health.at = health.at || Date.now();
    await saveHealth(ctx, health);
  }

  return {
    checked: rows.length,
    buckets: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])),
    rows: rows.map((r) => ({
      id: r.id,
      name: r.name,
      verdict: r.verdict,
      hint: r.hint || '',
      note: r.note,
      kw: r.hit?.kw || '',
      total: r.hit?.total || 0
    }))
  };
}

/** 体检文件里可能留着已删除/合并源的旧记录；它们会拖大文件、污染统计，也容易让排障看错源。 */
function pruneHealthRows(ctx, data) {
  const entries = ctx?.registry?.list?.() || [];
  if (!entries.length || !data?.sources) return 0;
  const alive = new Set(entries.map((e) => String(e.id)));
  let removed = 0;
  for (const id of Object.keys(data.sources)) {
    if (!alive.has(id)) {
      delete data.sources[id];
      removed += 1;
    }
  }
  // 旧报告不会自己长出 siteNote：加载时按当前源注释补一次，
  // 这样不重跑体检也能把「站点验证码」这类限制显示出来。
  for (const entry of entries) {
    const row = data.sources[entry.id];
    if (!row || row.siteNote) continue;
    const note = siteLimitNote(entry);
    if (note) row.siteNote = note;
  }
  return removed;
}

export async function loadHealth(ctx) {
  for (const file of [healthFile(ctx), legacyHealthFile()]) {
    try {
      const data = JSON.parse(await fs.readFile(file, 'utf8'));
      if (data && typeof data.sources === 'object') {
        pruneHealthRows(ctx, data);
        return data;
      }
    } catch {
      /* 换下一个位置 */
    }
  }
  return { at: 0, sources: {} };
}

async function saveHealth(ctx, data) {
  pruneHealthRows(ctx, data);
  const file = healthFile(ctx);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeJsonAtomic(file, data);
}

/**
 * 播放深检：只对「基础体检已通过」的影视/听书源，再走一遍
 * 首屏 → 详情 → 播放产物 → m3u8/直链首段。结果只补 play 字段，
 * 不把基础体检的 ok 覆盖掉：播放失败不等于搜索/详情也坏了。
 */
/**
 * 分类第一页/首页里常混着「全部 / 最新 / 更多 / 推荐」这类导航项。
 * 拿它当搜索词或播放样本，会得到 0 条搜索和「详情里没有播放目标」的假失败；
 * 体检只从真正像内容的条目里取样。
 */
function usableSample(item) {
  const id = String(item?.id ?? item?.vod_id ?? '').trim();
  const title = String(item?.title ?? item?.name ?? item?.vod_name ?? '').trim();
  if (!id || !title) return false;
  // 猫源把榜单/分类入口也当 vod 返回，`vod_tag=folder` 或 tags 里有 folder。
  // 拿它当详情/播放样本会得到「空详情」或签名参数错误，必须先剔掉。
  if (item?.extra?.raw?.vod_tag === 'folder') return false;
  if (Array.isArray(item?.tags) && item.tags.includes('folder')) return false;
  return !/^(全部|最新|更多|推荐|热门|排行榜|分类|筛选|首页|加载更多|查看更多|全部视频|全部剧集|真人剧|电影|电视剧|动漫|综艺|短剧|漫剧)([\s·\-_|｜/].*榜.*)?$/.test(title);
}

function sampleItems(items = []) {
  return (Array.isArray(items) ? items : []).filter(usableSample).slice(0, 8);
}

function firstPlayTarget(detail = {}) {
  for (const line of detail.lines || []) {
    for (const ep of line?.episodes || []) {
      if (ep && (ep.url || ep.id)) return { target: ep, flag: line.name || '' };
    }
  }
  const ch = (detail.chapters || [])[0];
  return ch && (ch.url || ch.id) ? { target: ch, flag: '' } : null;
}

/**
 * 取播放样本：首页只是第一选择，不是唯一选择。
 *
 * 实测 tvbox-py 的 `光速资源(Py)` 首页是 0 条，但搜索「庆余年」能出 8 条、详情播放也正常；
 * 旧逻辑看到首页空就记 `empty`，于是 13 条 Python 源被播放闸门误杀。这里按
 * home → 首个分类 → 搜索 的顺序兜底，并把「确实取不到样本」和「源明确为空」分开。
 */
async function playSamples(ctx, entry, healthRow = {}) {
  const fromHome = async () => {
    const home = await withTimeout(() => ctx.gateway.home(entry.id, { skipCache: true }), 12_000);
    return home || {};
  };

  let home = null;
  try {
    home = await fromHome();
  } catch {
    home = null;
  }
  const homeItems = sampleItems(home?.items);
  if (homeItems.length) return { items: homeItems, from: 'home' };

  // 首页偶发空页（反爬/冷启动）时重试一次，别把一次抖动写成源坏
  if (!home?.items?.length) {
    await new Promise((r) => setTimeout(r, 400));
    try {
      const retried = await fromHome();
      const retriedItems = sampleItems(retried?.items);
      if (retriedItems.length) return { items: retriedItems, from: 'home-retry' };
      if (!home) home = retried;
    } catch {
      /* 保留第一次结果 */
    }
  }

  // 首页有分类但列表为空：取前两个分类，很多 CMS 源的首页本来就是空壳
  for (const cls of (home?.classes || []).slice(0, 2)) {
    try {
      const list = await withTimeout(
        () => ctx.gateway.category(entry.id, { classId: cls.id || cls.type_id || '', page: 1 }),
        12_000
      );
      const listItems = sampleItems(list?.items);
      if (listItems.length) return { items: listItems, from: 'category' };
    } catch {
      /* 换下一个分类 */
    }
  }

  // 最后用搜索兜底。关键词优先用基础体检记下的命中词；没有就按媒体类型取通用高频词。
  const words = [
    healthRow.searchKw,
    entry.mediaType === 'video' ? '庆余年' : '斗罗',
    entry.mediaType === 'video' ? '斗罗' : '庆余年'
  ]
    .map((x) => String(x || '').trim())
    .filter((x, i, arr) => x.length >= 2 && arr.indexOf(x) === i);
  for (const keyword of words) {
    try {
      const found = await withTimeout(
        () => ctx.gateway.search({ keyword, sources: [entry.id], limit: 4 }),
        15_000
      );
      const foundItems = sampleItems(found?.items);
      if (foundItems.length) return { items: foundItems, from: `search:${keyword}` };
    } catch {
      /* 换下一个词 */
    }
  }
  return { items: [], from: 'none' };
}

async function probeOnePlay(ctx, entry, healthRow = {}) {
  const started = Date.now();
  try {
    const sample = await playSamples(ctx, entry, healthRow);
    if (!sample.items.length) {
      // `unprobed` 不是失败，是「拿不到样本」：首页空、分类空、搜索也不支持/无结果。
      // 如果直接记 empty，播放闸门和失败率都会把这类源当成坏源，正是之前的假阴性来源。
      return {
        id: entry.id,
        status: 'unprobed',
        ok: null,
        ms: Date.now() - started,
        error: '首页、分类、搜索都没有取到可播放样本'
      };
    }

    let last = null;
    // 第一条样本可能正好是缺详情的条目；再试一条，仍失败才落结论。
    for (const first of sample.items.slice(0, 2)) {
      try {
        const detail = await withTimeout(() => ctx.gateway.detail(entry.id, { id: first.id }), 12_000);
        const found = firstPlayTarget(detail);
        if (!found) {
          last = { id: entry.id, status: 'no-target', ok: false, ms: Date.now() - started, error: '详情里没有播放/章节目标' };
          continue;
        }
        const target = found.target;

        // 影视/听书走 gateway.play：CMS 源没有 content，但 play 会返回直链或播放页；
        // 只有 play 不可用时才退回 content，避免把「适配器没实现 content」当成源坏。
        let media = null;
        let playErr = null;
        try {
          const play = await withTimeout(
            () => ctx.gateway.play(entry.id, { id: target.url || target.id, flag: found.flag }),
            15_000
          );
          // 体检要测壳子真正会拉的地址：proxyUrl 带令牌和鉴权，直连 play.url
          // 在模块源（聚多多）上是内网原始地址，可能只回 16 字节的拒绝 JSON。
          if (play?.url) media = { type: entry.mediaType === 'audio' ? 'audio' : 'video', url: play.url, headers: play.headers || {} };
        } catch (err) {
          playErr = err;
          /* 下面用 content 兜底 */
        }
        if (!media) {
          const content = await withTimeout(
            () => ctx.gateway.content(entry.id, { id: target.url || target.id, chapterUrl: target.url || target.id }),
            15_000
          ).catch((err) => {
            // 播放失败后 content 只是兜底；兜底也没有时，必须把真正的 play 错误报出来，
            // 否则「需要登录 / 没返回地址」会被统一改写成「不支持 content」，修源时看不见根因。
            if (playErr) throw playErr;
            throw err;
          });
          if (content && ['audio', 'video'].includes(content.type)) {
            media = content;
            // 聚多多 `content` 会把播放页一路跳到模块内网 /media 地址，缺主服务令牌。
            // 体检改用详情里的 /jdd/play 播放页（已带令牌），既测真实链路又能跟随 302。
            const page = String(target.url || '');
            if (entry.id.startsWith('jdd-') && /^https?:\/\//i.test(page) && page.includes('/jdd/play')) {
              media = { ...content, url: page };
            }
          }
        }
        if (!media) {
          last = { id: entry.id, status: 'not-media', ok: false, ms: Date.now() - started, error: '适配器没有返回音视频地址' };
          continue;
        }

        // 聚多多/红果这类模块源的播放地址是本服务 127.0.0.1:7788，
        // 不能按公网 SSRF 规则拦掉；只对本机回环地址放行。
        const trustedPrivate = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(String(media.url || ''));
        // 聚多多播放页是「主服务 302 → 模块清单 → 分片」两跳，8 秒常被冷启动拖死。
        const p = await probePlayback(media, {
          headers: media.headers || entry.headers || {},
          // 猫源/网盘代理的首段经常要回源转码，8 秒会把慢源误判成失败。
          timeout: entry.id.startsWith('jdd-') ? 25_000 : (entry.engine === 'catvod' ? 15_000 : 10_000),
          trustedPrivate
        });
        return {
          id: entry.id,
          status: p.status,
          ok: p.ok,
          ms: Date.now() - started,
          playMs: p.ms,
          bytes: p.bytes,
          host: p.host || playHost(media.url),
          kind: p.kind,
          error: p.error || '',
          sampleFrom: sample.from
        };
      } catch (err) {
        last = { id: entry.id, status: 'error', ok: false, ms: Date.now() - started, error: err?.message || String(err) };
      }
    }
    return last || { id: entry.id, status: 'unprobed', ok: null, ms: Date.now() - started, error: '没有可用样本' };
  } catch (err) {
    return { id: entry.id, status: 'error', ok: false, ms: Date.now() - started, error: err?.message || String(err) };
  }
}

/** 批量播放深检；只补 play 字段，不动基础 ok / 质量分类。 */
export async function runPlayProbe(ctx, { ids = null, board = '', limit = 40, concurrency = 3 } = {}) {
  const health = await loadHealth(ctx).catch(() => ({ sources: {} }));
  const healthRows = health.sources || {};
  let list = ctx.registry.list({ enabled: true }).filter((e) => ['video', 'audio'].includes(String(e.mediaType || '')));
  if (Array.isArray(ids) && ids.length) {
    const want = new Set(ids.map(String));
    list = list.filter((e) => want.has(e.id));
  } else if (board === 'video' || board === 'read') {
    list = list.filter((e) => (board === 'read' ? boardOf(e.engine) === 'legado' : boardOf(e.engine) !== 'legado'));
  }
  const skipped = list.filter((e) => healthRows[e.id]?.ok !== true);
  const eligible = list
    .filter((e) => healthRows[e.id]?.ok === true)
    // 先验从没验过的，再验最久没验的；limit=0 表示这一轮全跑
    .sort((a, b) => (Number(healthRows[a.id]?.playAt) || 0) - (Number(healthRows[b.id]?.playAt) || 0));
  const cap = Number(limit) === 0 ? 500 : Math.max(1, Math.min(500, Number(limit) || 40));
  list = eligible.slice(0, cap);
  const started = Date.now();
  const rows = await pMap(list, (entry) => probeOnePlay(ctx, entry, healthRows[entry.id]), Math.max(1, Math.min(6, Number(concurrency) || 3)));
  const at = Date.now();
  const sources = { ...healthRows };
  for (const row of rows) {
    const base = sources[row.id] || {};
    if (row.status === 'unprobed') {
      // 取不到样本时保留上一次的播放证据；首次见到就只记「未取证」。
      // 不能写成 play=0，否则一个临时空首页就能把已验证的源从 T4 里踢掉。
      sources[row.id] = {
        ...base,
        playStatus: 'unprobed',
        playError: row.error || '',
        playAt: at
      };
      continue;
    }
    sources[row.id] = {
      ...base,
      play: row.ok ? 1 : 0,
      playOk: row.ok ? 1 : 0,
      playStatus: row.status,
      playMs: row.playMs || row.ms || 0,
      playBytes: row.bytes || 0,
      playHost: row.host || '',
      playKind: row.kind || '',
      playError: row.error || '',
      playAt: at
    };
  }
  await saveHealth(ctx, { ...health, at: Math.max(Number(health.at) || 0, at), sources });
  const ok = rows.filter((r) => r.ok).length;
  const unprobed = rows.filter((r) => r.status === 'unprobed').length;
  const parse = rows.filter((r) => r.status === 'needs-parse').length;
  const client = rows.filter((r) => r.status === 'needs-client').length;
  const failed = rows.filter((r) => r.ok === false && r.status !== 'needs-parse' && r.status !== 'needs-client').length;
  const result = {
    total: rows.length,
    ok,
    parse,
    client,
    fail: failed,
    unprobed,
    skipped: skipped.length,
    remaining: Math.max(0, eligible.length - rows.length),
    ms: Date.now() - started,
    rows: rows.map((r) => ({ ...r, name: ctx.registry.get(r.id)?.name || r.id }))
  };
  const ratio = Number(ctx.alerts?.status?.().playFailRatio) || 0.3;
  const judged = ok + failed;
  if (ctx.alerts && judged >= 10 && failed / judged >= ratio) {
    void ctx.alerts.notify('play.fail', '播放深检失败率偏高', `${failed}/${judged} 条播放失败`, {
      fail: failed,
      total: judged,
      sample: result.rows.filter((r) => r.ok === false).slice(0, 5).map((r) => ({ name: r.name, error: r.error }))
    });
  }
  return result;
}

function playSummary(sources = {}) {
  let tested = 0;
  let ok = 0;
  let parse = 0;
  let unprobed = 0;
  let client = 0;
  let fail = 0;
  for (const row of Object.values(sources || {})) {
    if (!row || row.play === undefined) continue;
    tested++;
    const status = row.playStatus || (row.play === 1 ? 'playable' : 'error');
    if (status === 'unprobed') unprobed++;
    else if (status === 'needs-parse') parse++;
    else if (status === 'needs-client') client++;
    else if (row.playOk > 0 || row.play === 1) ok++;
    else fail++;
  }
  // needs-parse 是「拿到了播放页，等壳子/JX 解析」，unprobed 是「这轮没取到样本」；
  // 两者都不能算坏源，否则解析类/样本临时缺失的源会被永远标红。
  return { tested, ok, parse, client, fail, unprobed };
}

export async function runHealthCheck(ctx, { deep = false, offset = 0, limit = 0, ids = null, aiClassify = false, enqueueRepairs = false, concurrency = 0 } = {}) {
  const all = ctx.registry.list({ enabled: true });
  const start = Math.max(0, Number(offset) || 0);
  let entries = Number(limit) > 0 ? all.slice(start, start + Number(limit)) : all.slice(start);
  // ids：体检按板块跑。在 Legado 页点体检却去请求 67 个影视站，等的是别人的时间
  if (Array.isArray(ids) && ids.length) {
    const want = new Set(ids.map(String));
    entries = all.filter((e) => want.has(e.id));
  }
  const workers = Number(concurrency) > 0 ? Math.max(1, Math.min(12, Number(concurrency))) : (deep ? 6 : 4);
  const rows = await pMap(entries, (entry) => checkOne(ctx, entry, deep), workers);

  // 体检顺手分类：用刚抓到的首屏标题/分类名做证据，不再为分类单独再打一遍站点。
  // 失败不影响体检结果，报告里单独带 aiClass，前端能把「没接模型」说清楚。
  let aiClass = null;
  if (aiClassify && rows.length) {
    const samples = {};
    for (const row of rows) {
      samples[row.id] = { titles: row.samples || [], classes: row.sampleClasses || [] };
    }
    if (typeof ctx.ai?.classifySources === 'function') {
      aiClass = await ctx.ai
        .classifySources({ ids: rows.map((r) => r.id), samples, limit: rows.length })
        .catch((err) => ({ enabled: false, error: err?.message || String(err), checked: 0, applied: 0, changed: 0, skipped: 0, failed: rows.length, rows: [] }));
    } else {
      aiClass = {
        enabled: false,
        checked: 0,
        applied: 0,
        changed: 0,
        skipped: rows.length,
        failed: 0,
        rows: [],
        reason: 'AI 服务未启用'
      };
    }
  }

  const prev = await loadHealth(ctx);
  const sources = { ...(prev.sources || {}) };
  // 分批体检时只覆盖这一批，别把上一批的结果冲掉；
  // 浅检没有 search 字段，沿用上一次深检的搜索证据，避免 T4 searchable 被冲回 1。
  for (const row of rows) {
    const before = prev.sources?.[row.id] || {};
    sources[row.id] = row.search === undefined
      ? { ...row, ...searchEvidenceOf(before), ...playEvidenceOf(before) }
      : { ...row, ...playEvidenceOf(before) };
  }
  const involved = all.filter((e) => sources[e.id]);
  // 只对本次体检的批次生成计划，不把上一批的旧失败重复塞进队列。
  const batchRows = Object.fromEntries(rows.map((row) => [row.id, row]));
  const data = {
    at: Date.now(),
    deep: Boolean(deep),
    total: involved.length,
    okCount: involved.filter((e) => sources[e.id].ok).length,
    deepOkCount: involved.filter((e) => sources[e.id].deepOk === true).length,
    range: { offset: start, limit: entries.length },
    concurrency: workers,
    sources,
    repairQueue: summarizeRepairGroups(batchRows),
    repairPlan: summarizeRepairPlan(batchRows),
    ...(aiClass ? { aiClass } : {})
  };
  if (enqueueRepairs && typeof ctx.ai?.queueFromHealth === 'function') {
    data.repairs = await ctx.ai.queueFromHealth({ rows: batchRows }).catch((err) => ({
      error: err?.message || String(err),
      candidates: 0,
      added: 0
    }));
  }
  await saveHealth(ctx, data);
  return data;
}

/**
 * 单源「测一下」的结论也要落进同一份 health.json。
 * 否则管理台刚测出 alive，源池还按上一次体检显示 bad，两个页面互相打脸。
 */
export async function recordHealthProbe(ctx, entry, report = {}) {
  const prev = await loadHealth(ctx);
  const verdict = probeVerdict(report.status);
  const row = {
    ...searchEvidenceOf(prev.sources?.[entry.id]),
    ...playEvidenceOf(prev.sources?.[entry.id]),
    id: entry.id,
    name: entry.name,
    engine: entry.engine,
    ok: verdict.ok,
    degraded: verdict.degraded,
    dead: verdict.dead,
    status: report.status || 'error',
    stage: report.stage || 'init',
    ms: Number(report.ms) || 0,
    count: Number(report.count) || 0,
    error: String(report.error || ''),
    at: Date.now()
  };
  const sources = { ...(prev.sources || {}), [row.id]: row };
  await saveHealth(ctx, { at: Math.max(Number(prev.at) || 0, row.at), sources }).catch(() => {});
  return row;
}

/**
 * 批量复检：把「导入一堆 .js/.py，一条条点测一下」变成一次调用。
 *
 * 挑源按 ids / board / engine 三选一，跑的是和体检同一套 checkOne（home 通不通），
 * 单条几秒、并发 6，100 条大概半分钟。dropDead=true 时顺手把死的删掉——
 * 源库最怕的不是死源，是死源混在活源里让人以为「这软件不准」。
 */
export async function runRecheck(ctx, { ids = null, board = '', engine = '', dropDead = false, concurrency = 6, deep = false, keyword = '测试' } = {}) {
  let all = ctx.registry.list();
  if (Array.isArray(ids) && ids.length) {
    const want = new Set(ids.map(String));
    all = all.filter((e) => want.has(e.id));
  }
  if (board) all = all.filter((e) => boardOf(e.engine) === board);
  if (engine) all = all.filter((e) => e.engine === engine);
  if (!all.length) return { total: 0, ok: 0, dead: 0, dropDead: !!dropDead, rows: [], dropped: [] };

  const t0 = Date.now();
  // 用 probeEntry 而不是 checkOne：checkOne 只看 home，而 drpy / Python 这类源的 home
  // 是写死的分类表，不发请求也「通过」——18 个过期 drpy 源会全绿，一个都挑不出来。
  // probeEntry 走 init → home → category → search，跟「测一下」同一套。
  const rows = await pMap(all, async (entry) => {
    const report = await probeEntry(entry, { keyword, config: ctx.config, logger: ctx.logger, deep });
    const verdict = probeVerdict(report.status);
    return {
      id: entry.id,
      name: entry.name,
      engine: entry.engine,
      ok: verdict.ok,
      // slow 仍可用但标降级；empty 不是「降级」，是这次真没拿到内容。
      degraded: verdict.degraded,
      dead: verdict.dead,
      status: report.status,
      stage: report.stage,
      ms: report.ms,
      count: report.count || 0,
      error: report.error || ''
    };
  }, Math.max(1, Math.min(12, Number(concurrency) || 6)));

  // 复检结果落盘：清理失效源要在 30 分钟内复用「刚测过且正常」的结论，
  // 不落盘就只能每次全量重探，手机上点两下要等好几分钟。
  try {
    const prev = await loadHealth(ctx);
    const sources = { ...(prev.sources || {}) };
    const at = Date.now();
    for (const row of rows) {
      // 复检走 probeEntry 的浅口径，不带 search/play；保留上一次深检的证据。
      const before = prev.sources?.[row.id] || {};
      sources[row.id] = { ...row, ...searchEvidenceOf(before), ...playEvidenceOf(before), at };
    }
    await saveHealth(ctx, { at, sources });
  } catch (err) {
    ctx.logger?.warn?.('体检结果写不出去', { err: err?.message || String(err) });
  }

  const deadRows = rows.filter((r) => !r.ok);
  const dropped = [];
  if (dropDead) {
    // 只删明确不通的源。timeout 可能只是这一秒网络差，empty 可能站点暂时空，
    // 都不能按「死」处理；否则一次复检就能把好源批量删掉。
    for (const r of rows.filter((x) => x.dead)) {
      const removed = ctx.registry.remove(r.id);
      if (removed) {
        ctx.gateway?.invalidate?.(r.id);
        dropped.push(r.id);
      }
    }
  }
  return {
    total: rows.length,
    ok: rows.length - deadRows.length,
    dead: deadRows.length,
    ms: Date.now() - t0,
    dropDead: !!dropDead,
    dropped,
    rows
  };
}

export function registerHealth(router, ctx) {
  router.get('/diag', async (req, url) => {
    const raw = url.searchParams.get('t') || url.searchParams.get('key') || url.searchParams.get('id') || '';
    const entry = findEntry(ctx.registry, raw);
    if (!entry) {
      return { ok: false, error: `找不到源：${raw}`, hint: '传 t=<t4 key> 或 t=<源 id>，列表见 /t4.json 的 wanyuanId' };
    }
    return diagSource(ctx, entry);
  });

  // 批量复检：POST 因为可能删源，不能挂在 GET 上等人误点
  router.post('/health-recheck', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return runRecheck(ctx, {
      ids: Array.isArray(body.ids) ? body.ids : null,
      board: body.board || '',
      engine: body.engine || '',
      dropDead: body.dropDead === true,
      deep: body.deep === true,
      keyword: String(body.keyword || '测试').trim() || '测试',
      concurrency: Number(body.concurrency) || 6
    });
  });

  // 搜索实测：体检说「搜不到」之后，点一下当场换三个词搜一遍，
  // 分清是「站里真没这本书」还是「它把我挡了」—— 前者留着，后者别删
  router.post('/api/v1/sources/:id/probe-search', async (req, url, params) => {
    const entry = ctx.registry.get(params.id);
    if (!entry) return { ok: false, error: `源不存在：${params.id}` };
    const body = await readJsonBody(req).catch(() => ({}));
    return probeSearch(ctx, entry, {
      keywords: Array.isArray(body.keywords) ? body.keywords : [],
      limit: Math.min(20, Math.max(1, Number(body.limit) || 5))
    });
  });

  // 一键分流：把体检标「搜不到」的那批一次实测完，分成 能搜到/规则不对/被挡/搜不动
  router.post('/api/v1/sources/probe-search-batch', async (req, url) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const all = ctx.registry.list({ enabled: true });
    let entries = all;
    if (Array.isArray(body.ids) && body.ids.length) {
      const want = new Set(body.ids.map(String));
      entries = all.filter((e) => want.has(e.id));
    } else if (body.board) {
      entries = all.filter((e) => boardOf(e) === body.board);
    } else {
      // 不给 ids 就按体检报告自己挑：搜不到的先修
      const health = await loadHealth(ctx);
      entries = all.filter((e) => health.sources?.[e.id]?.search === 0);
    }
    return probeSearchBatch(ctx, entries, {
      limit: Math.min(80, Math.max(1, Number(body.limit) || 40)),
      concurrency: body.concurrency
    });
  });

  // 播放深检是只读动作，绝不改源；前端单独一个按钮，避免普通体检把全站拖慢。
  router.post('/api/v1/health/play-probe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const rawLimit = body.limit === undefined || body.limit === null ? 40 : Number(body.limit);
    return runPlayProbe(ctx, {
      ids: Array.isArray(body.ids) ? body.ids : null,
      board: body.board || '',
      limit: Number.isFinite(rawLimit) ? rawLimit : 40,
      concurrency: Number(body.concurrency) || 3
    });
  });

  // 把最近一次体检里「规则可修」的源加入持久队列；不立即修，不烧模型额度。
  // 只收 Legado 的 toc/content/detail/script，auth/network/webview 不进队。
  router.post('/api/v1/health/enqueue-repairs', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    if (!ctx.ai || typeof ctx.ai.queueFromHealth !== 'function') {
      return { ok: false, error: 'AI 服务未启用', candidates: 0, added: 0 };
    }
    const data = await loadHealth(ctx);
    const result = await ctx.ai.queueFromHealth({
      rows: data.sources || {},
      ids: Array.isArray(body.ids) ? body.ids : null,
      limit: Number(body.limit) || 0
    });
    return { ok: true, ...result };
  });

  router.get('/health-report', async (req, url) => {
    const refresh = url.searchParams.get('refresh');
    if (refresh === '1' || refresh === 'true') {
      const data = await runHealthCheck(ctx, {
        deep: /^(1|true|yes)$/.test(String(url.searchParams.get('deep') || '')),
        offset: Number(url.searchParams.get('offset')) || 0,
        limit: Number(url.searchParams.get('limit')) || 0,
        ids: (url.searchParams.get('ids') || '').split(',').map((x) => x.trim()).filter(Boolean),
        aiClassify: /^(1|true|yes)$/.test(String(url.searchParams.get('aiClassify') || '')),
        enqueueRepairs: /^(1|true|yes)$/.test(String(url.searchParams.get('enqueue') || '')),
        concurrency: Number(url.searchParams.get('concurrency')) || 0
      });
      return {
        ...data,
        failureSummary: summarizeFailures(data.sources),
        dispositionSummary: summarizeDispositions(data.sources),
        repairQueue: summarizeRepairGroups(data.sources),
        repairPlan: summarizeRepairPlan(data.sources),
        playSummary: playSummary(data.sources),
        refreshed: true
      };
    }
    const data = await loadHealth(ctx);
    return {
      ...data,
      refreshed: false,
      stale: !data.at || Date.now() - data.at > 6 * 3600_000,
      failureSummary: summarizeFailures(data.sources),
      dispositionSummary: summarizeDispositions(data.sources),
      repairQueue: summarizeRepairGroups(data.sources),
      repairPlan: summarizeRepairPlan(data.sources),
      playSummary: playSummary(data.sources),
      hint: '快体检：?refresh=1（只查首屏）；深度体检：?refresh=1&deep=1（再加翻页/搜索/详情/正文，可配 offset+limit 分批）；/t4.json 默认只放行有正向证据的源（未测/失败都不出），?quality=all 查看全量'
    };
  });
}

/** /t4.json 默认闸门用：返回明确的失败源 id 集合（没体检记录的不动，保留给排障/兼容）。 */
export async function failingSourceIds(ctx) {
  const data = await loadHealth(ctx);
  const out = new Set();
  for (const [id, row] of Object.entries(data.sources || {})) {
    if (row && row.ok === false && !row.error?.includes('超时')) out.add(id);
  }
  return out;
}

/**
 * 猫源「搜索没证据 / 实测 0 条」的集合，供 T4 收紧 searchable。
 *
 * 为什么只收紧猫源：猫源首页常常只有分类，旧体检根本走不到搜索，
 * health.json 里全是 search=-1；现在补了真实搜索样本后，实测 0 条、报错或
 * 仍然没有样本的，才应该告诉壳子「别把搜索入口亮出来」，避免用户点搜索永远空白。
 * 不动其他引擎：它们的 searchUrl/探活逻辑另有口径，不能一刀切。
 */
export function catSearchMissingIds(rows = {}) {
  const out = new Set();
  for (const [id, row] of Object.entries(rows || {})) {
    if (!row || row.engine !== 'catvod') continue;
    if (row.search === undefined || row.search === null) continue; // 这一轮没跑深检，别拿旧状态误伤
    const tried = Array.isArray(row.searchTried) ? row.searchTried : [];
    const hit = Number(row.search) > 0 || tried.some((x) => Number(x?.total) > 0);
    if (hit) continue;
    // search=-1 是「没有样本可搜 / 明确不可搜」，同样不能向壳子声明可搜索：
    // 没有证据的搜索入口，用户点下去只会得到空白。
    out.add(id);
  }
  return out;
}

/**
 * 默认出口的反向集合：没有正向体检证据的源都排除。
 *
 * 这里故意和 failingSourceIds 分开：
 *   - failingSourceIds 只回答“哪些明确坏了”，给排障和兼容用；
 *   - untrustedSourceIds 回答“哪些还不配进默认出口”，未测也会被排除。
 *
 * 没有体检记录时同样全部排除：没有证据就不出源，避免“新装即全量”把未知源
 * 直接推给壳子。首次使用要么先跑体检，要么显式加 ?quality=all 做排障。
 */
export async function untrustedSourceIds(ctx, { requirePlay = false, allowParse = true, rows = null } = {}) {
  const data = rows ? { sources: rows } : await loadHealth(ctx);
  const healthRows = data.sources || {};
  const out = new Set();
  for (const entry of ctx.registry.list()) {
    const row = healthRows[entry.id];
    if (!isTrustedQuality(qualityOf(entry, row))) {
      out.add(entry.id);
      continue;
    }
    if (requirePlay && !playbackTrusted(entry, row, { allowParse })) out.add(entry.id);
  }
  return out;
}
