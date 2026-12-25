/**
 * 电台流探测。
 *
 * 电台和视频直播的探测口径一致：首字节耗时、拉一小段确认是真实音频/播放列表。
 * 这里直接复用 IPTV 已验证的 probeStream（含 HLS 分片二次确认、内网 SSRF 拦截、
 * ffmpeg 协议「未测而非死链」），电台层只补两件事：
 *   1. 把结果归一成本模块的 protocol（hls / http / https / rtmp…）；
 *   2. 给出「哪些地址可 HTTP 探测」的统一判断。
 *
 * 注意：探测只写结果与连续失败计数，不删除任何电台；是否自动停用由 store 决定。
 */
import { probeStream as iptvProbe, isFfmpegUrl as iptvIsFfmpeg } from '../iptv/probe.js';
import { isHttpUrl } from './parse.js';

export { iptvIsFfmpeg as isFfmpegUrl };

export const DEFAULT_PROBE_TIMEOUT = 5000;

/** 成功结果缓存 6 小时；失败结果只缓存 5 分钟，方便用户「重测」时尽快重试。 */
export const PROBE_TTL_OK = 6 * 3600 * 1000;
export const PROBE_TTL_FAIL = 5 * 60 * 1000;

/**
 * 判定电台线路的播放协议。
 * @param {string} url 原始流地址
 * @param {object|null} [result] probeStream 的结果（可能含 kind/contentType）
 * @returns {'hls'|'http'|'https'|string} hls 表示 HLS 音频播放列表；
 *   http/https 表示可直接拉流的音频（或未知媒体）；其余为 ffmpeg 专有协议名。
 */
export function detectProtocol(url, result = null) {
  const u = String(url || '').trim();
  const ffmpeg = /^([a-z][a-z0-9+.-]*):\/\//i.exec(u);
  if (ffmpeg && !/^https?$/i.test(ffmpeg[1])) return ffmpeg[1].toLowerCase();

  const looksHls =
    /\.(m3u8?)(\?|#|$)/i.test(u) ||
    result?.kind === 'hls' ||
    /mpegurl/i.test(String(result?.contentType || '')) ||
    /^\s*#EXTM3U/i.test(String(result?.text || ''));
  if (looksHls) return 'hls';

  return /^https:/i.test(u) ? 'https' : 'http';
}

/** 只有 http(s) 且非 ffmpeg 专有协议的线路能被主动探测。 */
export function isProbeable(url) {
  return isHttpUrl(url) && !iptvIsFfmpeg(url);
}

/**
 * 探测单条电台线路。
 * @returns {Promise<{ok:boolean|null, protocol:string, [k:string]:any}>}
 *   ok=null 表示「测不了」（如 ffmpeg 协议），不能当成失败计数。
 */
export async function probeRadioStream(url, opts = {}) {
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : DEFAULT_PROBE_TIMEOUT;
  const raw = await iptvProbe(url, {
    timeout,
    allowPrivate: opts.allowPrivate === true
  });
  return { ...raw, protocol: detectProtocol(url, raw) };
}

/** 一次探测结果是否应计入「连续失败」：明确失败才算，超时/内网/协议不可测不计。 */
export function countsAsFailure(result) {
  return !!result && result.ok === false && !result.skipped && result.kind !== 'private';
}
