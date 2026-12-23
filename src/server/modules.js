/**
 * 模块与频道的 HTTP 面。
 *
 * 这一层只做三件事：把宿主的状态吐出去、把用户的启停/卸载意图转成宿主调用、
 * 把频道开关和源改判落到 ChannelService。业务逻辑一件都不放在路由里。
 *
 * 路径约定：
 *   /api/v1/modules                     模块树（大模块 → 子模块）+ 汇总
 *   /api/v1/modules/:id                 单模块（含子模块、服务日志尾巴）
 *   POST /api/v1/modules/:id/enable     启用（自动带起依赖）
 *   POST /api/v1/modules/:id/disable    停用
 *   DELETE /api/v1/modules/:id          卸载（?keepData=1 保留数据）
 *   POST /api/v1/modules/install        安装 / 从回收站还原（{id} 或 {path}）
 *   POST /api/v1/modules/:id/upstream/check   检查上游提交（首次检查=绑定）
 *   POST /api/v1/modules/:id/upstream/update  安全更新（不覆盖本地改动）
 *   POST /api/v1/modules/:id/upstream/auto    开/关自动更新
 *   POST /api/v1/modules/:id/actions/:name  模块动作（启停/导入源包/站点清单…）
 *   GET  /api/v1/channels               两个出口的开关与统计
 *   POST /api/v1/channels/:channel      开关出口（adult 会联动圣人模块）
 *   POST /api/v1/sources/:id/channel    人工改判某个源的频道
 */
import { readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { CHANNEL } from '../kernel/channel.js';

function needHost(ctx) {
  if (!ctx.modules) throw new AppError(ErrorCode.INTERNAL, '模块宿主没有启动（config.modules.enabled=false？）', 503);
  return ctx.modules;
}

import { CATEGORIES, MODULE_GROUPS } from '../core/taxonomy.js';

export function registerModules(router, ctx) {
  router.get('/api/v1/modules', async (req, url) => {
    const host = needHost(ctx);
    const tree = url.searchParams.get('flat') !== '1';
    return {
      summary: host.summary(),
      channels: ctx.channels ? ctx.channels.snapshot() : null,
      // 分类字典随接口下发：页面按同一份字典渲染，不在前端再抄一遍
      categories: CATEGORIES,
      groups: MODULE_GROUPS,
      modules: host.list({ tree }),
      // 卸载进回收站的包不在 modules 里；单独给一份，页面上才有“重装”入口
      trash: host.listTrash ? host.listTrash() : []
    };
  });

  router.get('/api/v1/modules/:id', async (req, url, params) => {
    const host = needHost(ctx);
    return host.status(params.id);
  });

  router.post('/api/v1/modules/install', async (req) => {
    const host = needHost(ctx);
    const body = await readJsonBody(req);
    return host.install({ id: body.id || '', path: body.path || '' });
  });

  /**
   * 扫描加载根里的新项目（主要是 apps/local）。只登记、不启动：
   * 用户把 Node 项目目录丢进去后点一下就能出现在模块列表里，不用重启主服务。
   */
  router.post('/api/v1/modules/scan', async () => {
    const host = needHost(ctx);
    return host.scanNew();
  });

  router.post('/api/v1/modules/:id/enable', async (req, url, params) => {
    const host = needHost(ctx);
    return host.enable(params.id);
  });

  router.post('/api/v1/modules/:id/disable', async (req, url, params) => {
    const host = needHost(ctx);
    return host.disable(params.id);
  });

  router.delete('/api/v1/modules/:id', async (req, url, params) => {
    const host = needHost(ctx);
    const keepData = url.searchParams.get('keepData') === '1' || url.searchParams.get('keepData') === 'true';
    return host.uninstall(params.id, { keepData });
  });

  /** 检查上游新提交；第一次检查会以当前上游为基线绑定，不覆盖本地文件。 */
  router.post('/api/v1/modules/:id/upstream/check', async (req, url, params) => {
    const host = needHost(ctx);
    return host.checkUpstream(params.id);
  });

  /** 文件级安全更新：只替换本地没改过的文件，本地补丁/配置原样保留。 */
  router.post('/api/v1/modules/:id/upstream/update', async (req, url, params) => {
    const host = needHost(ctx);
    return host.updateUpstream(params.id);
  });

  /** 自动更新开关：打开后后台只在无冲突时落盘。 */
  router.post('/api/v1/modules/:id/upstream/auto', async (req, url, params) => {
    const host = needHost(ctx);
    const body = await readJsonBody(req).catch(() => ({}));
    return host.setAutoUpstream(params.id, body.enabled !== false);
  });

  router.post('/api/v1/modules/:id/actions/:name', async (req, url, params) => {
    const host = needHost(ctx);
    const body = await readJsonBody(req).catch(() => ({}));
    const query = {};
    for (const [k, v] of url.searchParams.entries()) query[k] = v;
    const out = await host.action(params.id, params.name, { ...query, ...body });
    // 动作可能改了模块启停状态（start/stop），出口开关要跟着变
    await host.syncChannels?.();
    return out;
  });

  router.get('/api/v1/channels', async () => {
    const rows = ctx.registry.list();
    return {
      ...(ctx.channels ? ctx.channels.snapshot() : {}),
      stats: ctx.channels ? ctx.channels.stats(rows) : null
    };
  });

  /**
   * 开关出口。圣人出口不是独立开关：它由圣人模块的存活决定，
   * 否则会出现「出口开了但没有任何源」或「模块卸载了出口还开着」两种鬼状态。
   */
  router.post('/api/v1/channels/:channel', async (req, url, params) => {
    const channel = String(params.channel || '').toLowerCase();
    if (channel !== CHANNEL.ADULT) {
      throw new AppError(ErrorCode.BAD_REQUEST, '只有圣人出口可以开关；纯净出口常开', 400);
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const enabled = body.enabled !== false;
    const host = ctx.modules;
    const adult = host?.get('adult');
    if (enabled) {
      if (adult) await host.enable('adult');
      else if (ctx.channels) await ctx.channels.setAdult(true, '手动打开（未安装圣人模块）');
    } else if (adult && adult.enabled) {
      await host.disable('adult');
    } else if (ctx.channels) {
      await ctx.channels.setAdult(false, '手动关闭');
    }
    return { adult: ctx.channels?.state.adult, module: adult?.statusInfo?.() || null };
  });

  /** 人工改判频道：关键词猜错时的唯一兜底，改完立刻影响出口。 */
  router.post('/api/v1/sources/:id/channel', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const channel = String(body.channel || '').toLowerCase();
    if (![CHANNEL.PURE, CHANNEL.ADULT].includes(channel)) {
      throw new AppError(ErrorCode.BAD_REQUEST, 'channel 只能是 pure 或 adult', 400);
    }
    const entry = ctx.registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    await ctx.channels.override(entry.id, channel);
    ctx.registry.patch(entry.id, { channel });
    ctx.gateway.invalidate(entry.id);
    return { id: entry.id, name: entry.name, channel };
  });
}
