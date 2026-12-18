/**
 * 目录规则修复器（确定性，不靠大模型）。
 *
 * 场景：体检报「有详情没目录」——详情页里明明有几十个章节链接，`chapterList` 规则却解析出 0 条。
 * 绝大多数不是站点坏了，而是站点改版换了容器（`#list dd` → `dl dd`、`.book_list` 没了、
 * 把 `<ul>` 换成 `<section>`）。翻页规则靠猜没意义，目录选择器可以试出来：
 *
 *   1. 抓详情页真实 HTML；
 *   2. 用一批「中文小说站常见目录容器」逐一试，按「文案像第N章的链接数」打分；
 *   3. 拿第一名去抓第一章正文，正文有字才算数（防「选中了侧栏最新推荐」这种假命中）；
 *   4. 通过才写回源上，并把旧规则一起存进 repaired.backup，随时可以回滚。
 *
 * 没有任何一步是「写个默认值让它看起来绿」。试不出来就返回 null，让上层去走 AI 修源或人工。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadHtml } from '../adapters/legado/selector.js';

/** 常见目录容器。顺序无关，最终按命中质量排序。 */
const SELECTORS = [
  '#list dd a',
  '#list a',
  '.listmain dd a',
  '.listmain a',
  'dl dd a',
  'dd a[href]',
  '.chapter-list a',
  '.chapterlist a',
  '.list-chapter a',
  '.section-list a',
  '.book_list a',
  '.booklist a',
  '#chapterlist a',
  '.mulu a',
  '.dirlist a',
  '.content-list a',
  '.chapters a',
  'ul.chapter a',
  '.list a[href*=".html"]',
  'a[href*="/read/"]',
  'a[href*="/chapter"]',
  'a[href*=".html"]'
];

/** 文案像章节：第12章 / 第一千零二节 / 序章、楔子这类。 */
const CHAPTER_TEXT = /第\s*[0-9０-９零一二三四五六七八九十百千万两]+\s*[章节話话回集卷篇]|^(?:序章|序幕|楔子|引子|前言|后记|尾声|终章|番外)/;

/** 导航链接，混进目录会把章数吹大。 */
const NAV_TEXT = /^(?:首页|上一页|下一页|尾页|末页|目录|章节目录|书架|加入书签|投票|推荐|下载|返回|查看更多)$/;

/** 源 id → 可做文件名的片段（中文保留，其余非法字符压成下划线）。 */
function snapshotName(id) {
  return String(id || 'source').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 120);
}

/**
 * 把修复前的整份 raw 存一份快照。
 *
 * 为什么不能只靠 sources.runtime.json.bak：那个 .bak 只保留「上一次保存」，
 * 修完立刻保存一次就把快照顶掉了，等于没有。快照按源单独存一份，
 * 回滚时优先读它，AI 或人修错了永远有路可退。
 */
