/**
 * 源管理 · 双出口（系统模块）。
 *
 * 它自己不做读写，读写都在 registry / gateway；这里只负责把「两个出口」讲清楚：
 * 地址是什么、开没开、各有多少源。管理台和壳子配置页都读这一份，避免文档和实现对不上。
 */
function baseUrl(ctx) {
  const cfg = ctx?.config || {};
  const base = String(cfg.publicBase || '').replace(/\/+$/, '');
  if (base) return base;
  const host = cfg.host && cfg.host !== '0.0.0.0' ? cfg.host : '127.0.0.1';
  return `http://${host}:${cfg.port || 7788}`;
}

function withToken(url, ctx) {
  const token = String(ctx?.config?.token || '').trim();
  return token ? `${url}${url.includes('?') ? '&' : '?'}pwd=${encodeURIComponent(token)}` : url;
}

export default {
  async activate(mod) {
    const rows = mod.registry.list();
    const stat = mod.channels.stats(rows);
    mod.logger?.info('源管理就绪', { pure: stat.pure, adult: stat.adult, adultOpen: mod.channels.isOpen('adult') });
  },

  async deactivate(mod) {
    mod.logger?.info('源管理模块停用（注册表仍在内存，出口由频道开关控制）');
  },

  actions: {
    /** 两个出口的完整说明书。grep 这个接口就能知道该往壳子里填什么。 */
    async outlets(mod) {
      const ctx = mod.ctx;
      const base = baseUrl(ctx);
      const rows = mod.registry.list({ enabled: true });
      const stat = mod.channels.stats(rows);
      const token = String(ctx?.config?.token || '');
      return {
        base,
        pure: {
          channel: 'pure',
          enabled: true,
          sources: stat.pure,
          // 壳子侧：T4 配置 / TVBox JSON / 单源聚合搜索
          t4: withToken(`${base}/t4.json`, ctx),
          json: withToken(`${base}/json/all.json`, ctx),
          search: withToken(`${base}/api/v1/search?wd=关键词`, ctx),
          note: '纯净出口永远不含圣人源，即使圣人模块已启用'
        },
        adult: {
          channel: 'adult',
          enabled: mod.channels.isOpen('adult'),
          sources: stat.adult,
          t4: withToken(`${base}/t4-adult.json`, ctx),
          json: withToken(`${base}/json/adult.json`, ctx),
          reason: mod.channels.state.adult.reason,
          note: '未启用圣人模块时，这个出口一律 403（不是空列表）'
        },
        tokenProtected: Boolean(token)
      };
    },

    async channels(mod) {
      const rows = mod.registry.list();
      return {
        ...mod.channels.snapshot(),
        stats: mod.channels.stats(rows),
        byModule: rows.reduce((acc, e) => {
          const key = e.module || 'manually-imported';
          acc[key] = (acc[key] || 0) + 1;
          return acc;
        }, {})
      };
    },

    /** 人工改判频道：关键词猜错的兜底。改完立即对出口生效。 */
    async classify(mod, params = {}) {
      const id = params.id || params.source;
      if (!id) throw new Error('用法：{ id, channel: "pure" | "adult" }');
      const entry = mod.registry.get(id);
      if (!entry) throw new Error(`源不存在：${id}`);
      if (params.channel) {
        await mod.channels.override(id, params.channel);
        mod.registry.patch(id, { channel: String(params.channel).toLowerCase() });
        mod.gateway.invalidate(id);
      }
      const now = mod.registry.get(id);
      return { id, name: now.name, channel: now.channel };
    }
  }
};
