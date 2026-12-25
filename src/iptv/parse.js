/**
 * IPTV 播放列表解析：m3u/m3u8 与 DIYP txt 两种格式。
 *
 * txt（TVBox/DIYP 口径）：
 *   央视频道,#genre#
 *   CCTV-1 综合,http://a/b.m3u8
 * m3u：
 *   #EXTM3U
 *   #EXTINF:-1 group-title="央视频道" tvg-logo="…",CCTV-1 综合
 *   http://a/b.m3u8
 *
 * 输出统一成 {group, name, url, logo} 的扁平条目；分组顺序按首次出现保留，
 * 因为输出时还要按分组组织，乱序会让人找不到台。
 */

const URL_RE = /^https?:\/\//i;

/** 是否是播放列表里的一条「地址行」（而非分组头/注释/元信息） */
export function isStreamUrl(line) {
  return URL_RE.test(String(line || '').trim());
}

/** 分组头：`央视频道,#genre#` 或 `#EXTGRP:央视频道` */
export function isGenreLine(line) {
  const s = String(line || '').trim();
  return /,#genre#\s*$/i.test(s) || /^#EXTGRP:/i.test(s);
}

export function genreName(line) {
  const s = String(line || '').trim();
  const ext = /^#EXTGRP:(.*)$/i.exec(s);
  if (ext) return ext[1].trim();
  return s.replace(/,#genre#\s*$/i, '').trim();
}

/** 解析一个 ipv4/ipv6/域名 + 端口形态的直播地址是否可用（只做语法层，不探活） */
export function normalizeStreamUrl(raw) {
  const s = String(raw || '')
    .trim()
    .replace(/^["'<]|["'>]$/g, '')
    // 源里常见 "xxx.m3u8?" 这种没参数的裸问号，不剪掉会被当成两条不同线路
    .replace(/[?&]+$/, '')
    .replace(/^\/+/, (m) => m); // 保留协议相对路径原样，交给上层拼 base
  return URL_RE.test(s) ? s : '';
}

/** 频道名清洗：去掉 m3u 里常见的匹配后缀，避免同名台被拆成两条 */
export function cleanName(raw) {
  return String(raw || '')
    .replace(/\s*\[匹配[:：][^\]]*\]/g, '')
    .replace(/[\u00A0\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 读一个属性，兼容双引号与单引号；`#EXTM3U` 头与 `#EXTINF` 行共用 */
function attrOf(line, key) {
  const m = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(line);
  return m ? String(m[1] ?? m[2] ?? '').trim() : '';
}

/** 数字属性：空值/非法值一律当 0，避免 "abc" 天写进缓存 */
function intAttr(line, key) {
  const n = Number(attrOf(line, key));
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * 回看元数据：M3U 的 catchup / catchup-source / catchup-days / timeshift。
 * 允许写在 `#EXTM3U` 头当全局默认（真实源常见），也允许单条覆盖。
 * 返回 null 表示这一行/这个头没有声明回看，不要无中生有。
 */
export function catchupOf(line) {
  const type = attrOf(line, 'catchup').toLowerCase();
  const source = attrOf(line, 'catchup-source');
  const days = intAttr(line, 'catchup-days');
  const back = intAttr(line, 'catchup-back');
  const timeshift = intAttr(line, 'timeshift');
  if (!type && !source && !days && !back && !timeshift) return null;
  return {
    type: type || (source ? 'default' : ''),
    source,
    days: days || (back ? Math.ceil(back / 24) : 0),
    back,
    timeshift
  };
}

/** 逐字段覆盖：单条只写 catchup-days 时，类型和模板仍继承头部 */
function mergeCatchup(base, own) {
  if (!base) return own;
  if (!own) return base;
  return {
    type: own.type || base.type,
    source: own.source || base.source,
    days: own.days || base.days,
    back: own.back || base.back,
    timeshift: own.timeshift || base.timeshift
  };
}

/** 解析 m3u / m3u8 文本 */
export function parseM3u(text, { baseUrl = '' } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  let pending = null;
  let group = '';
  let defaults = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (/^#EXTM3U/i.test(line)) {
      // 头部可以带全局 catchup 默认；没有就保持 null，别给所有台加空壳
      defaults = catchupOf(line);
      continue;
    }

    if (/^#EXTINF:/i.test(line)) {
      const attr = (key) => attrOf(line, key);
      const commaIdx = line.lastIndexOf(',');
      const title = commaIdx >= 0 ? line.slice(commaIdx + 1) : '';
      const tvgName = attr('tvg-name');
      pending = {
        name: cleanName(title || tvgName),
        group: attr('group-title'),
        logo: attr('tvg-logo'),
        tvgId: attr('tvg-id'),
        catchup: mergeCatchup(defaults, catchupOf(line))
      };
      continue;
    }

    if (/^#EXTGRP:/i.test(line)) {
      group = genreName(line);
      if (pending && !pending.group) pending.group = group;
      continue;
    }

    if (line.startsWith('#')) continue;

    if (isStreamUrl(line) || (pending && !line.startsWith('#'))) {
      const url = normalizeStreamUrl(line) || absoluteUrl(line, baseUrl);
      if (pending && url) {
        items.push({
          name: pending.name || '未命名',
          group: cleanName(pending.group || group || '未分组'),
          url,
          logo: pending.logo || '',
          tvgId: pending.tvgId || '',
          catchup: pending.catchup || null
        });
      }
      pending = null;
      continue;
    }
  }

  return items;
}

/** 解析 DIYP / TVBox txt 文本 */
export function parseTxt(text, { baseUrl = '' } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const items = [];
  let group = '未分组';

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (isGenreLine(line)) {
      group = cleanName(genreName(line)) || '未分组';
      continue;
    }
    if (line.startsWith('#')) continue;

    // 名称里可能带逗号，地址从最后一个 ",http" 处切开最稳
    const m = /^(.*?),(https?:\/\/.+)$/i.exec(line);
    if (!m) continue;
    const name = cleanName(m[1]);
    const url = normalizeStreamUrl(m[2]);
    if (!name || !url) continue;
    items.push({ name, group, url, logo: '' });
  }

  return items;
}

function absoluteUrl(u, baseUrl) {
  const s = String(u || '').trim();
  if (!baseUrl) return URL_RE.test(s) ? s : '';
  try {
    return new URL(s, baseUrl).toString();
  } catch {
    return '';
  }
}

/**
 * 自动判格式并解析。以 #EXTM3U/#EXTINF 开头当 m3u，其余当 txt；
 * 解析不出来再换另一种试一次（有些站把 m3u 存成 .txt）。
 */
export function parsePlaylist(text, { baseUrl = '' } = {}) {
  const s = String(text || '');
  if (!s.trim()) return { kind: 'empty', items: [] };
  const looksM3u = /^\s*#EXTM3U/i.test(s) || /^\s*#EXTINF:/im.test(s);
  const first = looksM3u ? parseM3u(s, { baseUrl }) : parseTxt(s, { baseUrl });
  if (first.length) return { kind: looksM3u ? 'm3u' : 'txt', items: first };
  const second = looksM3u ? parseTxt(s, { baseUrl }) : parseM3u(s, { baseUrl });
  return { kind: second.length ? (looksM3u ? 'txt' : 'm3u') : 'unknown', items: second };
}

/** 按分组归拢，保持出现顺序 */
export function groupItems(items) {
  const order = [];
  const map = new Map();
  for (const it of items) {
    const g = it.group || '未分组';
    if (!map.has(g)) {
      map.set(g, []);
      order.push(g);
    }
    map.get(g).push(it);
  }
  return order.map((g) => ({ group: g, items: map.get(g) }));
}
