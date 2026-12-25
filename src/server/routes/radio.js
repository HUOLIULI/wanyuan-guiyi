/**
 * 广播电台 API 与音频出口。
 *
 * 挂载在 /api/v1/radio/*（见 src/server/v1.js）。管理台分片 81-radio.js 只调这些 JSON 接口；
 * 给播放器/壳子导入的是文本播放列表与播放跳转：
 *   GET /api/v1/radio/list.m3u     M3U（含 group-title/tvg-logo/radio-status 标注）
 *   GET /api/v1/radio/list.txt     DIYP/TXT 分组表
 *   GET /api/v1/radio/play/:id     302 到最优线路（?s=线路序号可指定）
 *
 * 与 IPTV 的 /tv 出口不同：本模块没有改 src/server/app.js，统一在 v1 路由器内注册，
 * 因此文本响应需要直接写 res，并在写完后让框架的统一 JSON 信封静默（见 writeRaw）。
 */
import { RadioManager } from '../../radio/store.js';
import { RadioEpgManager } from '../../radio/epg.js';
import { parseQuery, readJsonBody, baseUrlOf } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';

/** 电台文本列表的 Content-Type（与 IPTV /tv 出口保持一致）。 */
const M3U_TYPE = 'audio/x-mpegurl; charset=utf-8';
const TXT_TYPE = 'text/plain; charset=utf-8';

