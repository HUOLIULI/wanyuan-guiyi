/**
 * 代理地址与请求头策略。
 *
 * 单独成文件的原因：这部分只回答两个问题——「这个目标能不能带源站凭证」和
 * 「给壳子的代理地址长什么样」。它不依赖 Gateway 的运行时、缓存或适配器，
 * 放在 gateway.js 里会让 900 行的文件继续承担第三个变化轴。
 */

export function hostOfUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try {
    const u = new URL(value.trim());
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

function hostOfDeclared(value) {
  const fromUrl = hostOfUrl(value);
  if (fromUrl) return fromUrl;
  const text = String(value || '').trim().replace(/^\/\//, '');
  if (!text) return '';
  const host = text.split('/')[0].split(':')[0].toLowerCase();
  return /^[a-z0-9.-]+$/.test(host) ? host : '';
}

function stringsOf(value) {
  if (Array.isArray(value)) return value.flatMap((v) => stringsOf(v));
  return typeof value === 'string' && value.trim() ? [value.trim()] : [];
}

/** 源自身声明的站点域名；跨域媒体需要在 mediaHosts/credentialHosts 里显式加成。 */
export function credentialHostsFor(entry = {}) {
  const raw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
  const roots = [
    entry.url,
    entry.origin,
    raw.bookSourceUrl,
    raw.api,
    raw.site,
    raw.host,
    raw.homeUrl,
    raw.searchUrl,
    entry.mediaHosts,
    entry.credentialHosts,
    raw.mediaHosts,
    raw.credentialHosts
  ];
  const out = new Set();
  for (const value of roots.flatMap((x) => stringsOf(x))) {
    const host = hostOfDeclared(value);
    if (host) out.add(host);
  }
  return [...out];
}

/**
 * 代理请求头的最后一道边界：只有目标域名属于源站点（或其子域/父域/显式媒体域名）
 * 才携带 Cookie/Authorization；否则只保留 UA、Accept、Referer 这类非凭证头。
 */
export function sanitizeProxyHeaders(headers = {}, target = '', entry = {}) {
  const targetHost = hostOfUrl(target);
  if (!targetHost) return {};
  const allowed = credentialHostsFor(entry).some(
    (host) => targetHost === host || targetHost.endsWith(`.${host}`) || host.endsWith(`.${targetHost}`)
  );
  if (allowed) return { ...headers };

  // 跨域只允许无凭证的展示头；自定义 X-Token 等也一并丢掉，需要时在源里声明 mediaHosts。
  const safe = new Set(['user-agent', 'accept', 'accept-language', 'referer']);
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    if (safe.has(String(key).toLowerCase())) out[key] = value;
  }
  return out;
}

/** 生成壳子使用的代理地址；已代理的地址不重复套层，缺口令时补上。 */
export function proxyUrl(prefix, sourceId, url, token = '') {
  if (!url) return '';
  // 幂等：已经是本网关的代理地址就不再套层（历史 bug 会套出三四层，壳子必然裂图）。
  // 但旧缓存里可能存着「没有口令」的代理地址，配了 token 的实例取图仍会 401——
  // 这种情况补上口令，而不是原样返回。
  if (/^(?:https?:\/\/[^/]+)?\/proxy\?source=/.test(String(url))) {
    const same = String(url);
    if (token && !/[?&]token=/.test(same)) {
      return `${same}${same.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
    }
    return same;
  }
  const auth = token ? `&token=${encodeURIComponent(token)}` : '';
  return `${prefix}/proxy?source=${encodeURIComponent(sourceId)}&url=${encodeURIComponent(url)}${auth}`;
}
