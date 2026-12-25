import { escapeHtml as esc } from '../core/text.js';
/**
 * IPTV 出口与管理 API。
 *
 * 出口按 drpy-node 的习惯：直播列表就是纯文本，直接给 txt / m3u 地址，
 * 不转 T4、不做播放代理（直播流经网关会一直占着连接，且凭空多一跳）。
 *   /tv/                目录页（列出每个源的 txt/m3u 地址，手机浏览器点开能复制）
 *   /tv/all.txt         全部启用源合并，按实测速度排序（DIYP / TVBox）
 *   /tv/all.m3u         同上，m3u 版（Kodi / PotPlayer / 手机播放器）
 *   /tv/<源id>.txt|m3u  单个源
 */
import { parseQuery, readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { isFfmpegUrl } from '../iptv/probe.js';
import { proxyHlsResource, SegmentCache } from '../iptv/hls-proxy.js';

let sharedHlsCache = null;

/** 分片缓存必须跨 HTTP 请求复用；按当前代理配置重建，避免每个 /tv 请求各建一个空缓存。 */
function getHlsCache(cfg = {}) {
  const options = {
    ttlMs: Number(cfg.cacheTtlMs) || 15_000,
    maxBytes: Number(cfg.cacheMaxBytes) || 64 * 1024 * 1024,
    maxEntries: Number(cfg.cacheMaxEntries) || 256
  };
  if (!sharedHlsCache
    || sharedHlsCache.ttlMs !== options.ttlMs
    || sharedHlsCache.maxBytes !== options.maxBytes
    || sharedHlsCache.maxEntries !== options.maxEntries) {
    sharedHlsCache = new SegmentCache(options);
  }
  return sharedHlsCache;
}

export function registerIptv(router, ctx) {
  const need = () => {
    if (!ctx.iptv) throw new AppError(ErrorCode.UNSUPPORTED, 'IPTV 未启用', 400);
    return ctx.iptv;
  };

  router.get('/api/v1/iptv', async () => {
    const m = need();
    return { ...m.stats(), sources: m.listSources(), groups: m.groups().slice(0, 40) };
  });

  router.get('/api/v1/iptv/sources', async () => need().listSources());

  router.post('/api/v1/iptv/sources', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url', 400);
    return need().addSource({ url: body.url, name: body.name, enabled: body.enabled });
  });

  router.post('/api/v1/iptv/sources/:id', async (req, url, params) => {
    const body = await readJsonBody(req);
    const m = need();
    if (body.action === 'refresh') return m.refresh(params.id);
    if (body.enabled !== undefined) return m.setEnabled(params.id, body.enabled);
    throw new AppError(ErrorCode.BAD_REQUEST, '没说要干什么（action=refresh 或 enabled=true/false）', 400);
  });

  router.delete('/api/v1/iptv/sources/:id', async (req, url, params) => need().remove(params.id));

  router.post('/api/v1/iptv/refresh', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need();
    if (body.id) return m.refresh(body.id);
    return m.refreshAll();
  });

  // 测速：默认只测没测过/过期的线路，force 全量重测；background 立刻返回
  router.post('/api/v1/iptv/probe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return need().probe({
      ids: Array.isArray(body.ids) ? body.ids : [],
      force: Boolean(body.force),
      limit: Number(body.limit) || 0,
      concurrency: Number(body.concurrency) || 8,
      background: body.background !== false,
      timeout: Number(body.timeout) || 4000
    });
  });

  router.get('/api/v1/iptv/probe/status', async () => need().probeStatus());

  router.get('/api/v1/iptv/channels', async (req, url) => {
    const q = parseQuery(url);
    const m = need();
    let list = m.channels({
      sourceId: q.source || '',
      group: q.group || '',
      q: q.q || '',
      // 管理台要能看到自己藏起来的台；公开出口永远走默认 false
      includeHidden: q.hidden === '1',
      // 「显示已隐藏」时同时展示已合并行；也支持 ?merged=1 单独拉取
      includeMerged: q.merged === '1' || (q.hidden === '1' && q.merged !== '0')
    });
    if (q.only === 'ok') list = list.filter((c) => c.alive > 0);
    const limit = Math.min(Number(q.limit) || 200, 2000);
    const items = list.slice(0, limit);
    // EPG 只给当前这一页补，别为了 200 行之后的频道白算一遍
    if (m.epg) m.epg.decorate(items);
    return {
      total: list.length,
      items: items.map((c) => ({
        key: c.key,
        group: c.group,
        name: c.name,
        logo: c.logo,
        order: c.order || 0,
        manual: Boolean(c.manual),
        hidden: Boolean(c.hidden),
        custom: Boolean(c.custom),
        epgId: c.epgId || '',
        tvgId: c.tvgId || '',
        catchup: c.catchup
          ? {
              type: c.catchup.type || '',
              days: c.catchup.days || 0,
              playable: Boolean(c.catchup.playable)
            }
          : null,
        epg: c.epg || null,
        proxyMode: c.proxyMode || '',
        mergedInto: c.mergedInto || '',
        mergedName: c.mergedName || '',
        mergedAt: c.mergedAt || 0,
        mergeReason: c.mergeReason || '',
        mergeScore: c.mergeScore == null ? null : c.mergeScore,
        isMerged: Boolean(c.isMerged),
        aliases: Array.isArray(c.aliases) ? c.aliases : [],
        lines: c.lines.length,
        alive: c.alive,
        bestKbps: c.bestKbps,
        bestTtfb: c.bestTtfb,
        sources: c.sources,
        fastest: c.lines[0]?.url || '',
        health: c.health,
        all: c.lines.map((l) => ({
          url: l.url,
          sourceId: l.sourceId || '',
          tvgId: l.tvgId || '',
          catchup: Boolean(l.catchup),
          // 三态：true 通 / false 不通 / null 没测过（含 ffmpeg 协议测不了的）
          ok: l.probe ? l.probe.ok === false ? false : l.probe.ok === true ? true : null : null,
          skipped: Boolean(l.probe?.skipped) || isFfmpegUrl(l.url),
          note: l.probe?.note || (isFfmpegUrl(l.url) ? 'ffmpeg 协议，只有 mpv 内核能播，未测速' : ''),
          kbps: l.probe?.kbps ?? null,
          ttfb: l.probe?.ttfb ?? null,
          kind: l.probe?.kind || (isFfmpegUrl(l.url) ? 'ffmpeg' : ''),
          error: l.probe?.error || ''
        }))
      }))
    };
  });

  // 回看地址：只在模板语义明确、节目还在源声明的回看窗口内时返回；
  // 构造不出来就报 400，前端据此不打开播放器，避免点开一堆 404。
  router.post('/api/v1/iptv/channels/catchup', async (req) => {
    const body = await readJsonBody(req);
    try {
      return need().catchupUrl({
        key: body.key,
        start: body.start,
        end: body.end
      });
    } catch (err) {
      throw new AppError(ErrorCode.BAD_REQUEST, String(err.message || err), 400);
    }
  });

  // 拖拽排序：key 放到 beforeKey 前面；beforeKey 为空表示放到末尾。
  // 与批量编排分开，避免一个接口同时承担「整表重排」和「局部改属性」。
  router.post('/api/v1/iptv/channels/order', async (req) => {
    const body = await readJsonBody(req);
    const m = need();
    if (body.action === 'auto') {
      const result = await m.resetManualOrder();
      await ctx.audit?.record?.('iptv.order.auto', {
        target: '手动排序',
        detail: JSON.stringify({ cleared: result.cleared })
      });
      return result;
    }
    const key = String(body.key || '').trim();
    if (!key) throw new AppError(ErrorCode.BAD_REQUEST, '缺少频道 key', 400);
    const result = await m.moveChannel(key, body.beforeKey);
    if (result.moved) {
      await ctx.audit?.record?.('iptv.move', {
        target: result.name,
        detail: JSON.stringify({
          beforeKey: result.beforeKey,
          from: result.from,
          to: result.to,
          updated: result.updated
        })
      });
    }
    return result;
  });

  // 频道编排：单条改名/改分组/换台标/置顶/隐藏；keys[] 批量分组/隐藏/置顶/恢复默认
  router.post('/api/v1/iptv/channels', async (req) => {
    const body = await readJsonBody(req);
    const m = need();
    if (Array.isArray(body.keys)) {
      const result = await m.overrideChannels(body.keys, {
        action: body.action,
        group: body.group,
        logo: body.logo,
        hidden: body.hidden
      });
      await ctx.audit?.record?.('iptv.batch', {
        target: `${result.keys.length} 个频道`,
        detail: JSON.stringify({
          action: result.action,
          updated: result.updated,
          cleared: result.cleared,
          reordered: result.reordered || 0,
          group: body.group,
          hidden: body.hidden,
          keys: result.keys.slice(0, 10)
        })
      });
      return result;
    }
    const key = String(body.key || '').trim();
    if (!key) throw new AppError(ErrorCode.BAD_REQUEST, '缺少频道 key', 400);
    if (body.action === 'reset') {
      const result = await m.clearOverride(key);
      await ctx.audit?.record?.('iptv.override', {
        target: key,
        detail: JSON.stringify({ action: 'reset', cleared: result.cleared })
      });
      return result;
    }
    const result = await m.overrideChannel(key, {
      name: body.name,
      group: body.group,
      logo: body.logo,
      epgId: body.epgId,
      order: body.order,
      hidden: body.hidden,
      proxyMode: body.proxyMode
    });
    await ctx.audit?.record?.('iptv.override', {
      target: key,
      detail: JSON.stringify({
        name: body.name,
        group: body.group,
        logo: body.logo,
        epgId: body.epgId,
        order: body.order,
        hidden: body.hidden
      })
    });
    return result;
  });

  // ---------------- HLS 兼容代理（V38 #13） ----------------

  router.get('/api/v1/iptv/proxy', async () => {
    const cfg = need().getProxyConfig();
    return { ...cfg, segmentCacheStats: getHlsCache(cfg).stats() };
  });

  router.post('/api/v1/iptv/proxy', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const cfg = await need().setProxyConfig(body);
    await ctx.audit?.record?.('iptv.proxy.config', {
      target: 'HLS 代理',
      detail: JSON.stringify({
        mode: cfg.mode,
        segmentCache: cfg.segmentCache,
        cacheTtlMs: cfg.cacheTtlMs,
        cacheMaxBytes: cfg.cacheMaxBytes
      })
    });
    return cfg;
  });

  // ---------------- 频道模糊去重（V38 #19） ----------------

  router.get('/api/v1/iptv/dedupe', async (req, url) => {
    const q = parseQuery(url);
    const thresholds = {};
    for (const k of ['auto', 'confirmMin', 'autoContainCoverage', 'autoContainExtraLen']) {
      if (q[k] !== undefined && q[k] !== '') thresholds[k] = Number(q[k]);
    }
    return need().analyzeDedupe({
      category: q.category || '',
      group: q.group || '',
      limit: Number(q.limit) || 500,
      thresholds
    });
  });

  router.get('/api/v1/iptv/dedupe/merges', async () => ({
    items: need().mergedList(),
    config: need().getDedupeConfig()
  }));

  router.post('/api/v1/iptv/dedupe/config', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const cfg = await need().setDedupeConfig(body);
    await ctx.audit?.record?.('iptv.dedupe.config', {
      target: '频道去重',
      detail: JSON.stringify({ autoApply: cfg.autoApply, thresholds: cfg.thresholds })
    });
    return cfg;
  });

  // 批量/单条合并或忽略。body.pairs=[{a,b,score}]；也兼容 {sourceKey,targetKey}。
  router.post('/api/v1/iptv/dedupe/merge', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const pairs = Array.isArray(body.pairs) ? body.pairs : [body];
    const result = await need().applyDedupePairs(pairs, 'merge');
    await ctx.audit?.record?.('iptv.dedupe.merge', {
      target: `${result.merged.length} 对频道`,
      detail: JSON.stringify({ keys: result.merged.map((r) => `${r.source}->${r.target}`).slice(0, 50) })
    });
    return result;
  });

  router.post('/api/v1/iptv/dedupe/ignore', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const pairs = Array.isArray(body.pairs) ? body.pairs : [body];
    const result = await need().applyDedupePairs(pairs, 'ignore');
    await ctx.audit?.record?.('iptv.dedupe.ignore', {
      target: `${result.ignored.length} 对频道`,
      detail: JSON.stringify({ count: result.ignored.length })
    });
    return result;
  });

  // 拆分：{key} 拆单个；{targetKey} 一键拆该保留方下全部别名。
  router.post('/api/v1/iptv/dedupe/unmerge', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need();
    const result = body.targetKey
      ? await m.unmergeTarget(body.targetKey)
      : await m.unmerge(body.key);
    await ctx.audit?.record?.('iptv.dedupe.unmerge', {
      target: body.key || body.targetKey,
      detail: JSON.stringify(result)
    });
    return result;
  });

  // 一键应用全部高置信对（模糊对不选）。
  router.post('/api/v1/iptv/dedupe/auto', async () => {
    const result = await need().applyAutoDedupe();
    await ctx.audit?.record?.('iptv.dedupe.auto', {
      target: '高置信频道对',
      detail: JSON.stringify({ merged: result.merged.length, errors: result.errors.length })
    });
    return result;
  });

  // ---------------- EPG / XMLTV ----------------
  const needEpg = () => need().epg;
  router.get('/api/v1/iptv/epg', async () => {
    const e = needEpg();
    return { ...e.stats(), sources: e.listSources() };
  });

  router.post('/api/v1/iptv/epg', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url', 400);
    const result = await needEpg().addSource({ url: body.url, name: body.name });
    await ctx.audit?.record?.('iptv.epg.add', {
      target: result?.name || body.url,
      detail: JSON.stringify({ id: result?.id, url: body.url })
    });
    return result;
  });

  router.post('/api/v1/iptv/epg/:id', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const e = needEpg();
    if (body.action === 'refresh') {
      const result = await e.refresh(params.id);
      await ctx.audit?.record?.('iptv.epg.refresh', {
        target: result?.name || params.id,
        detail: JSON.stringify({ id: params.id, programmes: result?.programmes })
      });
      return result;
    }
    if (body.enabled !== undefined) {
      const result = await e.setEnabled(params.id, body.enabled);
      await ctx.audit?.record?.('iptv.epg.toggle', {
        target: result?.name || params.id,
        detail: JSON.stringify({ id: params.id, enabled: Boolean(body.enabled) })
      });
      return result;
    }
    if (body.action === 'up' || body.action === 'down') {
      const result = await e.move(params.id, body.action);
      await ctx.audit?.record?.('iptv.epg.order', {
        target: params.id,
        detail: JSON.stringify({ id: params.id, action: body.action, moved: result.moved })
      });
      return result;
    }
    throw new AppError(ErrorCode.BAD_REQUEST, '没说要干什么（action=refresh/up/down 或 enabled=true/false）', 400);
  });

  router.delete('/api/v1/iptv/epg/:id', async (req, url, params) => {
    const result = await needEpg().remove(params.id);
    await ctx.audit?.record?.('iptv.epg.remove', { target: params.id, detail: JSON.stringify(result) });
    return result;
  });

  router.get('/api/v1/iptv/epg/guide', async (req, url) => {
    const q = parseQuery(url);
    if (!q.name && !q.epgId && !q.tvgId) throw new AppError(ErrorCode.BAD_REQUEST, '缺少频道名、EPG ID 或 tvg-id', 400);
    return needEpg().guide({
      name: q.name || '',
      epgId: q.epgId || '',
      tvgId: q.tvgId || '',
      at: Number(q.at) || Date.now()
    });
  });

  router.get('/api/v1/iptv/groups', async (req, url) => {
    const q = parseQuery(url);
    return need().groups(q.source || '');
  });

  // 预览输出（不落盘，管理台里能直接看前几条）
  router.get('/api/v1/iptv/preview', async (req, url) => {
    const q = parseQuery(url);
    const m = need();
    const fmt = (q.format || 'txt').toLowerCase();
    const only = q.only === 'ok' ? 'ok' : '';
    const opts = { order: q.order || 'speed', only };
    const text = fmt === 'm3u' ? m.buildM3u(opts) : m.buildTxt(opts);
    const lines = text.split('\n');
    return { format: fmt, lines: lines.length, head: lines.slice(0, 60).join('\n') };
  });
}

