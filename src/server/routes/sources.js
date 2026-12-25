/** 源管理相关接口：清单、分类视角、导入、批量、单源运维。 */
import { parseQuery, readJsonBody, attachStable } from '../http.js';
import path from 'node:path';
import { hostLabel } from '../../core/http.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { boardOf, safeLocalSourceFile } from '../../core/registry.js';
import { CATEGORIES, categoryLabel, categoryShort, categoryOf, packLabel } from '../../core/taxonomy.js';
import { importFromUrl } from '../../core/importer.js';
import { preview as previewIntake, commit as commitIntake } from '../../core/intake.js';
import { PreviewPlanStore } from '../../core/intake/plan-store.js';
import { loadHealth, healthStamp, diagSource, recordHealthProbe, probeVerdict } from '../health.js';
import { ctxId, registryId } from '../cache-key.js';
import { pMap, prepareEntry } from '../../repo/probe.js';
import { identityOf } from '../../repo/identity.js';
import { bulkPatch } from '../bulk.js';
import { loginPageOf } from '../pool.js';
import { templateCards, buildFromTemplate, parseSeedList, expandSeedList, exportSeedList, normalizeUrl, SeedError } from '../../core/seed-list.js';
import { fetchText } from '../../core/safe-fetch.js';
import { repairContent, repairToc, rollbackRepair } from '../../repair/toc.js';
import { t4KeyOf } from '../t4.js';
import { qualityLabel, qualityOf } from '../../core/quality.js';
import { CredentialStore, canUseCredentials, canUseHeaderCredentials } from '../../core/credentials.js';
import { mergeHeaders } from '../../core/headers.js';
import { headerWithCookie, headerWithCustom, headersFromInput, passwordLogin, stableDeviceId, supportsPasswordLogin, tokenLogin } from '../../adapters/legado/login.js';

/** 分类字典的 id 列表，报错时直接告诉调用方能填什么。 */
const CATEGORY_IDS = CATEGORIES.map((c) => c.id);

const SOURCES_CACHE = new Map();

