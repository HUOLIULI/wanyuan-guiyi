/**
 * 没接大模型时的本地分类器。
 *
 * 它不是“假装 AI”：只认站名 / 媒体类型 / 首屏分类名里明确的词，证据不足就返回低置信度，
 * 由上层按 minConfidence 丢掉。目的是让「体检中自动分类」在没 apiKey 的机器上也能用，
 * 而不是按钮点下去只弹一句“配 apiKey 后启用”。
 */
import { categoryFromMedia } from '../core/taxonomy.js';
import { canAutoClassify, CLASSIFY_CATEGORIES } from './classify-shared.js';

const RULES = [
  { category: 'comic', re: /(漫画|漫畫|条漫|條漫|韩漫|日漫|漫咖|漫城|看漫|comic)/i, confidence: 0.9 },
  { category: 'audio', re: /(听书|聽書|有声|有聲|电台|電台|广播|廣播|评书|評書|相声|相聲|audio)/i, confidence: 0.88 },
  { category: 'music', re: /(音乐|音樂|音源|歌曲|无损|無損|歌单|歌單|music)/i, confidence: 0.85 },
  { category: 'web', re: /(rss|订阅|訂閱|博客|资讯|資訊|新闻|新聞|网页|網頁)/i, confidence: 0.84 },
  { category: 'film', re: /(影视|影視|电影|電影|电视剧|電視劇|短剧|短劇|剧场|劇場|影院|视频|視頻|采集|採集|动漫|動漫)/i, confidence: 0.84 },
  { category: 'book', re: /(书屋|書屋|书斋|書齋|小说|小說|文学|文學|读书|讀書|书城|書城|阅读|閱讀|中文网|中文網|笔趣阁|筆趣閣)/i, confidence: 0.8 }
];

function textOf(entry, samples = {}) {
  const sample = samples[entry.id] || {};
  return [
    entry.name,
    entry.userGroup,
    entry.groupLabel,
    entry.sourceGroup,
    ...(sample.classes || []),
    ...(sample.titles || []).slice(0, 4)
  ]
    .filter(Boolean)
    .join(' ');
}

/** 给一条源一个分类判断；返回 null 表示没有足够证据。 */
export function localClassifyOne(entry, samples = {}) {
  const text = textOf(entry, samples);
  for (const rule of RULES) {
    if (rule.re.test(text)) {
      return { category: rule.category, confidence: rule.confidence, reason: `站名/分类命中「${text.match(rule.re)[0]}」` };
    }
  }
  const byMedia = categoryFromMedia(entry.mediaType);
  if (byMedia && CLASSIFY_CATEGORIES.includes(byMedia)) {
    return { category: byMedia, confidence: 0.7, reason: `按媒体类型 ${entry.mediaType || 'unknown'} 兜底` };
  }
  return null;
}

export function classifyLocally({
  entries = [],
  samples = {},
  force = false,
  dryRun = false,
  minConfidence = 0.65
} = {}) {
  const rows = [];
  let skipped = 0;
  for (const entry of entries) {
    if (!canAutoClassify(entry, { force })) {
      skipped++;
      continue;
    }
    const verdict = localClassifyOne(entry, samples);
    if (!verdict) {
      skipped++;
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
        model: '本地规则'
      };
    }
    rows.push(row);
  }
  const applied = rows.filter((r) => r.applied);
  const changed = applied.filter((r) => r.from !== r.to).length;
  return {
    enabled: true,
    local: true,
    model: '本地规则',
    checked: entries.length - skipped,
    applied: applied.length,
    changed,
    skipped,
    failed: 0,
    rows,
    reason: `本地规则：判 ${entries.length - skipped} 条，采用 ${applied.length} 条，改动 ${changed} 条${skipped ? `，跳过 ${skipped} 条（手改/圣人/证据不足）` : ''}`
  };
}
