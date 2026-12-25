/**
 * 直播线路测速：只看「连得上、多久出画面」。
 *
 * 直播源和点播不一样，评判标准就两条：
 *   1. TTFB —— 首字节多快回来，决定点下去要转多久圈；
 *   2. 码率   —— 拉一段真实数据算出来的下载速度，决定会不会卡。
 * 所以这里带 Range 只取前一段就掐断，绝不下整个流（直播流是无限的，下完是不可能的事）。
 *
 * m3u8 会多看一层：先取播放列表，再取列表里第一个分片。只看播放列表的 TTFB 会高估，
 * 因为真正出画面的是分片。
 */
import { isPrivateHost } from '../core/http.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const DEFAULTS = {
  timeout: 4000,
  sampleBytes: 262144,
  playlistBytes: 131072
};

/**
 * 走 ffmpeg 才能播的协议。DSPlayer 的 ffmpegSchemePrefixes 就是这几个，
 * 碰到它们我们测不了速（没法用 HTTP 拉前几个字节），但也不能算「死链」——
 * 壳子会切 mpv 内核去播。所以标成「未测」而不是「不通」。
 */
export const FFMPEG_SCHEMES = ['rtmp', 'rtsp', 'rtp', 'udp', 'srt'];

export function isFfmpegUrl(url) {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(String(url || '').trim());
  return !!m && FFMPEG_SCHEMES.includes(m[1].toLowerCase());
}

function withTimeout(ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('timeout')), ms);
  return { ac, done: () => clearTimeout(timer) };
}

/**
 * 拉前若干字节，返回耗时与首字节耗时。
 * 只读够 sampleBytes 就主动取消——直播流不会自己结束。
 */
async function pull(url, { timeout, sampleBytes, range = false, referer = '' }) {
  const t0 = Date.now();
  const { ac, done } = withTimeout(timeout);
  let bytes = 0;
  let ttfb = null;
  let status = 0;
  let contentType = '';
  let text = '';

  try {
    const headers = { 'User-Agent': UA, Accept: '*/*' };
    // 不给 m3u8 发 Range：有的服务器对播放列表也回 206 并只吐一小段，
    // 拿到的列表是残的，后面按它拼出来的分片地址直接 404。
    // 直播流本来就是无限的，靠「读够 sampleBytes 就取消」掐断更可靠。
    if (range) headers.Range = `bytes=0-${sampleBytes - 1}`;
    if (referer) headers.Referer = referer;
    const res = await fetch(url, { headers, signal: ac.signal, redirect: 'follow' });
    status = res.status;
    contentType = res.headers.get('content-type') || '';

    if (!res.ok) {
      return { ok: false, status, error: `HTTP ${status}`, ms: Date.now() - t0, bytes: 0, ttfb: null, contentType };
    }

    if (!res.body) {
      // 少数环境拿不到流：至少把 TTFB 记上
      return { ok: true, status, ms: Date.now() - t0, bytes: 0, ttfb: Date.now() - t0, contentType, text: '' };
    }

    const reader = res.body.getReader();
    const chunks = [];
    while (bytes < sampleBytes) {
      const { value, done: fin } = await reader.read();
      if (fin) break;
      if (ttfb === null) ttfb = Date.now() - t0;
      bytes += value.byteLength;
      // 只留前 4KB 用来判 m3u8，多了没意义还占内存
      if (text.length < 4096) chunks.push(value);
      if (bytes >= sampleBytes) break;
    }
    try {
      await reader.cancel();
    } catch {
      /* 取消失败不影响结论 */
    }

    if (chunks.length) {
      const buf = Buffer.concat(chunks.map((c) => Buffer.from(c)));
      text = buf.subarray(0, 4096).toString('utf8');
    }

    return { ok: true, status, ms: Date.now() - t0, bytes, ttfb, contentType, text };
  } catch (err) {
    const msg = /abort/i.test(String(err?.message || err)) ? '超时' : String(err?.message || err);
    return { ok: false, status, error: msg, ms: Date.now() - t0, bytes, ttfb, contentType };
  } finally {
    done();
  }
}

