/**
 * 直播统计缓存。
 *
 * `ctx.iptv.stats()` 每次都会把 3700+ 条线路重新按频道聚合一遍（约 5~9ms）。
 * 它被 `/t4.json`、`/api/v1/shells`、`/api/v1/pool` 这类高频只读入口反复调用，
 * 但这些页面只关心「有没有频道 / 多少频道」，不需要精确到毫秒。
 *
 * 缓存 3 秒：测速任务/源启停最多晚 3 秒反映到数字上，换来的是出口配置
 * 不再因为一次直播统计而多花接近 10ms。手动改直播源后想立刻看到，
 * 调用 `invalidateLiveStats(ctx)` 即可。
 */
const CACHE = new WeakMap();
const TTL_MS = 3000;

export function liveStats(ctx) {
  const iptv = ctx?.iptv;
  if (!iptv) return null;
  const now = Date.now();
  const hit = CACHE.get(iptv);
  if (hit && now - hit.at < TTL_MS) return hit.data;
  let data = null;
  try {
    data = iptv.stats();
  } catch {
    data = null;
  }
  CACHE.set(iptv, { at: now, data });
  return data;
}

export function liveChannelCount(ctx) {
  return Number(liveStats(ctx)?.channels) || 0;
}

export function hasLiveChannels(ctx) {
  return liveChannelCount(ctx) > 0;
}

export function invalidateLiveStats(ctx) {
  if (ctx?.iptv) CACHE.delete(ctx.iptv);
}
