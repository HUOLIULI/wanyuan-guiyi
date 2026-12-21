/** 内容查询接口：首页、分类、搜索、详情、目录、正文、播放。 */
import { parseQuery, readJsonBody } from '../http.js';
import { requireSource } from './shared.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { findFallback } from '../../core/play-fallback.js';
import { probePlayback } from '../../core/play-probe.js';

export function registerQueryRoutes(router, ctx) {
  const { gateway } = ctx;

  router.get('/api/v1/home', async (req, url) => {
    const q = parseQuery(url);
    return gateway.home(requireSource(q));
  });

  // 发现页：不指定源，由网关按口碑源聚一组书架；?refresh=1 强制重拉
  router.get('/api/v1/discover', async (req, url) => {
    const q = parseQuery(url);
    return gateway.discover({
      limit: Number(q.limit) || 14,
      page: Number(q.page || q.pg) || 1,
      refresh: String(q.refresh || '') === '1'
    });
  });

  router.get('/api/v1/category', async (req, url) => {
    const q = parseQuery(url);
    return gateway.category(requireSource(q), {
      classId: q.class || q.classId || q.t || '',
      page: Number(q.page || q.pg) || 1,
      extend: q.extend
    });
  });

  router.get('/api/v1/search', async (req, url) => {
    const q = parseQuery(url);
    const page = Number(q.page || q.pg) || 1;
    // 聚合搜索默认只搜纯净源。要看成人结果必须显式 channel=adult，且成人出口已开。
    const channel = String(q.channel || 'pure').toLowerCase();
    if (channel === 'adult') ctx.channels?.assertOpen('adult');
    // fast=1 或 budget=<毫秒>：给前端/老壳子的快首包，允许只返回部分源；
    // 不传时保持原来的全量预算，第三方集成不会突然少源。
    const fast = String(q.fast || '') === '1';
    const requestedBudget = Number(q.budget);
    const deadlineMs = fast
      ? Number(ctx.config?.searchFastDeadlineMs) || 6_500
      : Number.isFinite(requestedBudget) && requestedBudget > 0
        ? requestedBudget
        : undefined;
    return gateway.search({
      // 兼容 TVBox / 第三方常见的 q= 写法；内部与 T4 仍以 wd 为准。
      keyword: q.wd || q.q || q.keyword || '',
      page,
      mediaType: q.mediaType,
      engine: q.engine,
      channel,
      sources: q.source ? String(q.source).split(',') : undefined,
      // limit=0 返回全部；管理台/第三方默认 20 条，避免 200+ 条一次塞满页面
      limit: String(q.limit) === '0' ? 0 : Number(q.limit) || 20,
      concurrency: Number(q.concurrency) || undefined,
      deadlineMs
    });
  });

  router.get('/api/v1/detail', async (req, url) => {
    const q = parseQuery(url);
    return gateway.detail(requireSource(q), { id: q.id || q.url || '' });
  });

  router.get('/api/v1/toc', async (req, url) => {
    const q = parseQuery(url);
    return gateway.toc(requireSource(q), { id: q.id || q.url || '' });
  });

  router.get('/api/v1/content', async (req, url) => {
    const q = parseQuery(url);
    return gateway.content(requireSource(q), {
      id: q.id || q.chapterUrl || '',
      chapterUrl: q.chapterUrl || q.id || '',
      index: Number(q.index) || 0,
      title: q.title || ''
    });
  });

  router.get('/api/v1/play', async (req, url) => {
    const q = parseQuery(url);
    return gateway.play(requireSource(q), { id: q.id || q.url || '', flag: q.flag || '' });
  });

  // 当前源播放失败时，按标题到其他纯净源再取一次直链；verify=1 会真的探字节
  router.post('/api/v1/play/fallback', async (req) => {
    const body = await readJsonBody(req);
    const result = await findFallback(gateway, {
      source: body.source || '',
      id: body.id || '',
      title: body.title || '',
      mediaType: body.mediaType || 'video',
      limit: Number(body.limit) || 6,
      verify: body.verify ? (content) => probePlayback(content, { timeout: 8000 }) : null
    });
    if (!result.ok) throw new AppError(ErrorCode.NOT_FOUND, result.error || '没有可用的备用播放源', 404);
    return result;
  });
}


