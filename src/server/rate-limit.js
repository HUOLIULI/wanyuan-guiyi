/**
 * 出口限流：按「来源 + 出口」固定窗口计数。
 *
 * 只给壳子高频轮询的配置/单源出口用，不挡管理 API。默认额度很宽（600/分钟），
 * 目的是拦住脚本把 305 个源逐条刷爆，而不是限制正常播放器。
 */
export class RateLimiter {
  constructor({ limit = 600, windowMs = 60_000, maxKeys = 5000 } = {}) {
    this.limit = Math.max(1, Number(limit) || 600);
    this.windowMs = Math.max(1000, Number(windowMs) || 60_000);
    this.maxKeys = Math.max(100, Number(maxKeys) || 5000);
    this.buckets = new Map();
    this.hits = 0;
  }

  hit(key, now = Date.now()) {
    const k = String(key || 'anonymous').slice(0, 200);
    let b = this.buckets.get(k);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(k, b);
    }
    b.count += 1;
    // 周期清理，避免大量随机 IP/代理 token 把 Map 撑爆。
    if (++this.hits % 512 === 0 || this.buckets.size > this.maxKeys) this.#prune(now);
    const ok = b.count <= this.limit;
    return {
      ok,
      limit: this.limit,
      remaining: Math.max(0, this.limit - b.count),
      resetAt: b.resetAt,
      retryAfter: ok ? 0 : Math.max(1, Math.ceil((b.resetAt - now) / 1000))
    };
  }

  #prune(now) {
    for (const [k, b] of this.buckets) {
      if (now >= b.resetAt) this.buckets.delete(k);
    }
    // 仍超上限：按最早 reset 的丢，宁可放行新来源也不让内存无限涨。
    if (this.buckets.size > this.maxKeys) {
      const sorted = [...this.buckets.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
      for (const [k] of sorted.slice(0, this.buckets.size - this.maxKeys)) this.buckets.delete(k);
    }
  }
}

/** 出口路径判定：和访问日志/鉴权保持同一组前缀，管理 API 不在其中。 */
export function isOutboundPath(pathname = '') {
  const p = String(pathname || '');
  if (p === '/t4.json' || p === '/t4-adult.json' || p === '/t4/pure.json'
    || p === '/t4/adult.json' || p === '/t4/all.json' || p === '/api/v1/t4.json') return true;
  if (/^\/t4\/[^/]+/.test(p)) return true;
  if (/^\/api\.php\/provide\/vod/.test(p)) return true;
  if (/^\/api\/(?!v1(?:[./]|$))/.test(p)) return true;
  if (/^\/json\/[^/]+/.test(p)) return true;
  if (/^\/novel\/[^/]+/.test(p)) return true;
  if (/^\/tv\//.test(p)) return true;
  return false;
}
