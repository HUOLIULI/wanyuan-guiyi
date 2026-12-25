/**
 * 广播电台播放列表解析：m3u/m3u8 与 TXT（名称,地址）两种常见形态。
 *
 * 与 src/iptv/parse.js 的区别：
 *   - 只保留电台需要的字段（分组、台标），不解析回看/catchup 等视频语义；
 *   - TXT 同时兼容「分组,#genre#」与普通「名称,地址」；
 *   - 解析失败的行不静默吞掉，收集到 errors 里给管理台展示「失败原因」。
 *
 * 输出统一为：
 *   { name, group, logo, url, raw }
 * 协议（http/https/hls/rtmp…）由 store 层结合探测结果二次判定，这里只做地址归一。
 */
import crypto from 'node:crypto';

/** 允许的流协议：HTTP(S) 直连、HLS（m3u8 仍是 http(s)）以及播放器内核支持的 ffmpeg 协议。 */
const FFMPEG_SCHEMES = new Set(['rtmp', 'rtsp', 'rtp', 'udp', 'srt', 'mms']);
const URL_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const HTTP_RE = /^https?:\/\//i;

export function isStreamUrl(line) {
  return URL_RE.test(String(line || '').trim());
}

export function isHttpUrl(url) {
  return HTTP_RE.test(String(url || '').trim());
}

/** 播放器内核才能播的协议（探测层无法用 HTTP 验证，不能记成死链）。 */
export function isFfmpegScheme(url) {
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(String(url || '').trim());
  return !!m && FFMPEG_SCHEMES.has(m[1].toLowerCase());
}

