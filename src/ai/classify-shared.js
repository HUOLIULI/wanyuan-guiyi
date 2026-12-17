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
