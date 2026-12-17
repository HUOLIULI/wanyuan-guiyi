/**
 * 源质量：把「体检记录」翻译成人能理解、机器能排序的质量等级。
 *
 * 注意这里不伪造可用性：没有体检记录的源就是 untested，不会因为
 * enabled=true 就当成可用。T4 默认闸门只排除明确失败的源，降级源仍保留，
 * 但会在管理台里被标出来，避免用户把「能出源」误认为「源都好用」。
 */
export const QUALITY = {
  playable: { label: '可用', rank: 6, tone: 'ok' },
  readable: { label: '可读', rank: 5, tone: 'ok' },
  searchable: { label: '仅检索', rank: 4, tone: 'warn' },
  degraded: { label: '降级', rank: 3, tone: 'warn' },
  untested: { label: '未测', rank: 2, tone: 'muted' },
  failed: { label: '失败', rank: 1, tone: 'bad' },
  disabled: { label: '已停用', rank: 0, tone: 'off' }
};

const FAIL_ONLY_WARN = new Set(['paging', 'search', 'search-miss']);

function hasContent(row) {
  return Number(row?.body) > 0 ||
    Number(row?.chapters) > 0 ||
    Number(row?.items) > 0 ||
    Number(row?.lines) > 0 ||
    Number(row?.playOk) > 0 ||
    row?.play === true;
}

/**
 * 一条注册源的质量。
 * - 明确 ok=false 但有内容：仍算 failed，闸门默认不出；管理台显示失败原因。
 * - ok=true 但 fail 只有翻页/搜索：降级，仍可出源。
 * - 有正文/章节/播放：分别标可读/可用；只有列表则标仅检索。
 */
export function qualityOf(entry, row) {
  if (entry && entry.enabled === false) return 'disabled';
  if (!row) return 'untested';
  if (row.ok === false) return 'failed';
  const fail = Array.isArray(row.fail) ? row.fail.filter(Boolean) : [];
  if (row.degraded === true || (fail.length && !fail.every((x) => FAIL_ONLY_WARN.has(x)))) {
    return 'degraded';
  }
  if (fail.length) return 'degraded';
  if (Number(row.body) > 0 || Number(row.playOk) > 0 || row.play === true) return 'playable';
  if (Number(row.chapters) > 0) return 'readable';
  return 'searchable';
}

/** 直播/猫源没有统一 health 行，用它们自己的运行状态折算同一套质量词。 */
export function qualityOfStatus(status) {
  if (status === 'ok') return 'playable';
  if (status === 'bad') return 'failed';
  if (status === 'off') return 'disabled';
  if (status === 'warn') return 'degraded';
  return 'untested';
}

export function qualityMeta(id) {
  return QUALITY[id] || QUALITY.untested;
}

export function qualityLabel(id) {
  return qualityMeta(id).label;
}

export function qualityRank(id) {
  return qualityMeta(id).rank;
}

/** 仅用于生成统计/说明：是否属于「明确失败」。 */
export function isFailedQuality(id) {
  return id === 'failed';
}

export { hasContent };