/** 地址归一：去引号/空白、剥掉没有值的裸问号与 &；相对地址按 baseUrl 补全。 */
export function normalizeUrl(raw, baseUrl = '') {
  let s = String(raw || '')
    .trim()
    .replace(/^["'<]+|["'>]+$/g, '')
    .replace(/[?&]+$/, '');
  if (!s) return '';
  if (baseUrl && !URL_RE.test(s)) {
    try {
      s = new URL(s, baseUrl).toString();
    } catch {
      return '';
    }
  }
  return URL_RE.test(s) ? s : '';
}

/** 台标归一：相对路径按列表地址补全；只接受 http(s)，其余丢弃（不把 javascript: 之类当图片）。 */
export function normalizeLogo(raw, baseUrl = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u = s;
  if (baseUrl && !HTTP_RE.test(u)) {
    try {
      u = new URL(u, baseUrl).toString();
    } catch {
      return '';
    }
  }
  return HTTP_RE.test(u) && u.length <= 500 ? u : '';
}

/** 名称清洗：去常见匹配后缀、连续空白与 NBSP。 */
export function cleanName(raw) {
  return String(raw || '')
    .replace(/\s*\[匹配[:：][^\]]*\]/g, '')
    .replace(/[\u00A0\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 分组名归一：占位值统一落到「未分组」。 */
export function normalizeGroup(raw) {
  const g = cleanName(raw);
  if (!g || /^(undefined|null|n\/?a|none|unknown|other)$/i.test(g)) return '未分组';
  return g.slice(0, 40);
}

/** 名称归一用于跨源去重/合并：去空白与括号备注、转小写。 */
export function normName(name) {
  return String(name || '')
    .replace(/\s+/g, '')
    .replace(/[（(\[【].*?[）)\]】]/g, '')
    .toLowerCase();
}

/** 电台稳定 id：只由归一后的名称决定，重拉列表/改展示名都不漂移。 */
export function channelIdOf(name) {
  return `rdo-${crypto.createHash('sha256').update(normName(name)).digest('hex').slice(0, 12)}`;
}

/** 取 m3u 行内属性，兼容单/双引号。 */
function attrOf(line, key) {
  const m = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(line);
  return m ? String(m[1] ?? m[2] ?? '').trim() : '';
}

/** 分组头：`组名,#genre#` 或 `#EXTGRP:组名`。 */
function isGenreLine(line) {
  return /,#genre#\s*$/i.test(line) || /^#EXTGRP:/i.test(line);
}

function genreOf(line) {
  const s = String(line || '').trim();
  const ext = /^#EXTGRP:(.*)$/i.exec(s);
  if (ext) return cleanName(ext[1]);
  return cleanName(s.replace(/,#genre#\s*$/i, ''));
}

/**
 * 解析 m3u/m3u8。
 * @returns {{items: Array, errors: Array<{line:number,raw:string,reason:string}>}}
 */
export function parseM3u(text, { baseUrl = '' } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  const errors = [];
  let pending = null;
  let group = '';

  const failPending = (lineNo, raw, reason) => {
    if (pending) errors.push({ line: lineNo, raw: String(raw || '').slice(0, 200), reason });
    pending = null;
  };

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    const lineNo = idx + 1;
    if (!line) return;

    if (/^#EXTM3U/i.test(line)) {
      return;
    }

    if (/^#EXTINF:/i.test(line)) {
      // 上一条 EXTINF 没跟地址：记一条失败，避免它被静默吞掉后用户以为解析成功。
      failPending(lineNo, rawLine, '上一条电台缺少流地址');
      const commaIdx = line.lastIndexOf(',');
      const title = commaIdx >= 0 ? line.slice(commaIdx + 1) : '';
      pending = {
        name: cleanName(title || attrOf(line, 'tvg-name')),
        group: normalizeGroup(attrOf(line, 'group-title')),
        logo: normalizeLogo(attrOf(line, 'tvg-logo'), baseUrl),
        raw: line.slice(0, 200)
      };
      return;
    }

    if (/^#EXTGRP:/i.test(line)) {
      group = normalizeGroup(genreOf(line));
      if (pending && pending.group === '未分组') pending.group = group;
      return;
    }

    if (line.startsWith('#')) return; // 其余 EXT-X-* 指令与注释不参与失败统计

    const url = normalizeUrl(line, baseUrl);
    if (!url) {
      failPending(lineNo, rawLine, '流地址无法识别');
      return;
    }
    if (pending) {
      items.push({
        name: pending.name || '未命名电台',
        group: pending.group || group || '未分组',
        logo: pending.logo || '',
        url,
        raw: pending.raw
      });
    } else {
      // 没有 EXTINF 头的裸地址：用域名/路径末段当名字，仍可导入。
      items.push({ name: guessName(url), group: group || '未分组', logo: '', url, raw: line.slice(0, 200) });
    }
    pending = null;
  });

  // 文件结束仍没等到地址的 EXTINF
  if (pending) errors.push({ line: lines.length, raw: pending.raw, reason: '电台缺少流地址' });
  return { items, errors };
}

/** 从 URL 猜一个兜底台名。 */
function guessName(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(base).replace(/\.(m3u8?|aac|mp3|ogg|flac|ts|php)$/i, '') || u.hostname;
  } catch {
    return '未命名电台';
  }
}

/**
 * 解析 TXT 电台表（DIYP/常见 `名称,地址`）。
 * 兼容 `分组,#genre#` 分段；名称里允许出现逗号（地址从最后一个逗号切开）。
 */
export function parseTxt(text, { baseUrl = '' } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  const errors = [];
  let group = '未分组';

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trim();
    const lineNo = idx + 1;
    if (!line || line.startsWith('#')) {
      if (isGenreLine(line)) group = normalizeGroup(genreOf(line));
      return;
    }
    if (isGenreLine(line)) {
      group = normalizeGroup(genreOf(line));
      return;
    }

    const comma = line.lastIndexOf(',');
    if (comma <= 0) {
      errors.push({ line: lineNo, raw: line.slice(0, 200), reason: '不是「名称,地址」格式' });
      return;
    }
    const name = cleanName(line.slice(0, comma));
    const url = normalizeUrl(line.slice(comma + 1), baseUrl);
    if (!name) {
      errors.push({ line: lineNo, raw: line.slice(0, 200), reason: '电台名称为空' });
      return;
    }
    if (!url) {
      errors.push({ line: lineNo, raw: line.slice(0, 200), reason: '流地址无法识别' });
      return;
    }
    items.push({ name, group, logo: '', url, raw: line.slice(0, 200) });
  });

  return { items, errors };
}

/**
 * 自动判格式：m3u 以 #EXTM3U/#EXTINF 识别，否则按 txt；
 * 一种解析为空时换另一种兜底（有些站把 m3u 存成 .txt）。
 */
export function parsePlaylist(text, { baseUrl = '' } = {}) {
  const s = String(text || '');
  if (!s.trim()) return { kind: 'empty', items: [], errors: [{ line: 0, raw: '', reason: '内容为空' }] };

  const looksM3u = /^\s*#EXTM3U/i.test(s) || /^\s*#EXTINF:/im.test(s);
  const first = looksM3u ? parseM3u(s, { baseUrl }) : parseTxt(s, { baseUrl });
  if (first.items.length) {
    return { kind: looksM3u ? 'm3u' : 'txt', items: first.items, errors: first.errors };
  }
  const second = looksM3u ? parseTxt(s, { baseUrl }) : parseM3u(s, { baseUrl });
  if (second.items.length) {
    return { kind: looksM3u ? 'txt' : 'm3u', items: second.items, errors: second.errors };
  }
  return {
    kind: 'unknown',
    items: [],
    errors: first.errors.length ? first.errors : [{ line: 0, raw: '', reason: '没解析出有效电台（不是 m3u 或名称,地址 文本）' }]
  };
}

/** 按分组归拢并保持首次出现顺序。 */
export function groupItems(items) {
  const order = [];
  const map = new Map();
  for (const it of items) {
    const g = normalizeGroup(it.group);
    if (!map.has(g)) {
      map.set(g, []);
      order.push(g);
    }
    map.get(g).push(it);
  }
  return order.map((g) => ({ group: g, items: map.get(g) }));
}