/**
 * /tv/... 出口。返回 { status, body, type }，由 app.js 直接写出，
 * 因为这里是纯文本/HTML，不走 JSON 包装。
 */
export async function handleTv(ctx, name, ext, url, baseUrl) {
  const m = ctx.iptv;
  if (!m) throw new AppError(ErrorCode.UNSUPPORTED, 'IPTV 未启用', 404);
  const q = parseQuery(url || new URL('http://x/'));
  const order = q.order === 'name' ? 'name' : 'speed';

  // HLS 兼容代理：/tv/hls.m3u8?u=<上游>&m=rewrite|full|direct&cache=1|0
  // 与具体 IPTV 源 id 无关，必须在「按源 id 查频道」之前处理。
  if (name === 'hls') return handleHlsProxyWithMeta(ctx, q);

  if (!name) {
    return { status: 200, type: 'text/html; charset=utf-8', body: renderTvIndex(m, baseUrl, ctx) };
  }

  const isM3u = ext === 'm3u' || ext === 'm3u8';
  const single = name !== 'all';

  if (single) {
    const src = m.find(name);
    if (!src) throw new AppError(ErrorCode.NOT_FOUND, `IPTV 源不存在：${name}`, 404);
  }

  // ?only=ok：只导出实测能连的线路（壳子里少翻到死台）
  const only = q.only === 'ok' ? 'ok' : '';
  const m3uProxy = isM3u && q.proxy !== '0' ? buildExportProxy(m, baseUrl, q) : null;
  const text = isM3u
    ? m.buildM3u({ order, sourceId: single ? name : '', only, proxy: m3uProxy })
    : m.buildTxt({ order, sourceId: single ? name : '', only });

  return {
    status: 200,
    // 播放器按 Content-Type 识别 HLS；旧的 audio/x-mpegurl 部分壳子也认，这里用标准值。
    type: isM3u ? 'application/vnd.apple.mpegurl; charset=utf-8' : 'text/plain; charset=utf-8',
    body: text
  };
}

