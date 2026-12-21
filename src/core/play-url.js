/**
 * 播放地址协议判定。
 *
 * 影视源里除了 http(s) 直链，还会出现 magnet / ed2k / thunder。
 * 这些不是 HTTP 请求，不能丢给 fetchPrefix 探活，也不能拼到站点根路径上；
 * 它们需要支持对应协议的客户端，服务端只负责原样透传给壳子。
 */
export function playScheme(url = '') {
  const s = String(url || '').trim();
  if (/^magnet:\?/i.test(s)) return 'magnet';
  if (/^ed2k:\/\//i.test(s)) return 'ed2k';
  if (/^thunder:\/\//i.test(s)) return 'thunder';
  return 'http';
}

export function isHttpPlayUrl(url = '') {
  return playScheme(url) === 'http';
}
