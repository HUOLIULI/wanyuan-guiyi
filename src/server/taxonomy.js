/**
 * 分类（taxonomy）的服务端出口：看统计、批量自动分、手改、AI 补。
 *
 * 分四种「谁来定」，优先级从高到低：用户手改 > AI > 内容实测 > 规则。
 * 这条线在成熟度判定上踩过坑（adult 字段被批量操作冲掉），所以这里每一档都记
 * `catsBy`，重新自动分类只覆盖 `auto`，不动手改和 AI 的结论。
 */
import { readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { classify, summarize, tagOptions, MAX_TAGS, primaryOf, formTagOf } from '../core/taxonomy-tags.js';
import { aiSettings, chatJson } from '../ai/provider.js';
import { strongTagOfName, classifyByContent, explainSample } from '../core/content-class.js';
import { pMap } from '../core/pmap.js';

export function registerTaxonomy(router, ctx) {
  const classMap = () => ctx.classScan?.classMap?.() || {};
  const allEntries = () => ctx.registry.list({ enabled: true });

  router.get('/api/v1/taxonomy', async () => {
    const entries = allEntries();
    const cm = classMap();
    const sum = summarize(entries, { classMap: cm });
    return {
      total: entries.length,
      ...sum,
      // 有分类表的源数：这个数直接决定「按分类表判」能覆盖多少条，
      // 比「未打标」更能说明问题——不是规则不够，是还没扫到
      classScanned: Object.keys(cm).length,
      options: tagOptions(),
      maxTags: MAX_TAGS
    };
  });

  // 批量自动分类：只重算规则那档，手改和 AI 的跳过
  router.post('/api/v1/taxonomy/scan', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const dry = body?.dry === true;
    const cm = classMap();
    let changed = 0;
    let tagged = 0;
    let kept = 0;
    const samples = [];
    for (const entry of allEntries()) {
      if (entry.catsBy === 'user' || entry.catsBy === 'ai' || entry.catsBy === 'content') {
        kept++;
        continue;
      }
      const tax = classify(entry, { classes: cm[entry.id] || null });
      const before = Array.isArray(entry.cats) ? entry.cats.join(',') : '';
      const after = tax.tags.join(',');
      if (after) tagged++;
      if (before === after && entry.catsBy === (tax.tags.length ? 'auto' : undefined)) continue;
      if (samples.length < 8 && tax.tags.length) {
        samples.push({ id: entry.id, name: entry.name, cats: tax.tags, from: tax.from });
      }
      if (dry) {
        changed++;
        continue;
      }
      if (tax.tags.length) {
        entry.cats = tax.tags;
        entry.catsBy = 'auto';
      } else {
        delete entry.cats;
        delete entry.catsBy;
      }
      changed++;
    }
    if (!dry && changed) await ctx.registry.save?.();
    return { dry, total: allEntries().length, changed, tagged, kept, samples };
  });

  // 手改一条：cats 传空数组 = 撤销手改，回到自动判定
  router.post('/api/v1/taxonomy/source', async (req) => {
    const body = await readJsonBody(req);
    const id = String(body?.id || '').trim();
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 id', 400);
    const entry = ctx.registry.get(id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${id}`, 404);
    const cats = (Array.isArray(body?.cats) ? body.cats : [])
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, MAX_TAGS);
    const cm = classMap();
    if (!cats.length) {
      // 撤销手改要当场回到自动判定：只删字段的话，这条会一直显示「无分类」，
      // 直到下一次「重新分类」才补回来——用户会以为撤销把分类弄丢了
      delete entry.cats;
      delete entry.catsBy;
      const auto = classify(entry, { classes: cm[id] || null });
      if (auto.tags.length) {
        entry.cats = auto.tags;
        entry.catsBy = 'auto';
      }
    } else {
      entry.cats = cats;
      entry.catsBy = 'user';
    }
    await ctx.registry.save?.();
    const tax = classify(entry, { classes: cm[id] || null });
    return { id, name: entry.name, primary: tax.primary, cats: tax.tags, by: tax.by };
  });

  // ---- 内容实测：真拉这个源的分类与条目，按「里面到底有什么」判题材 ----
  // 为什么不放进 /scan：/scan 是纯计算（读库里的字段），毫秒级；
  // 这个要逐源请求上游，一个源 6~7 次请求，几十个源就是几分钟，必须后台跑。
  const probe = { running: false, at: 0, done: 0, total: 0, ok: 0, none: 0, failed: 0, dry: false, last: [] };

  const probeState = () => ({ ...probe });

  router.get('/api/v1/taxonomy/probe', async () => probeState());

  router.post('/api/v1/taxonomy/probe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    if (probe.running) throw new AppError(ErrorCode.BAD_REQUEST, '已经有一轮内容判定在跑，等它完', 409);
    const dry = body?.dry === true;
    const limit = Math.max(1, Math.min(60, Number(body?.limit) || 20));
    const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
    // 默认只挑「还没定论」的源：手改/AI/已实测过的都不重跑，那是浪费上游请求
    const pool = allEntries().filter((e) => {
      if (e.catsBy === 'user' || e.catsBy === 'ai') return false;
      return ids.length ? ids.includes(e.id) : e.catsBy !== 'content';
    }).slice(0, limit);

    probe.running = true;
    probe.at = Date.now();
    probe.done = 0;
    probe.total = pool.length;
    probe.ok = 0;
    probe.none = 0;
    probe.failed = 0;
    probe.dry = dry;
    probe.last = [];

    (async () => {
      let changed = false;
      // 源之间并发 2：一个源要拉 4~5 个分类，串行跑 20 条得十来分钟，
      // 手机上没人会等；并发太高又容易把上游打出 503，2 是实测的折中。
      await pMap(pool, async (entry) => {
        probe.done++;
        try {
          const sample = await ctx.gateway.contentSample(entry.id, { classes: 4, per: 15 });
          const verdict = classifyByContent({ mediaType: entry.mediaType, classes: sample.classes, items: sample.items });
          const why = verdict || explainSample({ mediaType: entry.mediaType, classes: sample.classes, items: sample.items });
          if (verdict) {
            probe.ok++;
            if (!dry) {
              // 形态（CMS/JS/PY）与题材并列写：用户要的分法里「短剧 / CMS / 影视」
              // 本来就是同一层的两种说法，判出题材不该把「这是采集站」这条信息弄丢
              // 形态只给影视并列：小说源九成是 legado，标个「书源」等于把 160 条
              // 贴成同一个标签，比不标更没用（这条在 v0.14 就定过，这里不能再破）
              const form = entry.mediaType === 'video' ? formTagOf(entry) : '';
              const tags = [verdict.tag, form].filter(Boolean).slice(0, MAX_TAGS);
              entry.cats = tags;
              entry.catsBy = 'content';
              entry.catsWhy = {
                tag: verdict.tag, form, from: verdict.from, share: verdict.share, n: verdict.n,
                evidence: verdict.evidence, at: Date.now()
              };
              delete entry.catsNone;
              changed = true;
            }
          } else {
            probe.none++;
            // 判不出 ≠ 没结论：结论就是「这是个综合站」。落一个 catsNone，
            // 让分类逻辑别再拿站名去猜（名字里带「电影」的综合站会被判成电影站）。
            // thin（没拉到样本）不算结论：只记一笔，不动分类
            // 名字自报「短剧/动漫/听书/漫画」的不写 catsNone：那不是猜。
            const strong = strongTagOfName(entry.name);
            if (!dry && !why.thin && !strong && entry.catsBy !== 'user' && entry.catsBy !== 'ai') {
              delete entry.cats;
              delete entry.catsBy;
              delete entry.catsWhy;
              entry.catsNone = { at: Date.now(), reason: why.reason, n: sample.total, classes: sample.classes.length };
              changed = true;
            } else if (!dry && strong) {
              // 让规则按名字把「短剧」标回去（下次 /api/v1/taxonomy 自会重算）
              delete entry.catsNone;
              if (entry.catsBy === 'content') {
                delete entry.cats;
                delete entry.catsBy;
                delete entry.catsWhy;
              }
              changed = true;
            }
          }
          if (probe.last.length < 8) {
            probe.last.push({ id: entry.id, name: entry.name, tag: verdict?.tag || '', share: verdict?.share ?? null, from: verdict?.from || '', reason: verdict ? '' : why.reason });
          }
        } catch (err) {
          probe.failed++;
          if (probe.last.length < 8) {
            probe.last.push({ id: entry.id, name: entry.name, tag: '', share: null, from: '', reason: '拉不到内容：' + (err?.message || String(err)).slice(0, 80) });
          }
        }
      }, 2);
      if (changed) await ctx.registry.save?.();
      probe.running = false;
    })().catch(() => { probe.running = false; });

    return { started: true, dry, total: pool.length };
  });

  /**
   * AI 补分类：只处理「还没打标」的源，一次最多 limit 条。
   *
   * 限制理由和修源一样：这是拿钱换覆盖率，不该一次把 300 条全丢给模型；
   * 而且批量分类的边际收益很快到顶——前 30 条能分出「短剧」「动漫」，
   * 后面基本都是没有题材信息的综合站，问也问不出东西。
   */
  router.post('/api/v1/taxonomy/ai', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const limit = Math.max(1, Math.min(40, Number(body?.limit) || 20));
    const dry = body?.dry === true;
    const settings = aiSettings(ctx.config || {});
    if (!settings.enabled) {
      throw new AppError(
        ErrorCode.UNSUPPORTED,
        '没配大模型：在 config/sources.json 的 ai 段填 baseUrl 与 apiKey 才能用 AI 分类（规则分类不受影响）',
        400
      );
    }
    const cm = classMap();
    const options = tagOptions();
    const targets = allEntries()
      .filter((e) => {
        if (e.catsBy === 'user') return false;
        const tax = classify(e, { classes: cm[e.id] || null });
        return !tax.tags.length;
      })
      .slice(0, limit);

    const done = [];
    const failed = [];
    for (const entry of targets) {
      try {
        const primary = primaryOf(entry);
        const allowed = options[primary] || [];
        if (!allowed.length) continue;
        const json = await chatJson(
          [
            {
              role: 'system',
              content:
                '你是网络小说/漫画/影视站的分类器。只输出 JSON：{"tags":["..."]}。' +
                'tags 只能从给定候选里选，最多 2 个；拿不准就输出空数组，不要硬猜。'
            },
            {
              role: 'user',
              content: [
                `站名：${entry.name || ''}`,
                `一级分类：${primary}`,
                `站点：${entry.url || entry.raw?.bookSourceUrl || ''}`,
                `它自己的分类：${(cm[entry.id] || []).slice(0, 12).join('、') || '（没扫到）'}`,
                `候选标签：${allowed.join('、')}`
              ].join('\n')
            }
          ],
          { config: ctx.config, settings }
        );
        const tags = (Array.isArray(json?.tags) ? json.tags : [])
          .map((t) => String(t || '').trim())
          .filter((t) => allowed.includes(t))
          .slice(0, MAX_TAGS);
        if (!tags.length) {
          failed.push({ id: entry.id, name: entry.name, why: '模型没给出可用标签' });
          continue;
        }
        if (!dry) {
          entry.cats = tags;
          entry.catsBy = 'ai';
        }
        done.push({ id: entry.id, name: entry.name, cats: tags });
      } catch (err) {
        failed.push({ id: entry.id, name: entry.name, why: err?.message || String(err) });
      }
    }
    if (!dry && done.length) await ctx.registry.save?.();
    return { dry, asked: targets.length, tagged: done.length, done, failed, model: settings.model };
  });
}
