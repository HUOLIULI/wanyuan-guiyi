/** TVBox / drpy 共用的 vod_* 字段处理。 */

export const LINE_SPLIT = '$$$';
export const EPISODE_SPLIT = '#';

/** 分类 extend 可能是对象、JSON 字符串或空；只接受对象，坏数据一律退回空对象。 */
export function normalizeExtend(extend) {
  if (!extend) return {};
  if (typeof extend === 'string') {
    try {
      return JSON.parse(extend);
    } catch {
      return {};
    }
  }
  return typeof extend === 'object' ? extend : {};
}

/** `vod_play_from` + `vod_play_url` → 统一线路结构。 */
export function parsePlayStrings(from = '', playUrl = '') {
  const froms = String(from || '').split(LINE_SPLIT);
  const groups = String(playUrl || '').split(LINE_SPLIT);
  const lines = [];
  const count = Math.max(froms.length, groups.length);
  for (let i = 0; i < count; i++) {
    const episodes = String(groups[i] || '')
      .split(EPISODE_SPLIT)
      .map((seg, idx) => {
        const pos = seg.indexOf('$');
        const name = pos >= 0 ? seg.slice(0, pos) : `第${idx + 1}集`;
        const url = pos >= 0 ? seg.slice(pos + 1) : seg;
        if (!url) return null;
        return { id: url, name: name || `第${idx + 1}集`, url };
      })
      .filter(Boolean);
    if (!episodes.length) continue;
    lines.push({ name: froms[i] || `线路${lines.length + 1}`, episodes });
  }
  return lines;
}

/** 把任意对象的 vod_* / 常见别名拍平成统一字段。 */
export function pickVod(obj = {}) {
  return {
    id: String(obj.vod_id ?? obj.id ?? obj.video_id ?? obj.url ?? ''),
    title: String(obj.vod_name ?? obj.name ?? obj.title ?? ''),
    cover: String(obj.vod_pic ?? obj.pic ?? obj.cover ?? obj.img ?? ''),
    intro: stripHtml(obj.vod_content ?? obj.des ?? obj.desc ?? obj.intro ?? ''),
    kind: String(obj.type_name ?? obj.type ?? obj.class ?? ''),
    remarks: String(obj.vod_remarks ?? obj.note ?? obj.remarks ?? ''),
    year: String(obj.vod_year ?? obj.year ?? ''),
    area: String(obj.vod_area ?? obj.area ?? ''),
    score: String(obj.vod_score ?? obj.score ?? ''),
    updatedAt: String(obj.vod_time ?? obj.dt ?? obj.last ?? ''),
    actor: String(obj.vod_actor ?? obj.actor ?? ''),
    director: String(obj.vod_director ?? obj.director ?? ''),
    tags: obj.vod_class ? String(obj.vod_class).split(/[,/]/).filter(Boolean) : []
  };
}

export function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .trim();
}
