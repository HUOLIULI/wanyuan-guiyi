/**
 * 源接入（intake）门面。
 *
 * 内部按职责拆开，改哪块动哪个文件：
 *   intake/classify.js  判定媒体类型、标签、分组、风险提示
 *   intake/parse.js     把粘贴的文本拆成条目（地址清单 / 整块内容）
 *   intake/preview.js   干跑：载荷 / 地址 / 文本 → 卡片 + 汇总
 *   intake/commit.js    入库：注册 + 可选探活
 *
 * 这里只做转发，保持 `../core/intake.js` 这个入口稳定，调用方不用跟着目录变。
 */
export {
  MEDIA_TAG,
  MEDIA_CATEGORY,
  MEDIA_GROUP,
  ENGINE_LABEL,
  nameOf,
  classifyMedia,
  groupOf,
  describe,
  knownEndpoints
} from './intake/classify.js';

export { parseSourceList, looksLikeUrlList, expandXmlConfig } from './intake/parse.js';

export { previewPayload, previewSource, preview, summarize } from './intake/preview.js';

export { commit, probeSource } from './intake/commit.js';