export function registerSourceRoutes(router, ctx) {
  const { registry, gateway, config, logger } = ctx;
  // 预览快照默认只在内存里活 15 分钟；配置了 configDir 时额外落 config/intake-plans.json，
  // 进程重启后未过期的 planId 仍可提交。不传 file 时保持纯内存（旧调用方/单测）。
  const previewPlans = new PreviewPlanStore({
    file: ctx.configDir ? path.join(ctx.configDir, 'intake-plans.json') : '',
    logger: ctx.logger || null
  });

  // 单条和批量翻页探测共用：探测成功才落 paging，失败不写，交给调用方决定是否记 pagingTried。
  async function savePaging(entry, result) {
    if (!result.strategy) return false;
    registry.patch(entry.id, {
      paging: { id: result.strategy, nth: result.nth, next: result.nextUrl, at: Date.now() }
    });
    await gateway.invalidate(entry.id);
    return true;
  }

  router.get('/api/v1/sources', async (req, url) => {
    const q = parseQuery(url);
    const health = q.detail === '1' || q.health === '1' ? null : await loadHealth(ctx).catch(() => ({ sources: {} }));
    const healthRows = health?.sources || {};
    if (q.detail === '1' || q.health === '1') {
      return gateway.sources({ mediaType: q.mediaType, engine: q.engine, group: q.group, board: q.board }, { detail: true });
    }
    // 管理台默认看全部（含成人），壳子/外部调用默认纯净：不带 channel 就是纯净
    const channel = String(q.channel || 'all').toLowerCase();
    // 源清单是大表（300+ 行、140KB）：rev/体检/筛选不变时直接复用同一份数组。
    const key = [ctxId(ctx), registryId(registry), registry.revision || 0, await healthStamp(ctx), q.mediaType || '', q.engine || '', q.group || '', q.board || '', channel].join('|');
    const cached = SOURCES_CACHE.get(key);
    if (cached) return cached;
    const items = registry.list({ mediaType: q.mediaType, engine: q.engine, group: q.group, board: q.board, channel }).map((e) => {
      // qualityOf 每次都要看体检行，不能一个字段算两遍。
      const quality = qualityOf(e, healthRows[e.id]);
      return {
        id: e.id,
        name: e.name,
        engine: e.engine,
        board: boardOf(e.engine),
        mediaType: e.mediaType,
        // 一级分类（字典 id + 显示名）：前端不再自己猜，分类口径只有 taxonomy 一份
        group: e.group || '',
        groupLabel: categoryLabel(e.group),
        groupShort: categoryShort(e.group),
        userGroup: e.userGroup || '',
        pack: e.pack || '',
        // 出口归属：管理台据此把源分到「纯净 / 成人」两个页签
        channel: e.channel || 'pure',
        module: e.module || '',
        enabled: e.enabled !== false,
        quality,
        qualityLabel: qualityLabel(quality),
        t4Key: t4KeyOf(e.id),
        origin: e.origin || '',
        paging: e.paging?.id || '',
        // 修过的源要能被前端认出来，才给得出「回滚」按钮
        repairedAt: e.repaired?.at || '',
        // 板块内每行都写一遍引擎名是废话（Legado 页签下 183 行全写 legado），
        // 换成站点域名：同一个站有多个源时一眼能看出来，排查也方便
        host: hostOf(e)
      };
    });
    // 141KB 清单同样走稳定信封，缓存命中时不再重复序列化。
    attachStable(items);
    if (SOURCES_CACHE.size >= 16) SOURCES_CACHE.delete(SOURCES_CACHE.keys().next().value);
    SOURCES_CACHE.set(key, items);
    return items;
  });

  // 分类视角的汇总：首页/工具栏的筛选按钮只用这一份数据，不额外拉全表
  router.get('/api/v1/sources/facets', async (req, url) => {
    const channel = String(parseQuery(url).channel || 'all').toLowerCase();
    const list = registry
      .list({ channel })
      .filter((e) => e.enabled !== false);
    const count = (id) => list.filter((e) => (e.group || '') === id).length;
    const packCount = {};
    for (const e of list) {
      const key = e.pack || 'repo';
      packCount[key] = (packCount[key] || 0) + 1;
    }
    return {
      total: list.length,
      categories: CATEGORIES.map((c) => ({ ...c, count: count(c.id) })).filter((c) => c.count > 0),
      // 完整字典：批量改分类要能选到当前一条都没有的分类，不能只给「非空的那几个」
      dictionary: CATEGORIES.map((c) => ({ id: c.id, label: c.label, short: c.short })),
      // 二级筛选：分类之下再按来源包收窄，页面不用自己聚合
      packs: Object.entries(packCount)
        .map(([id, n]) => ({ id, label: packLabel(id), count: n }))
        .sort((a, b) => b.count - a.count),
      unclassified: list.filter((e) => !categoryOf(e.group)).length
    };
  });

  router.get('/api/v1/sources/:id', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    return {
      id: entry.id,
      name: entry.name,
      engine: entry.engine,
      mediaType: entry.mediaType,
      group: entry.group || '',
      groupLabel: categoryLabel(entry.group),
      userGroup: entry.userGroup || '',
      pack: entry.pack || '',
      channel: entry.channel || 'pure',
      module: entry.module || '',
      enabled: entry.enabled !== false,
      t4Key: t4KeyOf(entry.id),
      origin: entry.origin || ''
    };
  });

  // 干跑：只识别、不入库。管理台「先看一眼」用它，批量导入前先审查
  router.post('/api/v1/sources/preview', async (req) => {
    const body = await readJsonBody(req);
    if (body.payload === undefined && !body.urls && !body.text) {
      throw new AppError(ErrorCode.BAD_REQUEST, '需要 payload / urls / text 之一', 400);
    }
    // 等磁盘快照加载完，避免重启后立刻预览/提交时漏掉历史 planId。
    await previewPlans.ready;
    const plan = await previewIntake({
      registry,
      payload: body.payload,
      urls: body.urls,
      text: body.text,
      origin: body.origin || 'preview'
    });
    const saved = previewPlans.put({ items: plan.items, summary: plan.summary, errors: plan.errors });
    // 响应前确保快照已落盘；写盘失败只记日志，不影响本次预览结果（内存里仍可提交）。
    await previewPlans.flush().catch(() => {});

    // 制源预览同时进 repo 候选表（与上游同步共用指纹/晋级语义）。
    // 仓库未启用或落库异常都不能让已经成功的预览变成 500：错误显式放进 candidates.error。
    let candidates = null;
    if (ctx.repo?.recordIntakePreview) {
      try {
        candidates = await ctx.repo.recordIntakePreview({ planId: saved.id, items: plan.items });
      } catch (err) {
        ctx.logger?.warn?.('制源候选落库失败', { planId: saved.id, err: err.message });
        candidates = { error: err.message };
      }
    }

    return {
      planId: saved.id,
      expiresAt: saved.expiresAt,
      summary: plan.summary,
      items: plan.items.map(({ entry, ...rest }) => rest),
      errors: plan.errors,
      candidates
    };
  });

  // 批量入库：优先用 planId 取回预览快照；旧客户端仍可直接传 payload/urls/text
  router.post('/api/v1/sources/batch', async (req) => {
    const body = await readJsonBody(req);
    const planId = String(body.planId || '').trim();
    const hasInput = body.payload !== undefined || body.urls || body.text;
    if (!planId && !hasInput) {
      throw new AppError(ErrorCode.BAD_REQUEST, '需要 planId 或 payload / urls / text 之一', 400);
    }

    let plan;
    let cards;
    if (planId) {
      const saved = previewPlans.get(planId);
      if (!saved) {
        throw new AppError(ErrorCode.BAD_REQUEST, '预览已过期或不存在，请重新预览后再入库', 410);
      }
      const selected = Array.isArray(body.selectedIds) ? new Set(body.selectedIds.map(String)) : null;
      if (selected && selected.size === 0) {
        throw new AppError(ErrorCode.BAD_REQUEST, '至少选择一条要入库的源', 400);
      }
      const picked = selected ? saved.items.filter((item) => selected.has(item.id)) : saved.items;
      if (!picked.length) {
        throw new AppError(ErrorCode.BAD_REQUEST, '选中的源不在本次预览结果里，请重新预览', 400);
      }
      plan = { items: picked, summary: saved.summary, errors: saved.errors };
      cards = picked.map(({ entry, ...rest }) => rest);
    } else {
      plan = await previewIntake({
        registry,
        payload: body.payload,
        urls: body.urls,
        text: body.text,
        origin: body.origin || 'batch'
      });
      cards = plan.items.map(({ entry, ...rest }) => rest);
    }

    if (body.dryRun) {
      return { dryRun: true, summary: plan.summary, items: cards, errors: plan.errors };
    }
    const result = await commitIntake(plan.items, {
      registry,
      gateway,
      // 传了 selectedIds 就只入库选中的；skip 仍保留给旧调用方
      skip: Array.isArray(body.skip) ? body.skip : [],
      probe: body.probe === true,
      probeTimeout: Number(body.probeTimeout) || 8000,
      dropDead: body.dropDead === true
    });

    // 用 planId 入库成功：按最终注册源的指纹回写候选 imported/sourceId。
    // 被 dropDead 真删的源不在 result.sources 之外，这里再用 droppedIds 排除一次。
    if (planId && ctx.repo?.markIntakeImported) {
      const dropped = new Set(result.probe?.droppedIds || []);
      const rows = (result.sources || [])
        .filter((s) => s?.id && !dropped.has(s.id))
        .map((s) => {
          let fp = '';
          const registered = registry.get(s.id);
          if (registered) {
            try {
              fp = identityOf(prepareEntry(registered)).fp;
            } catch {
              fp = '';
            }
          }
          return { fp, sourceId: s.id, cardId: s.id };
        });
      try {
        await ctx.repo.markIntakeImported(planId, rows);
      } catch (err) {
        // 源已经入库，候选回写失败只影响仓库状态，不能让整批结果变成失败。
        ctx.logger?.warn?.('制源候选入库回写失败', { planId, err: err.message });
      }
    }

    // 成功入库后作废计划并落盘；失败时保留，用户可修完再点一次，不必重新预览。
    if (planId) {
      previewPlans.delete(planId);
      await previewPlans.flush().catch(() => {});
    }
    return { ...result, summary: plan.summary, items: cards, errors: plan.errors };
  });

  // —— 种子清单：内置模板 + 一键导入一批 ——
  // 模板只描述「形态」（苹果CMS / TVBox / Legado / m3u …），不含任何具体第三方站点地址。

  /** 清单来源三选一：text 原文 / list 已解析对象 / url 清单地址。 */
  async function seedsFrom(body) {
    if (body.list && typeof body.list === 'object') return body.list;
    if (body.url) {
      const target = normalizeUrl(body.url);
      if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '清单地址不是合法的 http(s) 地址', 400);
      let res;
      try {
        res = await fetchText(target, {
          timeout: Math.min(Math.max(Number(body.timeout) || 10_000, 1_000), 20_000),
          maxBytes: 512 * 1024
        });
      } catch (err) {
        // 拉清单失败要说清是上游问题还是地址被安全出口拦了，别糊成 500。
        throw new AppError(ErrorCode.UPSTREAM_HTTP, `清单拉取失败：${err.message}`, 502);
      }
      return { ...parseSeedList(res.text), source: res.url };
    }
    return parseSeedList(body.text || '');
  }

  function seedFail(err) {
    if (err instanceof SeedError) return new AppError(ErrorCode.BAD_REQUEST, err.message, 400);
    return err;
  }

  router.get('/api/v1/seeds/templates', () => ({ templates: templateCards() }));

  // 展开：只算地址，不入库。前端「生成地址」与「清单预检」都用它。
  router.post('/api/v1/seeds/expand', async (req) => {
    const body = await readJsonBody(req);
    if (body.template) {
      try {
        const built = buildFromTemplate(body.template, body.params || {});
        return { template: built.template, urls: built.urls || [], text: built.text || '' };
      } catch (err) {
        throw seedFail(err);
      }
    }
    try {
      const list = await seedsFrom(body);
      const out = expandSeedList(list);
      return { name: list.name || '', source: list.source || '', ...out };
    } catch (err) {
      throw seedFail(err);
    }
  });

  // 一键导入一批：默认 dryRun（只预览），传 dryRun:false 才真入库。
  router.post('/api/v1/seeds/import', async (req) => {
    const body = await readJsonBody(req);
    let list;
    try {
      list = await seedsFrom(body);
    } catch (err) {
      throw seedFail(err);
    }
    const expanded = expandSeedList(list);
    if (!expanded.text) {
      return {
        dryRun: body.dryRun !== false,
        expanded: expanded.summary,
        duplicates: expanded.duplicates,
        errors: expanded.errors,
        summary: { total: 0, duplicates: 0, failed: expanded.errors.length },
        items: []
      };
    }
    const plan = await previewIntake({ registry, text: expanded.text, origin: 'seeds' });
    const cards = plan.items.map(({ entry, ...rest }) => rest);
    if (body.dryRun !== false) {
      return {
        dryRun: true,
        planId: '',
        expanded: expanded.summary,
        duplicates: expanded.duplicates,
        errors: [...expanded.errors, ...(plan.errors || [])],
        summary: plan.summary,
        items: cards
      };
    }
    const result = await commitIntake(plan.items, {
      registry,
      gateway,
      probe: body.probe === true,
      probeTimeout: Number(body.probeTimeout) || 8000,
      dropDead: body.dropDead === true
    });
    ctx.logger?.info?.('种子清单一键导入', {
      expanded: expanded.summary.expanded,
      added: result.count,
      duplicated: result.duplicated
    });
    return {
      dryRun: false,
      expanded: expanded.summary,
      duplicates: expanded.duplicates,
      errors: [...expanded.errors, ...(plan.errors || [])],
      summary: plan.summary,
      items: cards,
      ...result
    };
  });

  // 导出：把当前源池（可按 id / 分组 / 引擎 / 载体筛）导成可再导入的清单。
  router.post('/api/v1/seeds/export', async (req) => {
    const body = await readJsonBody(req);
    const ids = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
    const rows = registry
      .list({ group: body.group || undefined, engine: body.engine || undefined, board: body.board || undefined })
      .filter((e) => !ids || ids.has(e.id))
      .map((e) => ({
        id: e.id,
        name: e.name,
        fromUrl: e.fromUrl || e.raw?.api || e.raw?.bookSourceUrl || e.url || '',
        engine: e.engine
      }));
    const list = exportSeedList(rows, { name: body.name || '万源归一 源清单' });
    return { count: list.items.length, scanned: rows.length, list };
  });

  // 拉一份清单文本（先看再导入）：给「从地址导入清单」用。
  router.post('/api/v1/seeds/fetch', async (req) => {
    const body = await readJsonBody(req);
    const target = normalizeUrl(body.url);
    if (!target) throw new AppError(ErrorCode.BAD_REQUEST, '清单地址不是合法的 http(s) 地址', 400);
    let res;
    try {
      res = await fetchText(target, {
        timeout: Math.min(Math.max(Number(body.timeout) || 10_000, 1_000), 20_000),
        maxBytes: 512 * 1024
      });
    } catch (err) {
      throw new AppError(ErrorCode.UPSTREAM_HTTP, `清单拉取失败：${err.message}`, 502);
    }
    let preview = null;
    try {
      preview = expandSeedList(parseSeedList(res.text)).summary;
    } catch (err) {
      preview = { total: 0, expanded: 0, duplicates: 0, errors: 1, parseError: err.message };
    }
    return {
      url: res.url,
      status: res.status,
      contentType: res.contentType || '',
      bytes: res.buffer?.length || 0,
      preview,
      text: String(res.text || '').slice(0, 64 * 1024)
    };
  });

  // 批量改分类 / 批量启停：分类只认字典，规则与单条 PATCH 一致
  router.post('/api/v1/sources/bulk', async (req) => {
    const body = await readJsonBody(req);
    return bulkPatch(registry, { ids: body.ids, patch: body.patch || { group: body.group, enabled: body.enabled } });
  });

  router.post('/api/v1/sources', async (req) => {
    const body = await readJsonBody(req);

    // 1) 直接给 JSON 载荷（书源数组 / TVBox 配置 / 单条书源）
    if (body.payload !== undefined) {
      const added = await registry.importPayload(body.payload, {
        origin: body.origin || 'api',
        dedupe: body.dedupe !== false
      });
      for (const item of added) gateway.invalidate(item.id);
      return summarize(added);
    }

    // 2) 给远程地址：JSON / XML 走 importPayload，js/py 直接登记为对应引擎
    if (body.url) {
      const r = await importFromUrl({
        registry,
        gateway,
        catvod: ctx.catvod || null,
        url: body.url,
        name: body.name,
        headers: body.headers,
        timeout: body.timeout,
        dedupe: body.dedupe !== false,
        origin: body.url,
        // 自建配置常见在局域网里（NAS / 本机 127.0.0.1:port），allowPrivate 必须透传，
        // 否则「导入本机 TVBox 配置」会被 SSRF 闸门拦成 403；默认仍拦截内网。
        allowPrivate: ctx.config?.allowPrivate === true || ctx.config?.server?.allowPrivate === true
      });
      // summarize 只数源，猫源不是一个源：把 kind / 实例 id 一并带出去，
      // 否则前端只看到「导入 0 条」，以为失败了
      return {
        ...summarize(r.sources),
        kind: r.kind || null,
        catvodHost: r.catvodHost || null,
        catvodSites: r.catvodSites || 0
      };
    }

    // 3) 本地文件
    if (body.file) {
      const file = await safeLocalSourceFile(body.file);
      const entry = await registry.register({
        id: body.id,
        name: body.name,
        engine: body.engine,
        mediaType: body.mediaType,
        group: body.group,
        file
      });
      gateway.invalidate(entry.id);
      return summarize([entry]);
    }

    // 4) 裸源码
    if (body.raw !== undefined) {
      const entry = await registry.register({
        id: body.id,
        name: body.name,
        engine: body.engine,
        mediaType: body.mediaType,
        group: body.group,
        raw: body.raw
      });
      gateway.invalidate(entry.id);
      return summarize([entry]);
    }

    throw new AppError(ErrorCode.BAD_REQUEST, '需要 payload / url / file / raw 之一', 400);
  });

  /** 源登录：凭证加密存本机，登录成功把 qttoken 写回源头，之后启动自动带 Cookie。 */
  router.get('/api/v1/sources/:id/credentials', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    if (!canUseHeaderCredentials(entry.engine)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `这个引擎不支持请求头凭证：${entry.engine}`, 400);
    }
    const store = CredentialStore.for(config.configDir);
    return {
      id: entry.id,
      name: entry.name,
      engine: entry.engine,
      loginReady: Boolean(entry.raw && entry.raw.loginUrl),
      loginPage: loginPageOf(entry),
      passwordLogin: Boolean(entry.raw && supportsPasswordLogin(entry.raw)),
      hasCookie: Boolean(entry.raw && /qttoken=/i.test(String(entry.raw.header || ''))),
      credential: store.meta(entry.id)
    };
  });

  router.put('/api/v1/sources/:id/credentials', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    const body = await readJsonBody(req);
    const store = CredentialStore.for(config.configDir);
    const old = store.get(entry.id) || {};
    const deviceId = old.deviceId || stableDeviceId(entry.id);

    // 请求头凭证所有支持 headers 的引擎都能用；邮箱密码登录仍然只服务 Legado，
    // 因为只有它有统一的 login_api / qttoken 换票流程。
    // 第一次保存时留一份原头：清除凭证要能回到用户原来的 UA/Referer，
    // 不能只把 Cookie 删掉、把源里自带的头一起弄丢。
    const custom = body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)
      ? body.headers
      : headersFromInput(body.cookie || '');
    if (custom && Object.keys(custom).length) {
      if (!canUseHeaderCredentials(entry.engine)) {
        throw new AppError(ErrorCode.BAD_REQUEST, `这个引擎不支持请求头凭证：${entry.engine}`, 400);
      }
      const baseHeader = old.baseHeader && typeof old.baseHeader === 'object'
        ? old.baseHeader
        : mergeHeaders(entry.raw?.header, entry.headers);
      const merged = mergeHeaders(entry.headers, custom);
      const patch = { headers: merged };
      // Legado 还把 header 写回 raw，保证导出的书源也带着登录态；
      // 其他引擎只补运行时 headers，不篡改用户原始规则。
      if (canUseCredentials(entry.engine)) {
        patch.raw = { ...entry.raw, header: headerWithCustom(entry.raw.header, custom) };
      }
      store.set(entry.id, {
        headers: custom,
        baseHeader,
        deviceId,
        lastLoginAt: Date.now(),
        lastError: ''
      });
      registry.patch(entry.id, patch);
      await registry.save();
      gateway.invalidate(entry.id);
      return { ok: true, custom: true, message: '凭证已保存，后续请求会自动带上', credential: store.meta(entry.id) };
    }

    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    const key = String(body.key || '').trim();
    if (!canUseCredentials(entry.engine)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `这个引擎只支持请求头凭证，请粘贴 Cookie / Authorization`, 400);
    }
    if (!entry.raw?.loginUrl || !supportsPasswordLogin(entry.raw)) {
      throw new AppError(ErrorCode.BAD_REQUEST, '这条源不是标准邮箱密码登录，请改用 Cookie / 请求头方式', 400);
    }
    if (!key && (!email || !password)) {
      throw new AppError(ErrorCode.BAD_REQUEST, '请填写邮箱和密码，或粘贴 Cookie', 400);
    }
    store.set(entry.id, {
      email: email || old.email,
      password: password || old.password,
      token: key || undefined,
      deviceId,
      lastError: ''
    });
    try {
      const result = key
        ? await tokenLogin(entry.raw, { key, deviceId })
        : await passwordLogin(entry.raw, { email, password, deviceId });
      const raw = { ...entry.raw, header: headerWithCookie(entry.raw.header, result.key, deviceId) };
      registry.patch(entry.id, { raw });
      await registry.save();
      gateway.invalidate(entry.id);
      store.set(entry.id, { token: result.key, deviceId, lastLoginAt: Date.now(), lastError: '' });
      return {
        ok: true,
        host: result.host,
        email: result.user?.email || email,
        nickname: result.user?.nickname || '',
        credential: store.meta(entry.id)
      };
    } catch (err) {
      store.set(entry.id, { lastError: err.message });
      return { ok: false, saved: true, message: err.message, credential: store.meta(entry.id) };
    }
  });

  router.delete('/api/v1/sources/:id/credentials', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    const store = CredentialStore.for(config.configDir);
    const old = store.get(entry.id);

    // 清除凭证必须同时把头改回去：只删凭证文件的话，源头里已经写进去的
    // Cookie 还会继续跟着每个请求走，界面上显示“未登录”但实际仍然带着旧身份。
    if (old && (old.baseHeader || old.headers)) {
      const patch = {};
      let restored = null;
      if (old.baseHeader && typeof old.baseHeader === 'object') {
        restored = old.baseHeader;
      } else {
        restored = mergeHeaders(entry.raw?.header, entry.headers);
        for (const name of Object.keys(old.headers || {})) {
          delete restored[name];
          if (/^cookie$/i.test(name)) delete restored.Cookie;
        }
      }
      patch.headers = restored;
      // Legado 的登录态写在 raw.header 里，必须一起回滚；其他引擎只回滚运行时 headers。
      if (canUseCredentials(entry.engine)) {
        patch.raw = { ...entry.raw, header: JSON.stringify(restored || {}) };
      }
      registry.patch(entry.id, patch);
      await registry.save();
      gateway.invalidate(entry.id);
    }

    store.remove(entry.id);
    return { ok: true };
  });

  router.patch('/api/v1/sources/:id', async (req, url, params) => {
    const body = await readJsonBody(req);
    // name 与 enabled 一起改：批量导入的源常拿域名当名字，壳子里列出来一排 xxx.com，
    // 改成人能看懂的名字（「鸭鸭资源站」）只影响展示，不动 id 和缓存键
    const fields = {};
    if (typeof body.name === 'string' && body.name.trim()) fields.name = body.name.trim().slice(0, 40);
    if ('group' in body) {
      const g = String(body.group || '').trim();
      // 分类只认字典：手改成「玄幻」这种自由文本，下次整理又得重来
      if (g && !categoryOf(g)) {
        throw new AppError(
          ErrorCode.BAD_REQUEST,
          `分类不在字典里：${g}（可选 ${CATEGORY_IDS.join(' / ')}）`,
          400
        );
      }
      fields.group = g;
      fields.groupSource = g ? 'manual' : 'auto';
      fields.aiClass = undefined;
    }
    // enabled 不再混进 patch：启停必须经过统一状态模型，写 reason/by/at；
    // 手动启用同时清掉旧的 quarantined 标记（隔离放行的唯一人工入口）。
    let entry = null;
    if ('enabled' in body) {
      entry = registry.setEnabled(params.id, body.enabled !== false, {
        by: 'admin',
        reason: body.enabled !== false ? '' : 'manual',
        clearQuarantine: body.enabled !== false
      });
    }
    if (Object.keys(fields).length) entry = registry.patch(params.id, fields);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    await gateway.invalidate(entry.id);
    // 手动启用同样是对巡检停用的否决；清名单只能由 Patrol 做，这里只下指令。
    if (entry.enabled !== false) await ctx.patrol?.clearDisabledByPatrol?.(entry.id);
    return {
      id: entry.id,
      name: entry.name,
      enabled: entry.enabled !== false,
      group: entry.group || '',
      groupLabel: categoryLabel(entry.group),
      userGroup: entry.userGroup || ''
    };
  });

  /**
   * 确定性修目录：试常见容器 → 抓第一章正文验真 → 写回规则 → 复核章数。
   * 与 /api/v1/ai/fix（大模型出补丁）分工：能靠结构试出来的先试结构，省钱也更快。
   * 请求体可选 { dryRun: true }，只探测不落盘。
   */
  router.post('/api/v1/sources/:id/repair-toc', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    if (entry.engine !== 'legado') {
      throw new AppError(ErrorCode.BAD_REQUEST, '只对 Legado 类源生效', 400);
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const result = await repairToc(ctx, entry, { dryRun: Boolean(body?.dryRun) });
    return result;
  });

  /**
   * 确定性修正文：试常见正文容器 → 写回 ruleContent.content → 用真实 content 调用复核。
   * 与目录修复共用快照和回滚：改坏了能退回原规则。
   */
  router.post('/api/v1/sources/:id/repair-content', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    if (entry.engine !== 'legado') {
      throw new AppError(ErrorCode.BAD_REQUEST, '只对 Legado 类源生效', 400);
    }
    const body = await readJsonBody(req).catch(() => ({}));
    return repairContent(ctx, entry, { dryRun: Boolean(body?.dryRun) });
  });

  /** 回滚上一次修复（repaired.backup 里存的旧规则）。 */
  router.post('/api/v1/sources/:id/rollback', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    return rollbackRepair(ctx, entry);
  });

  /**
   * 改单个源的规则并立刻回测。
   *
   * 修源这件事不能只停在「AI 说已经改好了」：规则要真的落到源上（落盘 + 清缓存），
   * 改完马上跑一遍五步诊断，把 home/search/category/paging/detail/content 的真实结果
   * 一起返回。管理台的「修源」按钮和 AI 助手都走这里，改没改好看 steps，不看嘴。
   *
   * 请求：{ "rules": { "ruleToc.chapterList": "dl dd a", "ruleBookInfo.intro": null } }
   * 值为 null 表示删掉该字段（回到源的默认写法）。
   */
  router.post('/api/v1/sources/:id/rules', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    if (entry.origin && entry.origin.startsWith('config/sources.json')) {
      throw new AppError(ErrorCode.BAD_REQUEST, '这个源写在 config/sources.json 里，请直接改文件', 400);
    }
    const body = await readJsonBody(req);
    const rules = body?.rules && typeof body.rules === 'object' ? body.rules : null;
    if (!rules || !Object.keys(rules).length) {
      throw new AppError(ErrorCode.BAD_REQUEST, '缺少 rules，形如 {"ruleToc.chapterList":"dl dd a"}', 400);
    }
    const raw = JSON.parse(JSON.stringify(entry.raw || {}));
    const applied = [];
    const rejected = [];
    for (const key of Object.keys(rules)) {
      const segs = String(key).split('.').filter(Boolean);
      if (segs.length < 2 || segs.some((s) => s === '__proto__' || s === 'constructor' || s === 'prototype')) {
        rejected.push(key);
        continue;
      }
      let cur = raw;
      for (const seg of segs.slice(0, -1)) {
        if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = {};
        cur = cur[seg];
      }
      const last = segs[segs.length - 1];
      if (rules[key] === null) delete cur[last];
      else cur[last] = String(rules[key]);
      applied.push(key);
    }
    if (!applied.length) {
      throw new AppError(ErrorCode.BAD_REQUEST, `规则路径不合法：${rejected.join(', ')}`, 400);
    }
    registry.patch(params.id, {
      raw,
      repaired: { at: new Date().toISOString(), fields: applied }
    });
    await registry.save().catch(() => {});
    await gateway.invalidate(params.id);
    const probe = await diagSource(ctx, registry.get(params.id)).catch((err) => ({ steps: [{ name: 'diag', ok: false, summary: err.message }] }));
    const steps = probe.steps || [];
    const tocStep = steps.find((s) => s.name === 'detail');
    const contentStep = steps.find((s) => s.name === 'content');
    return {
      id: entry.id,
      applied,
      rejected,
      steps,
      // 目录与正文都过才算这个源真的修好了；只剩「细则层」问题时也如实返回 false
      fixed: Boolean(tocStep?.ok && contentStep?.ok)
    };
  });

  // 翻页探测：这个源的第二页到底该怎么写，试出来就记到源上（source.paging），
  // 以后 category 直接按它拼地址，不再靠猜
  router.post('/api/v1/sources/:id/probe-paging', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    const body = await readJsonBody(req).catch(() => ({}));
    const rt = await gateway.runtime(entry.id);
    if (typeof rt.adapter.probePaging !== 'function') {
      throw new AppError(ErrorCode.BAD_REQUEST, '这个引擎不支持翻页探测', 400);
    }
    let classId = body.classId;
    if (classId === undefined) {
      const home = await gateway.home(entry.id);
      classId = home.classes?.[0]?.id;
    }
    const result = await rt.adapter.probePaging(classId);
    const saved = await savePaging(entry, result);
    return { id: entry.id, name: entry.name, ...result, saved };
  });

  // 批量：默认挑体检里「翻页重复 / 二页空」的源，试出来就落盘
  router.post('/api/v1/sources/probe-paging', async (req, url) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const limit = Math.min(50, Math.max(1, Number(body.limit) || 8));
    const health = await loadHealth(ctx).catch(() => ({ sources: {} }));
    const bad = registry
      .list({ enabled: true })
      .filter((e) => {
        // 已经探测出策略的源不用再试，批量跑起来才不会来回炒冷饭
        if (e.paging?.id) return false;
        // 试过而且失败过的，七天内不再碰：这批「第二页跟首页一样」的源
        // 多数是站点只有一页或分类页要 POST，试十几种写法都通不了，
        // 每次重跑都要五分钟，问都不问一遍纯属浪费
        if (body.force !== true && e.pagingTried?.at && Date.now() - e.pagingTried.at < 7 * 24 * 3600e3) return false;
        if (body.all === true) return true;
        const row = health.sources?.[e.id];
        // 修翻页只针对「真重复」和「页码没生效」：单页/无分类/站点抽风都不是写法问题
        return row && (row.paging === 'dup' || row.paging === 'param');
      })
      .slice(0, limit);

    const rows = await pMap(bad, async (entry) => {
      try {
        const rt = await gateway.runtime(entry.id);
        if (typeof rt.adapter.probePaging !== 'function') {
          return { id: entry.id, name: entry.name, label: '引擎不支持', ok: false };
        }
        const home = await gateway.home(entry.id);
        const result = await rt.adapter.probePaging(home.classes?.[0]?.id);
        if (await savePaging(entry, result)) {
          return { id: entry.id, name: entry.name, strategy: result.strategy, label: result.label, ok: true };
        }
        // 记一笔「试过、没通」，下次批量直接跳过；成功的不记，成功已经写进 paging 了
        registry.patch(entry.id, { pagingTried: { at: Date.now(), label: result.label || '' } });
        return { id: entry.id, name: entry.name, label: result.label, ok: false };
      } catch (err) {
        registry.patch(entry.id, { pagingTried: { at: Date.now(), label: err.message } });
        return { id: entry.id, name: entry.name, label: err.message, ok: false };
      }
    }, 3);
    const fixed = rows.filter((r) => r.ok).map(({ ok: _ok, ...rest }) => rest);
    const failed = rows.filter((r) => !r.ok).map(({ ok: _ok, ...rest }) => rest);
    return { checked: bad.length, remaining: Math.max(0, bad.length - fixed.length - failed.length), fixed, failed };
  });

  router.delete('/api/v1/sources/:id', async (req, url, params) => {
    await gateway.drop(params.id);
    await ctx.patrol?.clearDisabledByPatrol?.(params.id);
    await ctx.audit?.record('source.delete', { target: params.id });
    return { removed: params.id };
  });

  // 管理页「测一下」：优先走 AI 诊断（能给出坏在哪一步 + 归因），没启用 AI 就退化成搜索
  router.post('/api/v1/sources/:id/test', async (req, url, params) => {
    const body = await readJsonBody(req);
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${params.id}`, 404);
    const keyword = String(body.keyword || '测试').trim() || '测试';
    if (ctx.ai) {
      const report = await ctx.ai.diagnose({ id: entry.id, keyword });
      const health = await recordHealthProbe(ctx, entry, report);
      // additive：顶层 ok 与前端 __wyTestVerdict / 后端 probeVerdict 同一口径，
      // 老客户端继续读 status，新客户端不用再自己拼 alive/slow 白名单。
      const ok = health?.ok === true || probeVerdict(report.status).ok;
      return { ...report, ok, health };
    }
    const started = Date.now();
    const data = await gateway.search({ keyword, sources: [entry.id], limit: 5 });
    const report = {
      status: data.items.length ? 'alive' : 'empty',
      stage: 'search',
      ms: Date.now() - started,
      count: data.items.length,
      failing: data.items.length ? [] : ['search']
    };
    const health = await recordHealthProbe(ctx, entry, report);
    const ok = health?.ok === true || probeVerdict(report.status).ok;
    return { ...report, ok, health };
  });
}

function summarize(entries = []) {
  return {
    count: entries.length,
    skipped: entries.skipped || 0,
    sources: entries.map((e) => ({
      id: e.id,
      name: e.name,
      engine: e.engine,
      mediaType: e.mediaType,
      t4Key: t4KeyOf(e.id)
    }))
  };
}

/** 源的主站域名：用于列表里替代重复的引擎名。 */
function hostOf(entry) {
  const raw = entry.raw || {};
  for (const c of [raw.bookSourceUrl, raw.api, raw.url, entry.url, raw.homeUrl, raw.sourceUrl]) {
    const host = hostLabel(c);
    if (host && !/^127\.|^localhost$/i.test(host)) return host;
  }
  return '';
}


