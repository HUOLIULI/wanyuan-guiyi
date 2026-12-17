/**
 * 源的一级分类：体检时顺手让模型判「这到底是书、漫画、听书还是影视」。
 *
 * 和 taxonomy.js 的「题材标签」不是一回事：
 *   - 这里判 category（book / comic / audio / film / web / music），决定源池怎么分组；
 *   - taxonomy 判的是「玄幻 / 短剧 / 动漫」这类题材，写在 cats 上。
 *
 * 三条边界：
 *   1. 手改过的源不碰：groupSource=manual 直接跳过；
 *   2. 已有非默认分类的也不碰，除非显式 force——旧数据没有标记，靠这条兜住；
 *   3. 模型没把握（confidence 低于阈值）就不写，宁可留空也不猜。
 */
import { chatJson } from './provider.js';
import { pMap } from '../core/pmap.js';
import { classifyLocally } from './heuristic.js';
import { CLASSIFY_CATEGORIES, canAutoClassify } from './classify-shared.js';

export { CLASSIFY_CATEGORIES, canAutoClassify };

const LABEL = {
  book: '小说/书籍（文字阅读）',
  comic: '漫画（图片型目录）',
  audio: '听书/电台（音频）',
  film: '影视/短剧（视频）',
  web: '网页/RSS 订阅',
  music: '音源/音乐'
};


/** 把一条源压成模型需要的最小上下文，不带 raw 规则，避免 prompt 被规则文本淹没。 */
export function classifyPromptItem(entry, sample = {}) {
  const titles = (sample.titles || []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8);
  const classes = (sample.classes || []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10);
  return {
    id: entry.id,
    name: String(entry.name || '').slice(0, 80),
    engine: entry.engine || '',
    mediaType: entry.mediaType || '',
    current: entry.group || '',
    sourceGroup: String(entry.userGroup || '').slice(0, 40),
    classes,
    titles
  };
}

export function buildClassifyMessages(items) {
  return [
    {
      role: 'system',
      content:
        '你是内容源分类器。根据站名、引擎、媒体类型、站点自己的分类名和首屏标题，判断每个源的一级分类。' +
        '只输出 JSON：{"items":[{"id":"原样返回","category":"book|comic|audio|film|web|music","confidence":0到1,"reason":"不超过20字"}]}。' +
        '规则：文字小说/书屋→book；图片漫画/条漫→comic；有声书/听书/电台→audio；电影/剧集/短剧/采集站→film；' +
        'RSS/网页文章→web；音乐/音源→music。证据不足就 confidence<0.6，不要硬猜。'
    },
    {
      role: 'user',
      content:
        '候选分类：\n' +
        CLASSIFY_CATEGORIES.map((id) => `${id} = ${LABEL[id]}`).join('\n') +
        '\n\n待判源（JSON）：\n' +
        JSON.stringify(items)
    }
  ];
}

/** 容错解析：模型偶尔把数组直接放在顶层，或套一层 items。 */
export function parseClassifyReply(json) {
  const arr = Array.isArray(json) ? json : Array.isArray(json?.items) ? json.items : [];
  const out = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim();
    const category = String(raw.category || '').trim();
    if (!id || !CLASSIFY_CATEGORIES.includes(category)) continue;
    const confidence = Math.max(0, Math.min(1, Number(raw.confidence) || 0));
    out.push({
      id,
      category,
      confidence,
      reason: String(raw.reason || '').slice(0, 80)
    });
  }
  return out;
}

/**
 * 批量分类并落库。
 *
 * @param {object} opts
 * @param {Array} opts.entries 候选源
 * @param {object} opts.samples { [id]: {titles,classes} } 体检时抓到的首屏样本
 * @param {object} opts.config 全局配置
 * @param {object} [opts.settings] aiSettings 结果，可注入
 * @param {Function} [opts.chat] 测试用；默认 chatJson
 */
export async function classifySources({
  entries = [],
  samples = {},
  config = {},
  settings = null,
  logger = null,
  dryRun = false,
  force = false,
  batchSize = 16,
  concurrency = 2,
  minConfidence = 0.65,
  chat = chatJson
} = {}) {
  const cfg = settings || (await import('./provider.js')).aiSettings(config);
  if (!cfg.enabled) {
    // 没 apiKey 时不把按钮做成死的：走本地规则，证据不足的条目按 minConfidence 丢掉。
    // 返回里 local=true / model='本地规则'，前端能明确区分，不会冒充模型结果。
    return classifyLocally({ entries, samples, force, dryRun, minConfidence });
  }

  const candidates = [];
  let skipped = 0;
  for (const entry of entries) {
    if (!canAutoClassify(entry, { force })) {
      skipped++;
      continue;
    }
    candidates.push(entry);
  }

  const chunks = [];
  for (let i = 0; i < candidates.length; i += batchSize) chunks.push(candidates.slice(i, i + batchSize));
  const rows = [];
  let failed = 0;

  await pMap(
    chunks,
    async (chunk) => {
      const items = chunk.map((entry) => classifyPromptItem(entry, samples[entry.id] || {}));
      let json = null;
      try {
        json = await chat(buildClassifyMessages(items), { config, settings: cfg });
      } catch (err) {
        logger?.warn?.('AI 分类请求失败', { err: err?.message || String(err) });
      }
      if (!json) {
        failed += chunk.length;
        return;
      }
      const byId = new Map(parseClassifyReply(json).map((x) => [x.id, x]));
      for (const entry of chunk) {
        const verdict = byId.get(entry.id);
        if (!verdict) {
          failed++;
          continue;
        }
        const row = {
          id: entry.id,
          name: entry.name,
          from: entry.group || '',
          to: verdict.category,
          confidence: verdict.confidence,
          reason: verdict.reason,
          applied: false
        };
        if (verdict.confidence < minConfidence || verdict.category === entry.group) {
          rows.push(row);
          continue;
        }
        row.applied = true;
        if (!dryRun) {
          entry.group = verdict.category;
          entry.groupSource = 'ai';
          entry.aiClass = {
            at: Date.now(),
            confidence: verdict.confidence,
            reason: verdict.reason,
            model: cfg.model || ''
          };
        }
        rows.push(row);
      }
    },
    Math.max(1, Math.min(4, Number(concurrency) || 2))
  );

  const applied = rows.filter((r) => r.applied);
  const changed = applied.filter((r) => r.from !== r.to).length;
  return {
    enabled: true,
    model: cfg.model || '',
    checked: candidates.length,
    applied: applied.length,
    changed,
    skipped,
    failed,
    rows,
    // 给管理台一句能直接显示的总结，不用前端自己拼接
    reason: `问了 ${candidates.length} 条，采用 ${applied.length} 条，改动 ${changed} 条${skipped ? '，跳过手改/圣人 ' + skipped + ' 条' : ''}`
  };
}