async function saveSnapshot(configDir, id, raw) {
  const dir = path.join(configDir, 'repairs');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${snapshotName(id)}.json`);
  await fs.writeFile(file, `${JSON.stringify({ id, at: new Date().toISOString(), raw }, null, 2)}\n`, 'utf8');
  return file;
}

async function loadSnapshot(configDir, id) {
  const file = path.join(configDir, 'repairs', `${snapshotName(id)}.json`);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed?.raw && typeof parsed.raw === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function absUrl(base, href) {
  const h = String(href || '').trim();
  if (!h || h.startsWith('#') || /^javascript:/i.test(h)) return '';
  try {
    return new URL(h, base).toString();
  } catch {
    return '';
  }
}

/**
 * 在给定 HTML 里试所有候选容器，返回按质量排序的结果。
 * @param {string} html 详情页（或目录页）源码
 * @param {string} baseUrl 用于把相对地址补全
 */
export function probeTocSelectors(html, baseUrl) {
  const $ = loadHtml(String(html || ''));
  const hits = [];
  for (const selector of SELECTORS) {
    let nodes;
    try {
      nodes = $(selector);
    } catch {
      continue;
    }
    if (!nodes || !nodes.length) continue;
    const seen = new Set();
    const rows = [];
    nodes.each((i, el) => {
      const href = absUrl(baseUrl, $(el).attr('href'));
      const text = ($(el).text() || '').replace(/\s+/g, ' ').trim();
      if (!href || !text || text.length > 60 || NAV_TEXT.test(text)) return;
      if (seen.has(href)) return;
      seen.add(href);
      rows.push({ text, href });
    });
    if (rows.length < 3) continue;
    const named = rows.filter((r) => CHAPTER_TEXT.test(r.text)).length;
    // 命中的「第N章」不足三成，多半是把正文里的普通链接、侧栏推荐当目录了
    if (named < Math.max(2, Math.floor(rows.length * 0.3))) continue;
    hits.push({ selector, count: rows.length, named, sample: rows.slice(0, 3) });
  }
  // 章节味越浓越好；同样浓度下条数多的更像真目录（正文里的小节列表条数很少）
  hits.sort((a, b) => b.named - a.named || b.count - a.count);
  return hits;
}

/** 正文够长、且不是一整段 HTML 源码，才算抓通了。 */
function looksLikeBody(text) {
  const s = String(text || '').trim();
  if (s.length < 100) return false;
  if (/<(?:div|p|br|span|script)\b/i.test(s)) return false;
  return true;
}

/**
 * 修一个源的目录规则。
 *
 * @param {object} ctx { gateway, registry, logger }
 * @param {object} entry 源条目（registry.list() 的一项）
 * @param {{dryRun?: boolean, maxProbe?: number}} [opts]
 * @returns {Promise<object>} 结论：{ ok, selector, chapters, contentChars, candidates, applied, reason }
 */
export async function repairToc(ctx, entry, opts = {}) {
  const { gateway } = ctx;
  const rt = await gateway.runtime(entry.id);
  // SourceRuntime 包着 adapter，HTTP 客户端挂在 adapter 上
  const client = rt.adapter?.client || rt.client;
  if (!client?.get) return { ok: false, reason: '这个源没有 HTTP 客户端，跳过目录探测' };

  const home = await gateway.home(entry.id).catch(() => null);
  const first = home?.items?.[0];
  if (!first?.id) return { ok: false, reason: '首页取不到条目，先修列表再修目录' };

  // detail 即便 0 章也会把详情页地址（id）带回来，够我们抓 HTML 了
  let detail = null;
  try {
    detail = await gateway.detail(entry.id, { id: first.id });
  } catch (err) {
    return { ok: false, reason: `详情打不开：${err.message}` };
  }
  const bookUrl = detail?.id || first.id;
  let html = '';
  try {
    const res = await client.get(bookUrl);
    html = res.text;
  } catch (err) {
    return { ok: false, reason: `详情页抓取失败：${err.message}` };
  }

  // 详情页没有目录时，很多站把目录放在 tocUrl（分页目录页）上
  let pages = [{ url: bookUrl, html }];
  const tocUrl = detail?.tocUrl && detail.tocUrl !== bookUrl ? detail.tocUrl : '';
  if (tocUrl && !probeTocSelectors(html, bookUrl).length) {
    const res = await client.get(tocUrl).catch(() => null);
    if (res?.text) pages.push({ url: tocUrl, html: res.text });
  }

  const candidates = [];
  for (const page of pages) {
    for (const hit of probeTocSelectors(page.html, page.url)) {
      candidates.push({ ...hit, page: page.url });
      if (candidates.length >= (opts.maxProbe || 6)) break;
    }
    if (candidates.length) break;
  }
  if (!candidates.length) {
    return { ok: false, reason: '详情页里找不到像目录的链接（站点可能真的没放目录）', candidates: [] };
  }

  // 逐个验证：第一章正文必须真的抓得出来。目录第一条可能是「最新章节」、
  // 广告或卷名，抽 4 条验证能显著减少「有目录但第一条抓不到正文」的误判。
  for (const cand of candidates) {
    let body = '';
    let sample = null;
    for (const row of cand.sample.slice(0, Math.max(1, opts.maxSamples || 4))) {
      try {
        const data = await gateway.content(entry.id, { id: row.href }, { skipCache: true });
        body = data?.text || data?.content || '';
      } catch {
        body = '';
      }
      if (looksLikeBody(body)) {
        sample = row;
        break;
      }
    }
    if (!sample) continue;

    const nextRules = {
      'ruleToc.chapterList': cand.selector,
      'ruleToc.chapterName': 'text',
      'ruleToc.chapterUrl': 'href'
    };
    if (opts.dryRun) {
      return { ok: true, dryRun: true, selector: cand.selector, chapters: cand.count, contentChars: String(body).trim().length, applied: [] };
    }

    // 旧规则留档：AI 或人修错了能一键回到原样
    const old = {};
    for (const [k, v] of Object.entries(nextRules)) {
      const seg = k.split('.');
      old[k] = entry.raw?.[seg[0]]?.[seg[1]] ?? null;
    }
    const beforeRaw = JSON.parse(JSON.stringify(entry.raw || {}));
    const beforeRepaired = entry.repaired ?? null;
    const raw = JSON.parse(JSON.stringify(entry.raw || {}));
    raw.ruleToc = raw.ruleToc && typeof raw.ruleToc === 'object' ? raw.ruleToc : {};
    raw.ruleToc.chapterList = cand.selector;
    raw.ruleToc.chapterName = 'text';
    raw.ruleToc.chapterUrl = 'href';
    const snapshot = await saveSnapshot(ctx.registry.configDir || 'config', entry.id, beforeRaw).catch(() => '');
    ctx.registry.patch(entry.id, {
      raw,
      repaired: {
        at: new Date().toISOString(),
        by: 'toc-selector',
        fields: Object.keys(nextRules),
        backup: old,
        snapshot: snapshot ? path.relative(ctx.registry.configDir || 'config', snapshot) : ''
      }
    });
    await ctx.registry.save().catch(() => {});
    await gateway.invalidate(entry.id);

    // 写回后必须用真实调用复核，不能拿探测结果当结论。
    // 复核不过就当场回滚——「改坏了留在源上」比不改更糟。
    const after = await gateway.detail(entry.id, { id: first.id }).catch(() => null);
    const chapters = after?.chapters?.length || 0;
    if (chapters <= 0) {
      ctx.registry.patch(entry.id, { raw: beforeRaw, repaired: beforeRepaired });
      await ctx.registry.save().catch(() => {});
      await gateway.invalidate(entry.id);
      return {
        ok: false,
        rolledBack: true,
        selector: cand.selector,
        chapters: 0,
        contentChars: String(body).trim().length,
        candidates: candidates.map((c) => ({ selector: c.selector, count: c.count, named: c.named })),
        reason: '规则写回后目录仍为空，已自动回滚'
      };
    }
    return {
      ok: chapters > 0,
      selector: cand.selector,
      chapters,
      contentChars: String(body).trim().length,
      candidates: candidates.map((c) => ({ selector: c.selector, count: c.count, named: c.named })),
      applied: Object.keys(nextRules),
      reason: ''
    };
  }

  return {
    ok: false,
    reason: '试过的候选容器都抓不到正文，可能需要人看',
    candidates: candidates.map((c) => ({ selector: c.selector, count: c.count, named: c.named }))
  };
}


/** 常见正文容器。只做「正文抓取」这一件事，不猜登录、不猜接口。 */
const CONTENT_SELECTORS = [
  '#content',
  '#chaptercontent',
  '#chapter-content',
  '#booktext',
  '#booktxt',
  '#txtContent',
  '#article',
  '.chapter-content',
  '.read-content',
  '.article-content',
  '.entry-content',
  '.content',
  'article',
  'main .text',
  'div.text'
];

/** 在章节 HTML 里找正文容器；文案越长、越像正文，排得越前。 */
export function probeContentSelectors(html) {
  const $ = loadHtml(String(html || ''));
  const hits = [];
  for (const selector of CONTENT_SELECTORS) {
    let node;
    try {
      node = $(selector).first();
    } catch {
      continue;
    }
    if (!node.length) continue;
    const text = String(node.text() || '').replace(/\s+/g, ' ').trim();
    if (text.length < 100) continue;
    if (/<(?:div|p|br|span|script)\b/i.test(text)) continue;
    hits.push({ selector, chars: text.length, sample: text.slice(0, 60) });
  }
  hits.sort((a, b) => b.chars - a.chars);
  return hits;
}

/**
 * 确定性修正文：抓第一章 HTML，试常见正文容器，写回后用 gateway.content 复核。
 * 只处理 Legado 的 HTML 源；JSON 接口源没有可试的 DOM 容器时直接返回失败。
 */
export async function repairContent(ctx, entry, opts = {}) {
  const { gateway } = ctx;
  const rt = await gateway.runtime(entry.id);
  const client = rt.adapter?.client || rt.client;
  if (!client?.get) return { ok: false, reason: '这个源没有 HTTP 客户端，跳过正文探测' };

  const home = await gateway.home(entry.id).catch(() => null);
  const first = home?.items?.[0];
  if (!first?.id) return { ok: false, reason: '首页取不到条目，先修列表再修正文' };
  const detail = await gateway.detail(entry.id, { id: first.id }).catch((err) => {
    throw new Error(`详情打不开：${err.message}`);
  });
  const chapter = detail?.chapters?.[0];
  const pageUrl = chapter?.url || chapter?.id;
  if (!pageUrl) return { ok: false, reason: '详情里没有章节，先修目录再修正文' };

  let html = '';
  try {
    const res = await client.get(pageUrl);
    html = res.text;
  } catch (err) {
    return { ok: false, reason: `章节页抓取失败：${err.message}` };
  }
  const candidates = probeContentSelectors(html);
  if (!candidates.length) return { ok: false, reason: '章节页里找不到像正文的容器，可能需要人看', candidates: [] };

  const best = candidates[0];
  if (opts.dryRun) {
    return { ok: true, dryRun: true, selector: best.selector, contentChars: best.chars, candidates };
  }

  const old = entry.raw?.ruleContent?.content ?? null;
  const beforeRaw = JSON.parse(JSON.stringify(entry.raw || {}));
  const beforeRepaired = entry.repaired ?? null;
  const raw = JSON.parse(JSON.stringify(entry.raw || {}));
  raw.ruleContent = raw.ruleContent && typeof raw.ruleContent === 'object' ? raw.ruleContent : {};
  raw.ruleContent.content = best.selector;
  const snapshot = await saveSnapshot(ctx.registry.configDir || 'config', entry.id, beforeRaw).catch(() => '');
  ctx.registry.patch(entry.id, {
    raw,
    repaired: {
      at: new Date().toISOString(),
      by: 'content-selector',
      fields: ['ruleContent.content'],
      backup: { 'ruleContent.content': old },
      snapshot: snapshot ? path.relative(ctx.registry.configDir || 'config', snapshot) : ''
    }
  });
  await ctx.registry.save().catch(() => {});
  await gateway.invalidate(entry.id);

  const after = await gateway.content(entry.id, { id: chapter.id || pageUrl }, { skipCache: true }).catch(() => null);
  const text = String(after?.text || after?.content || '').trim();
  if (text.length < 100) {
    ctx.registry.patch(entry.id, { raw: beforeRaw, repaired: beforeRepaired });
    await ctx.registry.save().catch(() => {});
    await gateway.invalidate(entry.id);
    return {
      ok: false,
      rolledBack: true,
      selector: best.selector,
      contentChars: text.length,
      candidates: candidates.slice(0, 6),
      reason: '规则写回后正文仍为空，已自动回滚'
    };
  }
  return { ok: true, selector: best.selector, contentChars: text.length, candidates: candidates.slice(0, 6), applied: ['ruleContent.content'] };
}

/** 回滚到 repaired.backup 里记的旧规则。 */
export async function rollbackRepair(ctx, entry) {
  const configDir = ctx.registry.configDir || 'config';
  // 首选整份快照（连字段结构一起还原）；没有快照再退回只还原改过的那几个字段
  const snapshot = await loadSnapshot(configDir, entry.id);
  if (snapshot) {
    ctx.registry.patch(entry.id, { raw: snapshot.raw, repaired: null });
    await ctx.registry.save().catch(() => {});
    await ctx.gateway.invalidate(entry.id);
    return { ok: true, restored: Object.keys(snapshot.raw || {}), from: 'snapshot', at: snapshot.at };
  }
  const backup = entry.repaired?.backup;
  if (!backup || typeof backup !== 'object') return { ok: false, reason: '这个源没有可回滚的修复记录' };
  const raw = JSON.parse(JSON.stringify(entry.raw || {}));
  for (const [key, value] of Object.entries(backup)) {
    const segs = key.split('.');
    if (segs.length < 2) continue;
    if (!raw[segs[0]] || typeof raw[segs[0]] !== 'object') raw[segs[0]] = {};
    if (value === null) delete raw[segs[0]][segs[1]];
    else raw[segs[0]][segs[1]] = value;
  }
  ctx.registry.patch(entry.id, { raw, repaired: null });
  await ctx.registry.save().catch(() => {});
  await ctx.gateway.invalidate(entry.id);
  return { ok: true, restored: Object.keys(backup) };
}