export function registerRadioRoutes(router, ctx = {}) {
  let managerPromise = null;

  function manager() {
    if (!managerPromise) {
      const m = new RadioManager({
        configDir: ctx.configDir || 'config',
        logger: ctx.logger,
        allowPrivate: ctx.config?.allowPrivate === true
          || ctx.config?.server?.allowPrivate === true
      });
      managerPromise = m.load().then(() => m);
    }
    return managerPromise;
  }

  function badRequest(err) {
    return new AppError(ErrorCode.BAD_REQUEST, String(err?.message || err), 400);
  }

  /** store 抛出的带 HTTP 状态的错误转成统一 AppError；其余按 500 交全局处理。 */
  function toAppError(err) {
    if (err instanceof AppError) return err;
    if (err?.statusCode === 404) {
      return new AppError(ErrorCode.NOT_FOUND, err.message || '电台不存在', 404);
    }
    if (err?.statusCode === 403) {
      return new AppError(ErrorCode.FORBIDDEN, err.message || '电台已停用', 403);
    }
    if (err?.statusCode === 400) {
      return badRequest(err);
    }
    return err;
  }

  // ---------------- 源 ----------------

  router.get('/api/v1/radio/sources', async () => {
    const m = await manager();
    return { sources: m.listSources(), stats: m.stats() };
  });

  router.post('/api/v1/radio/sources', async (req) => {
    const body = await readJsonBody(req);
    const m = await manager();
    try {
      return await m.addSource({
        url: body.url || '',
        name: body.name || '',
        text: body.text || '',
        kind: body.kind || '',
        timeout: Number(body.timeout) || 20000
      });
    } catch (err) {
      throw badRequest(err);
    }
  });

  router.delete('/api/v1/radio/sources/:id', async (req, _url, params) => {
    const m = await manager();
    try {
      return await m.removeSource(params.id);
    } catch (err) {
      throw badRequest(err);
    }
  });

  router.post('/api/v1/radio/sources/:id/probe', async (req, url, params) => {
    const m = await manager();
    const body = await readJsonBody(req).catch(() => ({}));
    try {
      return await m.probe({
        sourceId: params.id,
        force: body.force !== false,
        background: body.background === true,
        concurrency: Number(body.concurrency) || 8,
        timeout: Number(body.timeout) || 5000
      });
    } catch (err) {
      throw badRequest(err);
    }
  });

  // EPG 本期明确不支持；不能返回空数组或伪造节目单。
  router.get('/api/v1/radio/epg', async () => {
    const epg = new RadioEpgManager();
    return epg.fetchEpg();
  });

  // ---------------- 频道 ----------------

  router.get('/api/v1/radio/channels', async (req, url) => {
    const q = parseQuery(url);
    const m = await manager();
    return m.queryChannels({
      q: q.q || '',
      group: q.group || '',
      sourceId: q.sourceId || q.source || '',
      status: q.status || '',
      enabled: q.enabled || '',
      page: Number(q.page) || 1,
      pageSize: Number(q.pageSize) || 50
    });
  });

  router.get('/api/v1/radio/groups', async (req, url) => {
    const q = parseQuery(url);
    const m = await manager();
    return {
      groups: m.groups({
        q: q.q || '',
        sourceId: q.sourceId || q.source || '',
        enabled: q.enabled || ''
      })
    };
  });

  router.post('/api/v1/radio/channels', async (req) => {
    const body = await readJsonBody(req);
    const m = await manager();
    try {
      return await m.addChannel({
        name: body.name,
        url: body.url,
        group: body.group || '',
        logo: body.logo || ''
      });
    } catch (err) {
      throw badRequest(err);
    }
  });

  router.post('/api/v1/radio/channels/:id/enabled', async (req, _url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = await manager();
    try {
      return await m.setEnabled(params.id, body.enabled !== false, { by: 'admin' });
    } catch (err) {
      throw badRequest(err);
    }
  });

  router.delete('/api/v1/radio/channels/:id', async (_req, _url, params) => {
    const m = await manager();
    try {
      return await m.removeChannel(params.id);
    } catch (err) {
      throw badRequest(err);
    }
  });

  // ---------------- 探测 ----------------

  router.post('/api/v1/radio/probe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = await manager();
    try {
      return await m.probe({
        ids: Array.isArray(body.ids) ? body.ids : [],
        sourceId: body.sourceId || '',
        force: body.force === true,
        limit: Number(body.limit) || 0,
        concurrency: Number(body.concurrency) || 8,
        timeout: Number(body.timeout) || 5000,
        background: body.background === true,
        autoDisableAfter: body.autoDisableAfter
      });
    } catch (err) {
      throw badRequest(err);
    }
  });

  router.get('/api/v1/radio/probe/status', async () => {
    const m = await manager();
    return m.probeStatus();
  });

  // ---------------- 播放器出口 ----------------

  router.get('/api/v1/radio/list.m3u', async (req, url) => {
    const q = parseQuery(url);
    const m = await manager();
    const body = m.buildM3u({
      group: q.group || '',
      sourceId: q.sourceId || q.source || '',
      q: q.q || '',
      includeDisabled: q.all === '1' || q.includeDisabled === '1',
      via: q.via === 'play' ? 'play' : '',
      baseUrl: baseUrlOf(req, ctx.config),
      token: ctx.config?.token || ''
    });
    writeRaw(req, 200, body, M3U_TYPE, { 'cache-control': 'no-store' });
  });

  router.get('/api/v1/radio/list.txt', async (req, url) => {
    const q = parseQuery(url);
    const m = await manager();
    const body = m.buildTxt({
      group: q.group || '',
      sourceId: q.sourceId || q.source || '',
      q: q.q || '',
      includeDisabled: q.all === '1' || q.includeDisabled === '1',
      via: q.via === 'play' ? 'play' : '',
      baseUrl: baseUrlOf(req, ctx.config),
      token: ctx.config?.token || ''
    });
    writeRaw(req, 200, body, TXT_TYPE, { 'cache-control': 'no-store' });
  });

  router.get('/api/v1/radio/play/:id', async (req, _url, params) => {
    const q = parseQuery(_url);
    const m = await manager();
    let pick;
    try {
      pick = m.playStream(params.id, {
        index: q.s === undefined || q.s === '' ? -1 : Number(q.s)
      });
    } catch (err) {
      throw toAppError(err);
    }
    writeRaw(req, 302, '', 'text/plain; charset=utf-8', {
      location: pick.url,
      'cache-control': 'no-store'
    });
  });
}

/**
 * 直接写原始文本/跳转响应。
 *
 * 统一 API 包装在 src/server/app.js 里：路由返回后它还会按 JSON 信封再写一次。
 * 此时响应已经结束，再 writeHead 会抛 ERR_HTTP_HEADERS_SENT。这里在写完后把
 * 当前响应对象的写方法置空，让框架的兜底写入变成 no-op（每个请求只影响自己的 res）。
 * 若测试环境没有真实 res（handler 直接调用），返回描述对象供断言。
 */
function writeRaw(req, status, body, contentType, extraHeaders = {}) {
  const res = req?.res || req?.socket?._httpMessage;
  if (!res || typeof res.writeHead !== 'function') {
    return { __radioRaw: true, status, body, contentType, headers: extraHeaders };
  }
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': contentType,
    ...extraHeaders
  });
  if (req.method === 'HEAD') res.end();
  else res.end(body);

  res.writeHead = () => res;
  res.setHeader = () => res;
  res.end = () => res;
  return undefined;
}
