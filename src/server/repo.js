/** 源仓库 + AI 助手路由：/api/v1/repo/* 与 /api/v1/ai/*。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseQuery, readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { aiSettings, chatJsonResult } from '../ai/provider.js';
import { loadHealth } from './health.js';

// 体检/访问统计的只读证据缓存（30s）。不是后台任务，只在候选列表请求时按需读取；
// 访问日志自身已有 30s 缓存，这里再挡一层 health.json 的重复解析。
const qualityEvidenceCache = new WeakMap();

async function loadQualityEvidence(ctx) {
  const now = Date.now();
  const hit = qualityEvidenceCache.get(ctx);
  if (hit && now - hit.at < 30_000) return hit.promise;
  const promise = (async () => {
    const [health, access] = await Promise.all([
      loadHealth(ctx).catch(() => null),
      ctx.accessLog?.sourceStats?.({ days: 7 }).catch(() => null) || Promise.resolve(null)
    ]);
    return { health, access };
  })();
  qualityEvidenceCache.set(ctx, { at: now, promise });
  return promise;
}

// 接口地址只接受带主机名的 http(s)，并提前拦住最常见的“填到 /chat/completions”错误。
function aiBaseUrl(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  let url = null;
  try { url = new URL(value); } catch { /* 下面统一报错 */ }
  if (!url || !url.host || !/^https?:$/.test(url.protocol)) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'baseUrl 必须是 http(s) 地址，例如 https://api.openai.com/v1', 400);
  }
  if (/\/chat\/completions$/i.test(url.pathname)) {
    throw new AppError(ErrorCode.BAD_REQUEST, 'baseUrl 只填到 /v1，不要带 /chat/completions', 400);
  }
  return value;
}

