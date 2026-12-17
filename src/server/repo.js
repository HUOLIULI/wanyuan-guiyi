/** 源仓库 + AI 助手路由：/api/v1/repo/* 与 /api/v1/ai/*。 */
import { parseQuery, readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';

export function registerRepo(router, ctx) {
  const { repo, ai } = ctx;

  const needRepo = () => {
    if (!repo) throw new AppError(ErrorCode.UNSUPPORTED, '源仓库未启用（确认 config.repo 配置）', 400);
    return repo;
  };
  const needAi = () => {
    if (!ai) throw new AppError(ErrorCode.UNSUPPORTED, 'AI 助手未启用', 400);
    return ai;
  };

  // ---------- 仓库总览 ----------
  router.get('/api/v1/repo', async () => {
    const manager = needRepo();
    return { ...manager.stats(), upstreams: manager.listUpstreams(), ai: ctx.ai ? ctx.ai.status() : null };
  });

  // ---------- 上游清单 ----------
  router.get('/api/v1/repo/upstreams', async () => needRepo().listUpstreams());

  router.post('/api/v1/repo/upstreams', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url', 400);
    return needRepo().addUpstream(body);
  });

  router.post('/api/v1/repo/upstreams/:id', async (req, url, params) => {
    const body = await readJsonBody(req);
    return needRepo().updateUpstream(params.id, body);
  });

  router.delete('/api/v1/repo/upstreams/:id', async (req, url, params) => {
    const q = parseQuery(url);
    return needRepo().removeUpstream(params.id, { removeSources: q.removeSources === '1' });
  });

  // ---------- 同步（拉取 → 验证去重 → 探活 → 入库） ----------
  router.post('/api/v1/repo/sync', async (req) => {
    const body = await readJsonBody(req);
    const opts = {
      id: body.id,
      force: Boolean(body.force),
      deep: Boolean(body.deep),
      dryRun: Boolean(body.dryRun),
      keyword: body.keyword || '测试',
      concurrency: body.concurrency,
      repair: body.repair === undefined ? undefined : Boolean(body.repair)
    };
    if (body.background === true) return needRepo().startSync(opts);
    return needRepo().sync(opts);
  });

  router.get('/api/v1/repo/sync/status', async () => needRepo().syncStatus());

  // ---------- 候选与探活 ----------
  router.get('/api/v1/repo/candidates', async (req, url) => {
    const q = parseQuery(url);
    return needRepo().listCandidates({
      status: q.status,
      imported: q.imported === undefined ? undefined : q.imported === '1',
      cause: q.cause,
      upstreamId: q.upstream,
      limit: Number(q.limit) || 200
    });
  });

  router.post('/api/v1/repo/candidates/import-alive', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return needRepo().importAlive({ limit: Number(body.limit) || 200 });
  });

  router.post('/api/v1/repo/candidates/reprobe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const statuses = Array.isArray(body.statuses) && body.statuses.length ? body.statuses : ['timeout'];
    return needRepo().reprobeCandidates({
      statuses,
      limit: Number(body.limit) || 100,
      concurrency: Number(body.concurrency) || undefined,
      keyword: body.keyword || '测试'
    });
  });

  router.post('/api/v1/repo/candidates/prune', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const statuses = Array.isArray(body.statuses) && body.statuses.length ? body.statuses : ['dead'];
    return needRepo().pruneCandidates({ statuses, keepImported: body.keepImported !== false });
  });

  router.post('/api/v1/repo/candidates/:fp/import', async (req, url, params) =>
    needRepo().importCandidate(params.fp)
  );

  router.post('/api/v1/repo/candidates/:fp/repair', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return needRepo().repairCandidate(params.fp, {
      keyword: body.keyword || '测试',
      dryRun: Boolean(body.dryRun)
    });
  });

  router.post('/api/v1/repo/candidates/:fp/ignore', async (req, url, params) =>
    needRepo().ignoreCandidate(params.fp)
  );

  router.post('/api/v1/repo/probe', async (req) => {
    const body = await readJsonBody(req);
    return needRepo().probeAll({
      deep: Boolean(body.deep),
      keyword: body.keyword || '测试',
      concurrency: body.concurrency,
      repair: body.repair === undefined ? undefined : Boolean(body.repair)
    });
  });

  // ---------- AI 造源 / 修源 / 技能 ----------
  router.get('/api/v1/ai', async () => needAi().status());

  router.post('/api/v1/ai/make', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少站点 url', 400);
    return needAi().make({
      url: body.url,
      searchUrl: body.searchUrl || '',
      name: body.name || '',
      mediaType: body.mediaType || 'novel',
      keyword: body.keyword || '测试',
      register: body.register !== false,
      dryRun: Boolean(body.dryRun)
    });
  });

  router.post('/api/v1/ai/fix', async (req) => {
    const body = await readJsonBody(req);
    const id = body.id || body.sourceId;
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少源 id', 400);
    return needAi().fix({ id, keyword: body.keyword || '测试', dryRun: Boolean(body.dryRun) });
  });

  router.post('/api/v1/ai/fix-batch', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return needAi().fixBatch({
      board: body.board || '',
      engine: body.engine || '',
      ids: Array.isArray(body.ids) ? body.ids : null,
      limit: Number(body.limit) || 60,
      fixLimit: body.fixLimit === undefined ? 10 : Number(body.fixLimit),
      keyword: body.keyword || '测试',
      dryRun: Boolean(body.dryRun),
      concurrency: body.concurrency
    });
  });

  router.post('/api/v1/ai/diagnose', async (req) => {
    const body = await readJsonBody(req);
    const id = body.id || body.sourceId;
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少源 id', 400);
    return needAi().diagnose({ id, keyword: body.keyword || '测试' });
  });

  router.post('/api/v1/ai/self-check', async (req) => {
    const body = await readJsonBody(req);
    return needAi().selfCheck({
      mediaType: body.mediaType,
      engine: body.engine,
      keyword: body.keyword || '测试',
      triage: Boolean(body.triage),
      concurrency: body.concurrency
    });
  });

  // 源池 AI 分类：体检时由 health 内部调用同一套；这里给「只跑分类」和手动改判用。
  router.post('/api/v1/ai/classify', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return needAi().classifySources({
      ids: Array.isArray(body.ids) ? body.ids : null,
      limit: Number(body.limit) || 120,
      force: body.force === true,
      dryRun: body.dryRun === true,
      minConfidence: Number(body.minConfidence) || 0.65
    });
  });

  router.get('/api/v1/ai/skills', async (req, url) => {
    const q = parseQuery(url);
    return needAi().listSkills({ kind: q.kind, host: q.host, limit: Number(q.limit) || 100 });
  });

  router.post('/api/v1/ai/skills/distill', async () => needAi().distillSkills());
}
