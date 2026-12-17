/**
 * 进程内 TTL + LRU 缓存。
 * 用于首页/详情/目录/正文与图片代理，避免重复打上游。
 */
export class TtlCache {
  constructor({ max = 500, ttl = 300_000, name = 'cache' } = {}) {
    this.max = max;
    this.ttl = ttl;
    this.name = name;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) {
      this.misses++;
      return undefined;
    }
    if (hit.expireAt <= Date.now()) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }
    // LRU：访问后移到队尾
    this.map.delete(key);
    this.map.set(key, hit);
    this.hits++;
    return hit.value;
  }

  set(key, value, ttl = this.ttl) {
    if (ttl <= 0) return value;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expireAt: Date.now() + ttl });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return value;
  }

  async wrap(key, producer, ttl = this.ttl) {
    const cached = this.get(key);
    if (cached !== undefined) return cached;
    const value = await producer();
    if (value !== undefined && value !== null) this.set(key, value, ttl);
    return value;
  }

  deletePrefix(prefix) {
    for (const key of this.map.keys()) {
      if (key.startsWith(prefix)) this.map.delete(key);
    }
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      name: this.name,
      size: this.map.size,
      max: this.max,
      hits: this.hits,
      misses: this.misses,
      hitRate: total ? Number((this.hits / total).toFixed(3)) : 0
    };
  }
}

/** 单飞：同一 key 的并发请求只打一次上游。 */
export class Inflight {
  constructor() {
    this.map = new Map();
  }

  run(key, fn) {
    if (this.map.has(key)) return this.map.get(key);
    const p = Promise.resolve()
      .then(fn)
      .finally(() => this.map.delete(key));
    this.map.set(key, p);
    return p;
  }
}