// 允许用户直接粘贴 “Bearer sk-...”，避免请求头出现两个 Bearer。
function aiApiKey(raw) {
  return String(raw || '').trim().replace(/^Bearer\s+/i, '');
}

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
      staging: Boolean(body.staging || body.stage),
      keyword: body.keyword || '测试',
      concurrency: body.concurrency,
      repair: body.repair === undefined ? undefined : Boolean(body.repair)
    };
    if (body.background === true) return needRepo().startSync(opts);
    const result = await needRepo().sync(opts);
    await ctx.audit?.record('repo.sync', {
      target: opts.id || 'all',
      result: result.error ? 'fail' : 'ok',
      detail: JSON.stringify({
        dryRun: opts.dryRun,
        staging: opts.staging,
        pulled: result.pulled,
        imported: result.imported,
        dead: result.dead,
        duplicated: result.duplicated
      })
    });
    return result;
  });

  router.get('/api/v1/repo/sync/status', async () => needRepo().syncStatus());

  // 只预览差异：dryRun 不导入，但会重新探活，返回 new/changed/wouldImport
  router.post('/api/v1/repo/sync/diff', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return needRepo().sync({
      id: body.id,
      force: Boolean(body.force),
      deep: Boolean(body.deep),
      dryRun: true,
      keyword: body.keyword || '测试',
      concurrency: body.concurrency,
      repair: false
    });
  });

  router.post('/api/v1/repo/sync/rollback', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = body.at ? await needRepo().rollbackSync(String(body.at)) : await needRepo().rollbackLastSync();
    await ctx.audit?.record('repo.rollback', {
      target: String(body.at || result?.at || 'last'),
      detail: JSON.stringify({ removed: Number(result?.removedSources) || 0, restored: Boolean(result?.restored) })
    });
    return result;
  });
  router.get('/api/v1/repo/journal', async () => needRepo().journal);

  // ---------- 暂存批次（预览后勾选入库） ----------
  router.get('/api/v1/repo/staging', async () => needRepo().stagingSummary());

  router.post('/api/v1/repo/staging/apply', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const fps = Array.isArray(body.fps) ? body.fps.filter(Boolean) : null;
    const result = await needRepo().applyStaging({ fps });
    await ctx.audit?.record('repo.staging.apply', {
      target: fps ? `${fps.length} selected` : 'all',
      detail: JSON.stringify({ applied: result.applied, failed: result.failed, skipped: result.skipped })
    });
    return result;
  });

  router.post('/api/v1/repo/staging/discard', async () => {
    const result = await needRepo().discardStaging();
    await ctx.audit?.record('repo.staging.discard', { detail: JSON.stringify({ discarded: result.discarded }) });
    return result;
  });

  // ---------- 候选与探活 ----------
  router.get('/api/v1/repo/candidates', async (req, url) => {
    const q = parseQuery(url);
    const evidence = await loadQualityEvidence(ctx);
    return needRepo().listCandidatesWithQuality({
      status: q.status,
      imported: q.imported === undefined ? undefined : q.imported === '1',
      cause: q.cause,
      upstreamId: q.upstream,
      limit: Number(q.limit) || 200
    }, evidence);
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

  router.post('/api/v1/repo/candidates/:fp/import', async (req, url, params) => {
    // api-degraded 的人工放行需要显式确认；普通状态的旧行为不变。
    const body = await readJsonBody(req).catch(() => ({}));
    return needRepo().importCandidate(params.fp, {
      manual: body?.manual === true,
      force: body?.force === true
    });
  });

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

  // 管理台直接改模型配置：只动 sources.json 的 ai 段，Key 留空表示保留原值。
  // 这样手机用户不用去翻服务目录，也不会把 Key 回显到页面。
  router.put('/api/v1/ai/config', async (req) => {
    const service = needAi();
    const body = (await readJsonBody(req)) || {};
    const file = path.join(ctx.configDir, 'sources.json');
    let full = {};
    try {
      full = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') throw new AppError(ErrorCode.BAD_REQUEST, `读取配置失败：${err.message}`, 500);
    }
    const current = aiSettings(ctx.config);
    const baseUrl = aiBaseUrl(body.baseUrl ?? current.baseUrl ?? '');
    const model = String(body.model ?? current.model ?? '').trim();
    const apiKey = typeof body.apiKey === 'string' ? aiApiKey(body.apiKey) : '';
    if (!model) throw new AppError(ErrorCode.BAD_REQUEST, 'model 不能为空', 400);
    const next = { ...(full.ai || {}), baseUrl, model, enabled: true };
    if (apiKey) next.apiKey = apiKey;
    full.ai = next;
    const tmp = `${file}.tmp-${process.pid}`;
    // 配置里有 Key，落盘只给当前用户读写；rename 会替换旧文件的权限。
    await fs.writeFile(tmp, `${JSON.stringify(full, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
    await fs.chmod(file, 0o600).catch(() => {});
    ctx.config.ai = { ...(ctx.config.ai || {}), ...next };
    if (service.config) service.config.ai = { ...(service.config.ai || {}), ...next };
    await service.load();
    await ctx.audit?.record('ai.config', {
      target: baseUrl,
      detail: JSON.stringify({ model, keyChanged: Boolean(apiKey) })
    });
    return { saved: true, ...service.status() };
  });

  // 测试连接只发一条最小 JSON 请求，不落盘、不把 Key 回显。
  router.post('/api/v1/ai/test', async (req) => {
    const body = (await readJsonBody(req)) || {};
    const current = aiSettings(ctx.config);
    const settings = {
      ...current,
      baseUrl: aiBaseUrl(body.baseUrl || current.baseUrl || ''),
      model: String(body.model || current.model || '').trim(),
      apiKey: aiApiKey(body.apiKey || current.apiKey || ''),
      enabled: true
    };
    if (!settings.apiKey) throw new AppError(ErrorCode.BAD_REQUEST, '还没填 API Key', 400);
    if (!settings.model) throw new AppError(ErrorCode.BAD_REQUEST, 'model 不能为空', 400);
    const probe = await chatJsonResult(
      [
        { role: 'system', content: '只输出 JSON，不要解释。' },
        { role: 'user', content: '返回 {"ok":true}' }
      ],
      { settings }
    );
    return {
      ok: Boolean(probe.data),
      model: settings.model,
      baseUrl: settings.baseUrl,
      ms: probe.ms,
      error: probe.error,
      message: probe.data ? '连接成功，模型能返回 JSON' : `连接失败：${probe.error}`
    };
  });

  router.post('/api/v1/ai/make', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少站点 url', 400);
    return needAi().make({
      url: body.url,
      searchUrl: body.searchUrl || '',
      name: body.name || '',
      mediaType: body.mediaType || 'novel',
      engine: body.engine || 'legado',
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
      concurrency: body.concurrency,
      deep: Boolean(body.deep)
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

  // 低置信度分类建议：默认不写源，等用户确认；确认后按手改处理。
  router.get('/api/v1/ai/classify/pending', async () => needAi().pending());

  router.post('/api/v1/ai/classify/pending/:id', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    if (body.action === 'dismiss') return needAi().dismissPending(params.id);
    if (body.action === 'apply') return needAi().confirmPending(params.id, body.category);
    throw new AppError(ErrorCode.BAD_REQUEST, '没说要干什么（action=apply 或 dismiss）', 400);
  });

  router.get('/api/v1/ai/queue', async (req, url) => {
    const q = parseQuery(url);
    return { ...needAi().queue.list({ status: q.status || '', limit: Number(q.limit) || 200 }), summary: needAi().queue.stats() };
  });

  router.post('/api/v1/ai/queue/process', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return needAi().processQueue({
      limit: Number(body.limit) || 10,
      keyword: body.keyword || '测试',
      dryRun: Boolean(body.dryRun)
    });
  });

  router.get('/api/v1/ai/builtin-skills', async () => needAi().listBuiltinSkills());

  router.get('/api/v1/ai/builtin-skills/:id', async (req, url, params) => {
    const item = needAi().builtinSkill(params.id);
    if (!item) throw new AppError(ErrorCode.NOT_FOUND, `内置技能不存在：${params.id}`, 404);
    return { item };
  });

  router.get('/api/v1/ai/skills', async (req, url) => {
    const q = parseQuery(url);
    return needAi().listSkills({ kind: q.kind, host: q.host, limit: Number(q.limit) || 100 });
  });

  router.post('/api/v1/ai/skills/distill', async () => needAi().distillSkills());
}