/** 导出 m3u 时的代理参数；?m= 可临时覆盖全局模式，单频道覆盖仍优先。
 *  即使全局为 direct 也保留对象，使单频道 full/rewrite 覆盖仍能生效（由 store 逐行判定）。 */
function buildExportProxy(m, baseUrl, q) {
  const cfg = typeof m.getProxyConfig === 'function' ? m.getProxyConfig() : { mode: 'rewrite', signTtlMs: 0 };
  const mode = ['direct', 'rewrite', 'full'].includes(q.m) ? q.m : (cfg.mode || 'rewrite');
  return {
    base: baseUrl,
    mode,
    secret: typeof m.getProxySecret === 'function' ? m.getProxySecret() : '',
    ttlMs: cfg.signTtlMs
  };
}

/** /tv/hls.m3u8 出口：安全校验、改写、分片缓存与错误归一都在 hls-proxy 内。 */
async function handleHlsProxy(ctx, q) {
  const m = ctx.iptv;
  if (!m) throw new AppError(ErrorCode.UNSUPPORTED, 'IPTV 未启用', 404);
  const raw = q.u || q.url || q.target || '';
  if (!raw) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      '缺少上游地址 u（例如 /tv/hls.m3u8?u=https%3A%2F%2F…%2Findex.m3u8）',
      400,
      { host: '', reason: 'missing_url' }
    );
  }
  const cfg = typeof m.getProxyConfig === 'function' ? m.getProxyConfig() : {};
  const cache = getHlsCache(cfg);
  const allowPrivate = ctx.config?.allowPrivate === true
    || ctx.config?.server?.allowPrivate === true;
  const mode = ['direct', 'rewrite', 'full'].includes(q.m) ? q.m : (cfg.mode || 'rewrite');
  if (q.m && !['direct', 'rewrite', 'full'].includes(q.m)) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'm 只能是 direct / rewrite / full', 400);
  }
  // 分片缓存默认关；请求级 cache=1/0 可覆盖全局开关，且只在 full 模式生效。
  const cacheEnabled = q.cache === '1' ? true : q.cache === '0' ? false : cfg.segmentCache === true;
  const result = await proxyHlsResource(raw, {
    mode,
    cacheEnabled,
    cache,
    allowPrivate,
    secret: typeof m.getProxySecret === 'function' ? m.getProxySecret() : '',
    timeoutMs: cfg.timeoutMs,
    maxPlaylistBytes: cfg.maxPlaylistBytes,
    maxSegmentBytes: cfg.maxSegmentBytes,
    cacheTtlMs: cfg.cacheTtlMs,
    cacheMaxBytes: cfg.cacheMaxBytes,
    cacheMaxEntries: cfg.cacheMaxEntries,
    maxConcurrency: cfg.maxConcurrency,
    signTtlMs: cfg.signTtlMs,
    signExp: q.e || '',
    signature: q.s || '',
    logger: ctx.logger
  });
  const headers = { ...(result.headers || {}) };
  // 缓存只作用于 full 模式的媒体分片；播放列表每次回源，避免分片更新后列表陈旧。
  headers['x-wanyuan-hls-cache'] = result.fromCache ? 'HIT' : 'MISS';
  // 实际生效的代理模式（请求 m= 优先，其次全局配置），排障时能一眼看出走的是哪条路径。
  headers['x-wanyuan-hls-mode'] = mode;
  return {
    status: result.status,
    type: result.type,
    body: result.body,
    headers
  };
}

