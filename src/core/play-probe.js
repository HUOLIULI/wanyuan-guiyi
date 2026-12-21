/**
 * 播放级探活：不只看「详情里有没有 url」，而是真的去拿播放清单和第一段字节。
 *
 * 这一步故意只做只读探测，不改源、不改 T4 出口。结果写回 health 行，
 * 让 qualityOf 能把「有播放地址」和「地址真能出流」分开。
 */
import { fetchPrefix } from './safe-fetch.js';
import { playScheme } from './play-url.js';

const HLS_TYPE = /application\/(vnd\.apple\.mpegurl|x-mpegurl)|audio\/mpegurl/i;
const MEDIA_TYPE = /^(video|audio)\/|application\/octet-stream|binary\/octet-stream/i;
const HTML_TYPE = /text\/html|application\/xhtml\+xml/i;
const DASH_TYPE = /application\/dash\+xml/i;

function absUrl(line, base) {
  try {
    return new URL(String(line || '').trim(), base).href;
  } catch {
    return '';
  }
}

/** 解析 m3u8：master 返回 variant，media 返回 segment；都是绝对地址。 */
export function parseHlsPlaylist(text, baseUrl = '') {
  const lines = String(text || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.some((x) => /^#EXTM3U/i.test(x))) return null;
  const variants = [];
  const segments = [];
  let wantVariant = false;
  for (const line of lines) {
    if (/^#EXT-X-STREAM-INF/i.test(line)) {
      wantVariant = true;
      continue;
    }
    if (line.startsWith('#')) continue;
    const url = absUrl(line, baseUrl);
    if (!url) continue;
    if (wantVariant) {
      variants.push(url);
      wantVariant = false;
    } else {
      segments.push(url);
    }
  }
  return { kind: variants.length ? 'master' : 'media', variants, segments };
}

export function playHost(url) {
  try {
    return new URL(String(url)).host;
  } catch {
    return '';
  }
}

/**
 * @param {{type?:string,url?:string,headers?:object}} content gateway.content 的产物
 * @param {object} opts
 * @param {Function} [opts.fetch] 注入测试
 * @returns {Promise<{ok:boolean,status:string,kind:string,ms:number,bytes:number,host:string,error:string}>}
 */
export async function probePlayback(content, {
  fetch = fetchPrefix,
  headers = {},
  timeout = 8000,
  maxBytes = 16 * 1024,
  trustedPrivate = false
} = {}) {
  const started = Date.now();
  const url = String(content?.url || '').trim();
  const kind = String(content?.type || '').toLowerCase() === 'audio' ? 'audio' : 'video';
  const fail = (status, error, kindOverride = '') => ({ ok: false, status, kind: kindOverride || kind, ms: Date.now() - started, bytes: 0, host: playHost(url), error: String(error || '') });

  const scheme = playScheme(url);
  if (scheme === 'magnet') return fail('needs-client', '磁力链接需要支持 BT 的播放器/下载器', 'magnet');
  if (scheme !== 'http') return fail('needs-client', `${scheme} 链接需要对应的客户端`, scheme);
  if (!/^https?:\/\//i.test(url)) return fail('unsupported', '没有 http(s) 播放地址');
  const h = { ...(headers || {}), ...(content?.headers || {}) };
  const rangeHeaders = { ...h, Range: `bytes=0-${Math.max(1023, maxBytes - 1)}` };

  const readHls = async (playlistUrl) => {
    const r = await fetch(playlistUrl, { headers: h, timeout, maxBytes: 256 * 1024, trustedPrivate });
    const parsed = parseHlsPlaylist(r.text, r.url);
    if (!parsed) return { ok: false, status: 'not-playlist', error: '播放地址不是 m3u8 清单', bytes: r.bytes };
    let target = parsed.segments[0] || '';
    if (!target && parsed.variants[0]) {
      const v = await fetch(parsed.variants[0], { headers: h, timeout, maxBytes: 256 * 1024, trustedPrivate });
      const sub = parseHlsPlaylist(v.text, v.url);
      target = sub?.segments?.[0] || '';
    }
    if (!target) return { ok: false, status: 'empty-playlist', error: 'm3u8 里没有可探测的片段', bytes: r.bytes };
    const seg = await fetch(target, { headers: rangeHeaders, timeout, maxBytes, trustedPrivate });
    if (!seg.bytes) return { ok: false, status: 'empty-segment', error: 'm3u8 片段没有返回字节', bytes: 0 };
    return { ok: true, status: 'playable', error: '', bytes: seg.bytes };
  };

  try {
    const looksHls = /\.m3u8(\?|$)/i.test(url);
    if (looksHls) {
      const r = await readHls(url);
      return { ...r, kind: 'hls', ms: Date.now() - started, host: playHost(url) };
    }

    const r = await fetch(url, { headers: rangeHeaders, timeout, maxBytes, trustedPrivate });
    if (!r.bytes) return fail('empty', '播放地址没有返回字节');
    if (HLS_TYPE.test(r.contentType) || /^\s*#EXTM3U/i.test(r.text)) {
      const hls = await readHls(r.url || url);
      return { ...hls, kind: 'hls', ms: Date.now() - started, host: playHost(url) };
    }
    if (HTML_TYPE.test(r.contentType)) return fail('needs-parse', '拿到的是 HTML 播放页，需要壳子/JX 解析');
    // DASH 清单本身是有效视频描述，但不是所有电视壳子都认；归到需要解析，不判源坏。
    if (DASH_TYPE.test(r.contentType)) return fail('needs-parse', '拿到的是 DASH 清单，需要壳子支持 DASH');
    if (r.contentType && !MEDIA_TYPE.test(r.contentType) && !/\.(mp4|m4v|flv|mkv|ts|mp3|m4a|aac|flac|ogg|wav)(\?|$)/i.test(url)) {
      return fail('unknown-type', `不认识的播放类型：${r.contentType}`);
    }
    return { ok: true, status: 'playable', kind, ms: Date.now() - started, bytes: r.bytes, host: playHost(url), error: '' };
  } catch (err) {
    return fail('error', err?.message || String(err));
  }
}
