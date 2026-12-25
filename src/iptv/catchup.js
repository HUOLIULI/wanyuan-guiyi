/**
 * 直播回看地址构造。
 *
 * M3U 的回看没有统一标准，只支持能确定语义的两种写法：
 *   - 完整模板：catchup-source="https://cdn/archive/ch1.m3u8?utc={utc}&utcend={utcend}"
 *   - 追加参数：catchup="append" catchup-source="&utc={utc}&utcend={utcend}"（拼在直播地址后）
 *
 * 占位符只认 epoch 秒，避免把「本地时间」猜错：
 *   {utc} / {utcstart} / {start} / ${timestamp}  → 节目开始
 *   {utcend} / {end} / ${utcend}                → 节目结束
 *   {lutc} / ${lutc}                            → 当前时间
 *
 * 模板里出现 ${offset}、{Y}-{m}-{d} 这类依赖播放器本地时区/私有约定的变量时，
 * 一律判为不可构造，不拼一个「看起来能播、实际错几个小时」的地址。
 */

const TOKEN_RE = /\{([a-z]+)\}|\$\{([a-z]+)\}/gi;

function epochSeconds(ms) {
  return Math.floor(Number(ms) / 1000);
}

function templateFrom(meta) {
  const source = String(meta?.source || '').trim().replace(/&amp;/gi, '&');
  if (!source) return '';
  return source;
}

function appendToLive(liveUrl, source) {
  const live = String(liveUrl || '').trim();
  if (!live) return '';
  let suffix = source;
  if (/^https?:\/\//i.test(suffix)) return suffix;
  if (!suffix.startsWith('?') && !suffix.startsWith('&')) {
    // 既不是完整地址，也不是查询串：可能是路径模板，交给 URL 拼接会猜错，直接拒绝
    return '';
  }
  if (suffix.startsWith('?')) {
    suffix = live.includes('?') ? '&' + suffix.slice(1) : suffix;
  }
  return live + suffix;
}

/**
 * 能不能为这个回看声明构造出地址。
 * 只做语法判断，不发请求；真正的可达性由播放器/代理决定。
 */
export function canBuildCatchup(meta, liveUrl = '') {
  if (!meta || !meta.source) return false;
  const raw = templateFrom(meta);
  if (!raw) return false;
  const absolute = /^https?:\/\//i.test(raw);
  if (!absolute) {
    if (String(meta.type || '').toLowerCase() !== 'append') return false;
    if (!liveUrl) return false;
    if (!/^https?:\/\//i.test(String(liveUrl))) return false;
    if (!raw.startsWith('?') && !raw.startsWith('&')) return false;
  }
  // 出现不认识的占位符就不构造；认识的在 build 里统一替换
  const tokens = [...raw.matchAll(TOKEN_RE)].map((m) => (m[1] || m[2] || '').toLowerCase());
  const known = new Set(['utc', 'utcstart', 'utcend', 'start', 'end', 'lutc', 'timestamp']);
  return tokens.every((t) => known.has(t));
}

/**
 * 构造回看地址；构造不出来返回空串，调用方据此隐藏按钮而不是给假链接。
 * @param {object} meta {type, source, days, back}
 * @param {{liveUrl?: string, start: number, end?: number, now?: number}} opts 时间均为毫秒
 */
export function buildCatchupUrl(meta, { liveUrl = '', start, end, now = Date.now() } = {}) {
  const startMs = Number(start);
  if (!Number.isFinite(startMs) || startMs <= 0) return '';
  if (!canBuildCatchup(meta, liveUrl)) return '';
  const endMs = Number.isFinite(Number(end)) && Number(end) > startMs ? Number(end) : startMs + 3600 * 1000;

  // 超出源声明的回看窗口就不给地址，避免点开必然 404
  const windowMs = (Number(meta.back) || 0) * 3600 * 1000 || (Number(meta.days) || 0) * 86400 * 1000;
  if (windowMs > 0 && startMs < now - windowMs) return '';

  let out = templateFrom(meta);
  if (!/^https?:\/\//i.test(out)) {
    out = appendToLive(liveUrl, out);
    if (!out) return '';
  }

  const startSec = String(epochSeconds(startMs));
  const endSec = String(epochSeconds(endMs));
  const nowSec = String(epochSeconds(now));
  out = out.replace(TOKEN_RE, (whole, a, b) => {
    const key = String(a || b || '').toLowerCase();
    if (key === 'utc' || key === 'utcstart' || key === 'start' || key === 'timestamp') return startSec;
    if (key === 'utcend' || key === 'end') return endSec;
    if (key === 'lutc') return nowSec;
    return whole;
  });
  // 替换后还有占位符，说明模板里有不认识的变量；不返回半成品
  if (/\{[a-z]+\}|\$\{[a-z]+\}/i.test(out)) return '';

  try {
    const u = new URL(out);
    if (!/^https?:$/.test(u.protocol)) return '';
    return u.toString();
  } catch {
    return '';
  }
}
