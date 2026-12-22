/** 分类器共用的白名单与保护规则（模型版与本地规则版必须同一口径）。 */
import { categoryFromMedia } from '../core/taxonomy.js';

/** 分类器只认这些一级分类；live 有独立直播源，adult 由频道控制，不让模型改。 */
export const CLASSIFY_CATEGORIES = ['book', 'comic', 'audio', 'film', 'web', 'music'];

/** 源的当前分类是否允许自动改。 */
export function canAutoClassify(entry = {}, { force = false } = {}) {
  if (!entry || entry.channel === 'adult') return false;
  if (force) return true;
  if (entry.groupSource === 'manual') return false;
  if (entry.groupSource === 'ai') return true;
  // 旧数据没有 groupSource：当前分类等于「按媒体类型兜底」才视为未手改。
  const fallback = categoryFromMedia(entry.mediaType);
  return !entry.group || entry.group === fallback;
}

/**
 * 统一落一条分类结论：低置信度、分类未变只记录不写源。
 * 模型版和本地规则版必须共用这一份，否则两边「什么算采用」会慢慢跑偏。
 */
export function classifyVerdict(entry, verdict, { minConfidence = 0.65, dryRun = false, model = '' } = {}) {
  const row = {
    id: entry.id,
    name: entry.name,
    from: entry.group || '',
    to: verdict.category,
    confidence: verdict.confidence,
    reason: verdict.reason,
    applied: false
  };
  if (verdict.confidence < minConfidence || verdict.category === entry.group) return row;
  row.applied = true;
  if (!dryRun) {
    entry.group = verdict.category;
    entry.groupSource = 'ai';
    entry.aiClass = {
      at: Date.now(),
      confidence: verdict.confidence,
      reason: verdict.reason,
      model
    };
  }
  return row;
}
