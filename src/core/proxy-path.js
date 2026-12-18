/**
 * 代理端点的路径式鉴权。
 *
 * 壳子（DSPlayer）会把代理地址交给播放器，播放器拼相对分片时会丢掉 query，
 * 只剩 `/proxy/x.m3u8`。把 token 放进路径段后，分片、密钥、子播放列表都
 * 能带着它回来；`/proxy?url=...&token=...` 的旧形态继续可用。
 */

/** 取 `/proxy/<token>/...` 里的 token；不是这种形态返回空。 */
export function proxyTokenOf(pathname) {
  const m = /^\/proxy\/([^/]+)(?:\/|$)/.exec(String(pathname || ''));
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return '';
  }
}

/** 去掉 `/proxy` 与可选 token 段，返回真正的尾巴。 */
export function proxyTailOf(pathname, token = '') {
  let rest = String(pathname || '').replace(/^\/proxy\/?/, '');
  if (!token) return rest;
  const encoded = encodeURIComponent(String(token));
  if (rest === encoded) return '';
  if (rest.startsWith(`${encoded}/`)) return rest.slice(encoded.length + 1);
  return rest;
}

/** `/proxy` 或 `/proxy/<token>`，给 HLS 相对地址做前缀。 */
export function proxyPathPrefix(prefix, token = '') {
  const base = String(prefix || '/proxy').replace(/\/+$/, '');
  return token ? `${base}/${encodeURIComponent(String(token))}` : base;
}
