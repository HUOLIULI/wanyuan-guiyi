/**
 * 刷新记录与失败退避：给 IPTV / EPG 源共用。
 *
 * 只做三件事：留最近 3 次刷新结果、连续失败时算下次可试时间、成功立即清零。
 * 不负责网络、不负责持久化；调用方把结果写回自己的源记录即可。
 */

const HOUR = 3600 * 1000;
export const MAX_HISTORY = 3;

/** 12h、24h、48h、72h，之后固定 72h；作业 12 小时一轮，第一轮失败下一轮仍会重试。 */
export function retryDelayMs(failCount) {
  const n = Math.max(1, Math.floor(Number(failCount) || 1));
  return Math.min(72 * HOUR, 12 * HOUR * 2 ** Math.min(n - 1, 3));
}

/* ── 4xx 退避策略（定稿） ──────────────────────────────────────────────
 * 4xx 不是「上游坏了」，按能不能靠等待恢复分三档：
 *   gone     404 / 410           地址已不存在：不进退避阶梯、不计连续失败，只留证据。
 *                                 继续按 12h 轮次试一次即可，别把退避堆成 72h 假象。
 *   transient 401 / 403 / 429   鉴权过期、被限流、临时封禁：多半会恢复，给 30 分钟短退避。
 *   blocked   其它 4xx           参数/契约不匹配：等人改配置才有意义，不退避、不计数。
 * 5xx 与网络类（状态 0）保持 12/24/48/72h 阶梯不变。
 */
export const CLIENT_GONE_STATUS = Object.freeze([404, 410]);
export const CLIENT_TRANSIENT_STATUS = Object.freeze([401, 403, 429]);
export const SHORT_RETRY_MS = 30 * 60 * 1000;

/** @returns {'gone'|'transient'|'blocked'|''} */
export function clientStatusKind(httpStatus) {
  const s = Number(httpStatus) || 0;
  if (CLIENT_GONE_STATUS.includes(s)) return 'gone';
  if (CLIENT_TRANSIENT_STATUS.includes(s)) return 'transient';
  if (s >= 400 && s < 500) return 'blocked';
  return '';
}

export function inBackoff(rec, now = Date.now()) {
  return Number(rec?.nextRetryAt) > now;
}

/**
 * 写一条刷新记录。
 * - ok=true：result 为 changed / unchanged，清空失败计数与退避；
 * - ok=false：result 为 failed，失败计数 +1，并按计数算 nextRetryAt。
 */
export function noteRefresh(
  rec,
  {
    at = Date.now(),
    ok = false,
    unchanged = false,
    lines = 0,
    channels = 0,
    programmes = 0,
    error = '',
    httpStatus = 0,
    clientError = false
  } = {}
) {
  const statusCode = Number(httpStatus) || 0;
  const isClientError = Boolean(clientError) || (statusCode >= 400 && statusCode < 500);
  const entry = { at, result: ok ? (unchanged ? 'unchanged' : 'changed') : 'failed' };
  if (ok) {
    if (Number(lines)) entry.lines = Number(lines);
    if (Number(channels)) entry.channels = Number(channels);
    if (Number(programmes)) entry.programmes = Number(programmes);
    rec.failCount = 0;
    rec.nextRetryAt = 0;
    // 恢复成功后清掉上次的 HTTP 状态/客户端错误标记。
    rec.httpStatus = 0;
    rec.clientError = false;
    rec.clientKind = '';
  } else {
    entry.error = String(error || '未知错误').slice(0, 300);
    // 4xx（地址失效、鉴权/参数问题等）不是上游服务故障：仍记录失败与退避，
    // 但在历史条目和当前记录上显式打标，供告警层/接口区分。
    // 注意：这里必须「按本次结果覆盖」而不是「只写不清」——否则 404 之后再遇网络错误
    // （status 0）会把上一次的 httpStatus=404 / clientError=true 残留下来，
    // 接口和告警会看到一条已经过期的「客户端错误」（V50 实测复现）。
    rec.httpStatus = (statusCode >= 400 && statusCode < 600) ? statusCode : 0;
    rec.clientError = isClientError;
    if (rec.httpStatus) entry.httpStatus = rec.httpStatus;
    if (rec.clientError) entry.clientError = true;
    const kind = clientStatusKind(statusCode);
    rec.clientKind = kind;
    if (kind === 'gone' || kind === 'blocked') {
      // 地址没了 / 参数不对：不计连续失败、不进 12-72h 阶梯，避免「等 72 小时」的假象。
      entry.result = kind;
      rec.failCount = Math.max(0, Number(rec.failCount) || 0);
      rec.nextRetryAt = 0;
    } else {
      rec.failCount = Math.max(0, Number(rec.failCount) || 0) + 1;
      rec.nextRetryAt = at + (kind === 'transient' ? SHORT_RETRY_MS : retryDelayMs(rec.failCount));
      if (kind === 'transient') entry.shortBackoff = true;
    }
  }
  const history = Array.isArray(rec.history) ? rec.history : [];
  rec.history = [...history, entry].slice(-MAX_HISTORY);
  return rec;
}

/** 给接口/界面用的只读快照，避免把内部数组直接暴露出去。 */
export function refreshSummary(rec, now = Date.now()) {
  return {
    failCount: Math.max(0, Number(rec?.failCount) || 0),
    nextRetryAt: Number(rec?.nextRetryAt) || 0,
    backoff: inBackoff(rec, now),
    clientKind: String(rec?.clientKind || ''),
    httpStatus: Number(rec?.httpStatus) || 0,
    history: Array.isArray(rec?.history) ? rec.history.slice(-MAX_HISTORY) : []
  };
}
