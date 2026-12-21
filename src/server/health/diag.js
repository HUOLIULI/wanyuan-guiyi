/**
 * 单源五步诊断：首页 → 分类 → 详情 → 目录 → 正文，逐步记录耗时和失败环节。
 * 只依赖 gateway 和 registry，不读写体检文件。
 */
import { t4KeyOf } from '../t4.js';
import { withTimeout } from './common.js';

export function findEntry(registry, raw) {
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
