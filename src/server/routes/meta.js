/** 服务元信息接口：健康、缓存、T4 配置、能力矩阵、引擎清单。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseQuery, baseUrlOf, readJsonBody } from '../http.js';
import { ENGINE } from '../../core/registry.js';
import { handleT4, buildT4Config } from '../t4.js';
import { loadHealth, untrustedSourceIds, catSearchMissingIds } from '../health.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { SCORE_WEIGHTS, scoreSources } from '../../core/source-score.js';

export function registerMetaRoutes(router, ctx) {
  const { registry, gateway, config } = ctx;

  router.get('/api/v1/ping', () => ({ pong: true, time: new Date().toISOString() }));

  router.get('/api/v1/health', async () => gateway.health());

  router.delete('/api/v1/cache', async (req, url) => {
    const q = parseQuery(url);
    if (q.source) {
      const rt = await gateway.runtime(q.source);
      rt.clearCache();
      return { cleared: q.source };
    }
    for (const rt of gateway.runtimes.values()) rt.clearCache();
    return { cleared: 'all' };
  });

  router.get('/api/v1/config/t4', async (req) => {
    const healthRows = (await loadHealth(ctx).catch(() => null))?.sources || {};
    return buildT4Config({
      registry,
      baseUrl: baseUrlOf(req, config),
      token: config.token,
      parses: ctx.jx?.t4Parses({ baseUrl: baseUrlOf(req, config), token: config.token }) || [],
      modules: ctx.modules,
      searchOff: catSearchMissingIds(healthRows)
    });
  });

  router.get('/api/v1/t4/:key', async (req, url, params) => handleT4(ctx, params.key, parseQuery(url)));

  // 给自研前端用的“源能力矩阵”，一眼看出每个源支持哪些动作
  router.get('/api/v1/matrix', async () => {
    // 矩阵页只关心「引擎默认支持哪些动作」，用 ENGINE_CAPS 拼，不去挨个 init
    const list = await gateway.sources();
    return list.map((s) => ({
      id: s.id,
      name: s.name,
      engine: s.engine,
      mediaType: s.mediaType,
      caps: s.capabilities || {},
      available: s.health ? s.health.available !== false : true
    }));
  });

  router.get('/api/v1/engines', async () => Object.values(ENGINE));

  // 影视播放闸门：默认关闭，先铺播放证据；开启后 /t4.json 只出有播放证据的影音源
  router.get('/api/v1/quality/policy', async () => ({
    requirePlayForVideo: Boolean(ctx.config?.quality?.requirePlayForVideo),
    allowNeedsParse: ctx.config?.quality?.allowNeedsParse !== false
  }));

  router.put('/api/v1/quality/policy', async (req) => {
    const body = (await readJsonBody(req)) || {};
    const next = {
      requirePlayForVideo: body.requirePlayForVideo === true,
      allowNeedsParse: body.allowNeedsParse !== false
    };
    const file = path.join(ctx.configDir || 'config', 'sources.json');
    let full = {};
    try {
      full = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new AppError(ErrorCode.BAD_REQUEST, `读取配置失败：${err.message}`, 500);
    }
    full.quality = next;
    const tmp = `${file}.tmp-${process.pid}`;
    await fs.writeFile(tmp, `${JSON.stringify(full, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
    ctx.config.quality = next;
    await ctx.audit?.record('quality.policy', { target: file, detail: JSON.stringify(next) });
    return { saved: true, ...next };
  });

  // 给运维/自研前端的一眼总览：不返回任何 Key、Token 或源规则
  router.get('/api/v1/metrics', async () => {
    const list = registry.list();
    const health = await loadHealth(ctx).catch(() => ({ sources: {} }));
    // health.json 会保留已删源的旧行，指标只算当前注册表里的 id
    const ids = new Set(list.map((e) => e.id));
    const rows = Object.entries(health.sources || {}).filter(([id]) => ids.has(id)).map(([, row]) => row);
    const play = { tested: 0, ok: 0, fail: 0 };
    for (const row of rows) {
      if (row?.play === undefined) continue;
      play.tested++;
      if (row.playOk > 0 || row.play === 1) play.ok++;
      else play.fail++;
    }
    // 源池条数 != 壳子能用的条数：T4 还会排除未测/失败/播放不合格的源。
    // 指标里单列 outlet，避免总览写「纯净 207」而实际 /t4.json 只有 189 条的口径打架。
    const exclude = await untrustedSourceIds(ctx).catch(() => new Set());
    const outlet = {
      pure: buildT4Config({ registry, baseUrl: '', exclude, channel: 'pure', modules: ctx.modules }).sites.length,
      adult: buildT4Config({ registry, baseUrl: '', exclude, channel: 'adult', modules: ctx.modules }).sites.length
    };
    const configured = ctx.modules?.list?.() || [];
    const snapshot = {
      version: ctx.version || '',
      time: new Date().toISOString(),
      uptime: Math.round(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      sources: {
        total: list.length,
        enabled: list.filter((e) => e.enabled !== false).length,
        pure: list.filter((e) => e.channel !== 'adult').length,
        adult: list.filter((e) => e.channel === 'adult').length,
        outlet
      },
      health: {
        checked: rows.length,
        ok: rows.filter((r) => r.ok).length,
        bad: rows.filter((r) => r.ok === false).length
      },
      play,
      repo: ctx.repo?.stats?.() || null,
      sync: ctx.repo?.syncStatus?.() || null,
      modules: configured.map((m) => ({ id: m.id, status: m.status || '', enabled: m.enabled !== false }))
    };
    void ctx.metricsHistory?.record(snapshot);
    return snapshot;
  });

  router.get('/api/v1/metrics/history', async (req, url) => {
    const q = parseQuery(url);
    if (!ctx.metricsHistory) return { total: 0, rows: [] };
    return ctx.metricsHistory.read({ hours: Number(q.hours) || 24, limit: Number(q.limit) || 500 });
  });

  router.get('/api/v1/metrics/access', async (req, url) => {
    const q = parseQuery(url);
    if (!ctx.accessLog) return { total: 0, rows: [] };
    const out = { ...ctx.accessLog.stats({ limit: Number(q.limit) || 20 }), file: 'access.jsonl' };
    // ?history=7 附带最近 7 天按天聚合；默认不读文件，避免普通仪表盘请求多一次磁盘 I/O。
    if (q.history) out.history = await ctx.accessLog.history({ days: Number(q.history) || 7 });
    return out;
  });

  // 四因子评分 sidecar：只读访问日志 + 最近体检，不触发探活，也不改默认出口排序。
  router.get('/api/v1/metrics/scores', async (req, url) => {
    const q = parseQuery(url);
    const days = Math.max(1, Math.min(30, Number(q.days) || 7));
    const health = await loadHealth(ctx).catch(() => null);
    const access = ctx.accessLog?.sourceStats
      ? await ctx.accessLog.sourceStats({ days }).catch(() => null)
      : null;
    let entries = registry.list();
    if (q.enabled === '1') entries = entries.filter((x) => x.enabled !== false);
    const out = scoreSources(entries, health?.sources || {}, access?.sources || [], {
      limit: Number(q.limit) || 50
    });
    return {
      ...out,
      days,
      formula: SCORE_WEIGHTS,
      evidence: {
        healthAt: health?.at || 0,
        accessFrom: access?.from || '',
        accessTo: access?.to || '',
        accessSources: access?.totalSources || 0
      }
    };
  });

  router.get('/api/v1/alerts', async () => ctx.alerts?.status?.() || { enabled: false });

  router.post('/api/v1/alerts/test', async () => {
    if (!ctx.alerts) return { sent: false, reason: 'alerts disabled' };
    return ctx.alerts.notify('test', '万源归一测试告警', '收到这条说明 webhook 已通', { source: 'admin' });
  });

  router.get('/api/v1/audit', async (req, url) => {
    const q = parseQuery(url);
    if (!ctx.audit) return { total: 0, rows: [], actions: [], actors: [] };
    return ctx.audit.list({
      limit: Number(q.limit) || 100,
      offset: Number(q.offset) || 0,
      action: q.action || '',
      actor: q.actor || '',
      result: q.result || '',
      q: q.q || '',
      since: q.since || 0
    });
  });
}