// 全局错误响应只序列化 code/msg/data，不直接透出 AppError.extra；
// HLS 排障需要 host/reason，因此把机器可读字段追加进消息，同时保留 err.extra。
function withHlsErrorMeta(err) {
  if (!(err instanceof AppError)) return err;
  const extra = err.extra && typeof err.extra === 'object' ? err.extra : {};
  const host = String(extra.host || '');
  const reason = String(extra.reason || err.code || 'hls_error');
  err.extra = { ...extra, host, reason };
  const tag = `[host=${host || '-'} reason=${reason}]`;
  if (!String(err.message || '').includes(tag)) err.message = `${err.message || 'HLS 代理失败'} ${tag}`.trim();
  return err;
}

async function handleHlsProxyWithMeta(ctx, q) {
  try {
    return await handleHlsProxy(ctx, q);
  } catch (err) {
    throw withHlsErrorMeta(err);
  }
}

function renderTvIndex(m, baseUrl, ctx) {
  const sources = m.listSources();
  const stats = m.stats();
  const token = ctx.config?.token ? `?token=${encodeURIComponent(ctx.config.token)}` : '';
  // 带自定义 query 的地址要换分隔符，否则会拼出 `?only=ok?token=…`
  const amp = token ? '&' : '';
  const base = `${baseUrl}/tv`;
  const rows = sources
    .map((s) => {
      const tag = s.enabled ? '' : ' <span class="off">已停用</span>';
      const speed = s.bestKbps ? `最快 ${fmtKbps(s.bestKbps)}` : s.probed ? '无可用线路' : '未测速';
      const hm = healthLabel(s.health);
      return `<tr>
  <td><b>${esc(s.name)}</b>${tag}<br><span class="muted">${esc(s.url)}</span></td>
  <td class="n">${s.channels} 频道</td>
  <td class="n">${s.lines} 线路</td>
  <td class="n"><span class="st ${hm.cls}" title="${esc(hm.note)}">${hm.text}</span></td>
  <td class="n">可用 ${s.alive || 0}/${s.probed || 0}</td>
  <td class="n">${speed}</td>
  <td class="n"><a href="${base}/${encodeURIComponent(s.id)}.txt">txt</a> · <a href="${base}/${encodeURIComponent(s.id)}.m3u">m3u</a> <i class="cp sm" data-copy="${base}/${encodeURIComponent(s.id)}.txt">复制</i></td>
</tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="theme-color" content="#0F1419"/>
<meta name="color-scheme" content="dark"/>
<title>万源归一 · 直播源</title>
<style>
  :root{color-scheme:dark;--bg:#0F1419;--panel:#161C23;--panel2:#1B232B;--ink:#D7DEE6;--muted:#8391A0;--faint:#647180;--line:#25303A;--acc:#3A70C8;--acc-soft:#18283C;--acc-ink:#9CC2FF;--ok-bg:#12271C;--bad-bg:#2E1A1E;--bad-ink:#F0929B;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  header{background:var(--panel);border-bottom:1px solid var(--line);padding:14px 18px;display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
  header b{font-size:15px;color:var(--ink)}
  header .sep{color:var(--line)}
  header .muted{font-size:12px}
  main{padding:18px;max-width:1000px;margin:0 auto}
  .panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;overflow:hidden}
  .big{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
  .big a{flex:1 1 220px;display:block;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;text-decoration:none;color:var(--ink)}
  .big a b{display:block;margin-bottom:2px}
  .big a span{font-size:12px;color:var(--faint)}
  /* 只有地址本身需要随处断行；说明文字跟着断会把 PotPlayer 拆成 PotPlay/er */
  .big a .u{font-style:normal;font-family:var(--mono);word-break:break-all}
  .big a{position:relative;padding-right:64px}
  .big a:hover{border-color:var(--acc)}
  .cp{display:inline-block;font-style:normal;font-size:11px;line-height:1.7;color:var(--acc-ink);
    background:var(--acc-soft);border:1px solid #33547E;border-radius:5px;padding:0 7px;cursor:pointer;
    user-select:none;white-space:nowrap}
  .cp:hover{background:#223954}
  .big a .cp{position:absolute;right:10px;top:10px}
  .cp.sm{font-size:10.5px;padding:0 5px}
  table{width:100%;border-collapse:collapse}
  th,td{padding:9px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
  th{font-size:11.5px;color:var(--muted);font-weight:500;background:var(--panel2)}
  tr:last-child td{border-bottom:0}
  td.n{white-space:nowrap;font-variant-numeric:tabular-nums}
  .muted{color:var(--faint);font-size:11.5px}
  .off{font-size:11px;color:var(--bad-ink);background:var(--bad-bg);border-radius:4px;padding:1px 5px}
  .st{font-size:11px;border-radius:4px;padding:1px 6px;white-space:nowrap}
  .st.ok{color:#7BDDB2;background:var(--ok-bg)}
  .st.warn{color:#F3C37A;background:#2A2416}
  .st.bad{color:var(--bad-ink);background:var(--bad-bg)}
  .st.muted{color:var(--muted);background:var(--panel2)}
  a{color:var(--acc-ink)}
  .foot{margin-top:14px;font-size:12px;color:var(--faint)}
  .hint{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin:0 0 14px}
  .hint b{font-size:13px}
  .hint ol{margin:8px 0 0;padding-left:20px;color:var(--muted);font-size:12.5px;line-height:1.75}
  .hint ol b{color:var(--ink);font-weight:600}
  .hint code{font-family:var(--mono);font-size:11.5px;background:var(--panel2);border-radius:4px;padding:1px 5px}
  @media(max-width:700px){
    table,thead,tbody,tr,td,th{display:block}
    thead{display:none}
    tr{border-bottom:1px solid var(--line);padding:11px 12px}
    td{border:0;padding:0}
    td.n{display:inline-block;margin-right:12px;font-size:12px;color:var(--muted)}
    td.n::after{content:""}
    tr td:last-child{margin-top:6px}
  }
</style></head><body>
<header><b>万源归一 · 直播源</b><span class="muted">${stats.sources} 个上游 · ${stats.channels} 个频道 · ${stats.lines} 条线路 · 可用 ${stats.aliveLines} 条线路</span></header>
<main>
  <div class="big">
    <a href="${base}/all.txt${token}"><b>全部频道 · txt</b><span><em class="u">${base}/all.txt</em> —— DIYP / TVBox，按实测速度排序</span><i class="cp" data-copy="${base}/all.txt">复制</i></a>
    <a href="${base}/all.m3u${token}"><b>全部频道 · m3u</b><span><em class="u">${base}/all.m3u</em> —— Kodi / PotPlayer / 手机播放器</span><i class="cp" data-copy="${base}/all.m3u">复制</i></a>
    <a href="${base}/all.txt?only=ok${amp}${token.replace('?', '')}"><b>仅可用线路</b><span><em class="u">${base}/all.txt?only=ok</em> —— 只留实测能连的 ${stats.aliveLines} 条，壳子里不翻死台</span><i class="cp" data-copy="${base}/all.txt?only=ok">复制</i></a>
    <a href="${base}/plugin.json"><b>电视源包 · DSPlayer</b><span><em class="u">${base}/plugin.json</em> —— 源管理里直接装，绕开手动源覆盖</span><i class="cp" data-copy="${base}/plugin.json">复制</i></a>
  </div>
  <div class="hint">
    <b>装进 DSPlayer</b>
    <ol>
      <li>配置地址导入 <code>/json/all.json</code> 后，正常会自带这条直播源；打开<b>电视</b>页 → 右上角齿轮 → 切源，选「<b>万源归一（接口）</b>」。</li>
      <li>列表里看不到它，多半是<b>以前设过手动电视源</b>——手动源会顶掉接口源。同一个弹窗里切回接口源即可。</li>
      <li>还是不行就把上面的 <b>plugin.json</b> 当电视源包装进去（源管理 → 电视源 → 导入），装完在切源列表里直接选。</li>
    </ol>
  </div>
  <div class="panel"><table>
    <thead><tr><th>上游</th><th>频道</th><th>线路</th><th>健康</th><th>可用</th><th>速度</th><th>单源地址</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="7" class="muted">还没有 IPTV 源，去管理台「直播」页加一个</td></tr>'}</tbody>
  </table></div>
  <p class="foot">同一条频道有多条线路时会连着写多行同名，播放器会把它们当同一频道多线路，取第一条（最快的）。加 <code>?order=name</code> 可保留原始台序。</p>
</main>
<script>
// 复制按钮：局域网 http 下不是 secure context，navigator.clipboard 用不了，走 textarea 兜底
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-copy]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  var text = b.getAttribute('data-copy');
  var done = function () {
    var old = b.textContent;
    b.textContent = '已复制';
    setTimeout(function () { b.textContent = old; }, 1400);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
  function fallback() {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (err) { b.textContent = '复制失败'; }
    ta.remove();
  }
});
</script>
</body></html>`;
}

function healthLabel(h) {
  const reason = h?.reason || '';
  if (reason === 'refresh_failed') return { cls: 'bad', text: '拉取失败', note: '上游拉取失败，频道表可能已过期' };
  if (reason === 'all_lines_failed') return { cls: 'bad', text: '全失效', note: '已测线路全部不通' };
  if (reason === 'partial_availability') return { cls: 'warn', text: '部分可用', note: `可用线路 ${h.ratio || 0}%` };
  if (reason === 'mostly_available') return { cls: 'ok', text: '健康', note: `可用线路 ${h.ratio || 0}%` };
  if (reason === 'manual_disabled') return { cls: 'muted', text: '已停用', note: '手动停用，不参与输出' };
  if (reason === 'unprobeable') return { cls: 'muted', text: '需 mpv', note: '只有 ffmpeg 协议线路，HTTP 测不了' };
  if (reason === 'no_lines') return { cls: 'muted', text: '无频道', note: '上游没有解析出频道' };
  if (reason === 'insufficient_samples') return { cls: 'muted', text: '样本不足', note: '已测线路太少，暂不下结论' };
  return { cls: 'muted', text: '未测速', note: '还没有测速样本' };
}

function fmtKbps(v) {
  if (!Number.isFinite(v)) return '-';
  return v >= 1000 ? `${Math.round(v / 100) / 10} Mbps` : `${v} kbps`;
}

