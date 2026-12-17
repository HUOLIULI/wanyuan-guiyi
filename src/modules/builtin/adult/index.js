/**
 * 圣人源模块的自定义动作。
 *
 * 它不是「又一个源引擎」：真正的抓取在托管的 hentai-node 子里，wanyuan 只把它的
 * CMS 接口登记成一个普通源，并给它盖 adult 频道章。这里只补一个「站点清单」，
 * 方便管理台看清这个模块到底带了多少站，而不是只有一句 running。
 */
export default {
  async activate(mod) {
    mod.logger?.info('圣人源模块启用', { channel: 'adult', autoEnable: false });
  },

  actions: {
    /** 直接读子服务的 TVBox 订阅文件（/sub），列出站点。 */
    async sites(mod) {
      const port = mod.supervisor?.port;
      if (!port) return { ok: false, count: 0, sites: [], error: '圣人服务未运行' };
      try {
        const res = await fetch(`http://127.0.0.1:${port}/sub`, {
          signal: AbortSignal.timeout(6000),
          headers: { 'user-agent': 'wanyuan-module/1.0' }
        });
        if (!res.ok) return { ok: false, count: 0, sites: [], error: `子服务返回 HTTP ${res.status}` };
        const cfg = await res.json();
        const sites = (cfg.sites || []).map((s) => ({ key: s.key, name: s.name, type: s.type }));
        return {
          ok: true,
          count: sites.length,
          sites,
          cms: `/m/${mod.id}/api.php/provide/vod`,
          bridge: `/m/${mod.id}/`
        };
      } catch (err) {
        return { ok: false, count: 0, sites: [], error: err.message };
      }
    }
  }
};