/** 从 m3u8 文本里挑第一个媒体分片（跳过 #EXT-X-MAP 之类的初始化段优先取真分片） */
export function firstSegment(playlistText, baseUrl) {
  const lines = String(playlistText || '').split(/\r?\n/);
  let mapUri = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const map = /^#EXT-X-MAP:.*URI="([^"]+)"/i.exec(line);
    if (map) {
      mapUri = map[1];
      continue;
    }
    if (line.startsWith('#')) continue;
    try {
      return new URL(line, baseUrl).toString();
    } catch {
      continue;
    }
  }
  if (mapUri) {
    try {
      return new URL(mapUri, baseUrl).toString();
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * 测一条直播线路。
 * @returns {{ok, ttfb, kbps, ms, bytes, kind, segment, error}}
 *   kind: 'hls' | 'media' | 'unknown'
 */
export async function probeStream(rawUrl, opts = {}) {
  const url = String(rawUrl || '').trim();
  if (isFfmpegUrl(url)) {
    return {
      ok: null,
      skipped: true,
      kind: 'ffmpeg',
      note: 'ffmpeg 协议，只有 mpv 内核能播，未测速',
      ttfb: null,
      kbps: null,
      ms: 0,
      bytes: 0
    };
  }
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, error: '非 http(s) 地址', ttfb: null, kbps: null, ms: 0, bytes: 0, kind: 'invalid' };
  }
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    return { ok: false, error: '地址无法解析', ttfb: null, kbps: null, ms: 0, bytes: 0, kind: 'invalid' };
  }
  const cfg = { ...DEFAULTS, ...opts };
  // 测速会真的发请求，默认挡住内网，不然管理台能被当成内网扫描器；
  // 显式 allowPrivate 仅用于隔离配置中的本机电台/HLS 上游验证。
  if (isPrivateHost(host) && cfg.allowPrivate !== true) {
    return { ok: false, error: '内网地址不测', ttfb: null, kbps: null, ms: 0, bytes: 0, kind: 'private' };
  }

  // 第一次取大一点：既用来判类型，也可能就是完整的播放列表
  const first = await pull(url, { ...cfg, sampleBytes: cfg.playlistBytes });

  if (!first.ok) {
    return {
      ok: false,
      error: first.error || `HTTP ${first.status}`,
      status: first.status,
      ttfb: first.ttfb,
      kbps: null,
      ms: first.ms,
      bytes: first.bytes,
      kind: 'unknown'
    };
  }

  const isHls =
    /\.m3u8(\?|$)/i.test(url) ||
    /mpegurl/i.test(first.contentType) ||
    /^\s*#EXTM3U/i.test(first.text || '');

  if (!isHls) {
    // 直连媒体（flv/mp4/ts/php 中转）：拉到的就是真实画面数据，直接算码率
    const kbps = first.bytes >= 65536 ? Math.round((first.bytes * 8) / Math.max(first.ms, 1)) : null;
    return {
      ok: true,
      status: first.status,
      ttfb: first.ttfb,
      kbps,
      ms: first.ms,
      bytes: first.bytes,
      kind: 'media',
      contentType: first.contentType
    };
  }

  // HLS：播放列表本身很小，单独算不出码率，要再取一个分片
  const seg = firstSegment(first.text, url);
  if (!seg) {
    return {
      ok: true,
      status: first.status,
      ttfb: first.ttfb,
      kbps: null,
      ms: first.ms,
      bytes: first.bytes,
      kind: 'hls',
      segment: '',
      note: '列表里没有分片'
    };
  }

  const part = await pull(seg, cfg);
  if (!part.ok) {
    // 列表能拉、分片 404/超时 = 点了必黑屏，不能算「可用」，否则脏源会靠 TTFB 排到前面
    return {
      ok: false,
      status: first.status,
      ttfb: first.ttfb,
      kbps: null,
      ms: first.ms,
      bytes: first.bytes,
      kind: 'hls',
      segment: seg,
      error: `分片不通：${part.error}`,
      note: `分片失败：${part.error}`
    };
  }

  const kbps = part.bytes >= 65536 ? Math.round((part.bytes * 8) / Math.max(part.ms, 1)) : null;
  return {
    ok: true,
    status: first.status,
    // 出画面要等「列表 + 首个分片」，两个 TTFB 相加才是用户真实等待
    ttfb: (first.ttfb || 0) + (part.ttfb || 0),
    kbps,
    ms: part.ms,
    bytes: part.bytes,
    kind: 'hls',
    segment: seg,
    contentType: part.contentType
  };
}

/**
 * 排序：已测通的在前（按码率降序，没码率的按 TTFB 升序）→ 没测过的居中（保持原序）
 * → 测过但不通的沉底。
 *
 * 「没测过」必须单独一档：把它和有结果的失败混在一起，等于没测就判了死刑，
 * 用户会以为一大片源都挂了。
 */
export function compareProbe(a, b) {
  const pa = a?.probe || null;
  const pb = b?.probe || null;
  // 三档：测通 > 没测（含 ffmpeg 协议这种测不了的）> 测不通
  const rank = (p) => (!p ? 2 : p.ok === true ? 3 : p.ok === false ? 1 : 2);
  const ra = rank(pa);
  const rb = rank(pb);
  if (ra !== rb) return rb - ra;
  if (ra === 2) return 0; // 都没测：保持源里的原始台序
  const ka = Number.isFinite(pa?.kbps) ? pa.kbps : -1;
  const kb = Number.isFinite(pb?.kbps) ? pb.kbps : -1;
  if (ka !== kb) return kb - ka;
  const ta = Number.isFinite(pa?.ttfb) ? pa.ttfb : 1e9;
  const tb = Number.isFinite(pb?.ttfb) ? pb.ttfb : 1e9;
  return ta - tb;
}
