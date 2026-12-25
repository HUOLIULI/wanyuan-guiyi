/**
 * 总源池：把 Legado、TVBox、直播源、猫源包拉到同一张清单里。
 *
 * 为什么不在注册表里再存一份：
 *   - 注册表只管“能跑 T4 的源”；
 *   - 直播源和猫源包各有自己的 store 和生命周期；
 *   - 源池是读模型，聚合展示、统一启停、统一体检入口，不复制数据。
 *
 * key 用 `reg:` / `live:` / `cat:` 前缀。注册表和直播源的 id 都可能带中文，
 * 不能只靠 id 判断归属。
 */
import { readJsonBody, baseUrlOf, withToken, parseQuery, attachStable } from './http.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError, ErrorCode } from '../core/errors.js';
import { boardOf } from '../core/registry.js';
import { CATEGORIES, categoryFromMedia, categoryLabel, categoryShort, packLabel } from '../core/taxonomy.js';
import { moduleInfoOf } from '../core/module-status.js';
import { bulkPatch, normalizeBulkPatch } from './bulk.js';
import { loadHealth, healthStamp } from './health.js';
import { ctxId, registryId } from './cache-key.js';
import { CredentialStore, canUseHeaderCredentials } from '../core/credentials.js';
import { supportsPasswordLogin } from '../adapters/legado/login.js';
import { duplicateGroups } from '../core/dedupe.js';
import {
  authRemedy,
  classifyFailure,
  dispositionLabel,
  dispositionMeta,
  dispositionOf,
  failureLabel,
  isTrustedQuality,
  qualityLabel,
  qualityOf,
  qualityOfStatus,
  qualityRank,
  remedyLabel
} from '../core/quality.js';

const CAT_IDS = new Set(CATEGORIES.map((c) => c.id));
const POOL_CACHE = new Map();
// Intl.Collator 复用同一份中文排序规则：每次 localeCompare 会重复初始化，
// 第一次排序 300+ 条源能差出 10ms。
const NAME_COLLATOR = new Intl.Collator('zh');

async function credentialsStamp(ctx) {
  const dir = ctx.configDir || '';
  if (!dir) return '';
  try {
    const st = await fs.stat(path.join(dir, 'credentials.json'));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/**
 * 源池缓存键：只放「会改变这张表」的稳定状态，不放 uptime / 线路探活这类
 * 每次请求都在变的数字。直播/猫源的瞬时状态由 1 秒 TTL 兜底刷新，
 * 否则光是算缓存键就要把 3700 条直播线路重新汇总一遍（约 9ms）。
 */
function runtimeSignature(ctx) {
  let mods = '';
  for (const mod of ctx.modules?.modules?.values?.() || []) {
    mods += `${mod.id}:${mod.enabled === false ? 0 : 1}:${mod.status || ''};`;
  }
  let llm = {};
  try {
    llm = ctx.ai?.status?.().llm || {};
  } catch {
    /* AI 状态读不出来不能拖垮整个源池 */
  }
  return `${mods}|${llm.enabled ? 1 : 0}:${llm.model || ''}`;
}
const ENGINE_LABEL = {
  legado: 'Legado',
  tvbox: 'TVBox',
  drpy: 'Drpy',
  python: 'Python',
  'json-rule': '采集规则 JSON',
  spider: 'Spider',
  catvod: '猫源',
  jvm: 'JVM',
  'builtin-cms': '内置 CMS'
};

export function kindOf(entry) {
  // 「圣人」是频道，不是内容类型：圣人源的真实类型仍按 mediaType/group 归到
  // 书籍/漫画/影视，避免把频道和内容形态放在同一维度里互相抢筛选。
  const g = String(entry.group || '');
  if (g !== 'adult' && CAT_IDS.has(g)) return g;
  return categoryFromMedia(entry.mediaType) || 'web';
}

export function channelOf(entry) {
  return entry.channel === 'adult' ? 'adult' : 'pure';
}

const CHANNEL_LABEL = { pure: '纯净', adult: '圣人' };

function boardKey(entry) {
  return boardOf(entry.engine) === 'legado' ? 'read' : 'video';
}

function statusOf(entry, healthRow) {
  if (entry.enabled === false) return 'off';
  if (!healthRow) return 'untested';
  return healthRow.ok ? 'ok' : 'bad';
}

function healthDetail(row) {
  if (!row) return '还没体检';
  if (row.ok) return `${row.ms == null ? '通过' : row.ms + 'ms'}${row.items ? ' · 首屏 ' + row.items : ''}`;
  const fail = Array.isArray(row.fail) ? row.fail.filter(Boolean).slice(0, 3) : [];
  // 真实错误信息优先于阶段名：否则 ppx 这类源只会显示“未过：search”，
  // 用户看不到 MissingSchema / HTTP 503 这些下一步真正要处理的原因。
  const tail = row.error ? String(row.error).slice(0, 120) : fail.length ? fail.join(' / ') : '未通过';
  return '未过：' + tail;
}

function liveStatus(src) {
  if (src.enabled === false) return 'off';
  if (src.error) return 'bad';
  if (src.alive > 0) return 'ok';
  return src.probed > 0 ? 'warn' : 'untested';
}

function catStatus(host) {
  if (host.enabled === false) return 'off';
  if (host.lastError) return 'bad';
  if (host.running) return 'ok';
  return host.sites > 0 ? 'warn' : 'untested';
}

function statusText(status) {
  return { ok: '可用', bad: '异常', warn: '待观察', off: '已停用', untested: '未体检' }[status] || status;
}

function itemCommon(item) {
  const quality = item.quality || qualityOfStatus(item.status);
  return {
    ...item,
    quality,
    qualityLabel: qualityLabel(quality),
    qualityRank: qualityRank(quality),
    statusText: statusText(item.status),
    manageable: item.scope === 'reg'
  };
}

/** 源登录入口：只暴露 http(s) 页面，legado 的 loginUrl 可能是 JS 代码，不能当链接。 */
export function loginPageOf(entry) {
  const raw = entry?.raw && typeof entry.raw === 'object' ? entry.raw : {};
  const base = String(raw.bookSourceUrl || raw.rssSourceUrl || raw.sourceUrl || raw.link || raw.homepage || '');
  for (const candidate of [raw.loginUrl, raw.loginPage]) {
    const value = String(candidate || '').trim();
    if (!value) continue;
    if (/^https?:\/\//i.test(value)) return value;
    if (value.startsWith('/') && /^https?:\/\//i.test(base)) {
      try {
        return new URL(value, base).href;
      } catch {
        /* 非法相对地址，继续找 */
      }
    }
  }
  return /^https?:\/\//i.test(base) ? base : '';
}

function sortItems(a, b) {
  const rank = { bad: 0, untested: 1, warn: 2, ok: 3, off: 4 };
  return (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || NAME_COLLATOR.compare(String(a.name), String(b.name));
}

/**
 * 源池快照：统计与行数据都从这一份出来。
 * /api/v1/pool 和 /api/v1/shells 不许再各自数一遍，否则「449 vs 438」这种口径差会复发。
 */
export async function buildPool(ctx) {
  const { registry } = ctx;
  const cacheKey = [
    ctxId(ctx),
    registryId(registry),
    registry?.revision || 0,
    await healthStamp(ctx),
    await credentialsStamp(ctx),
    runtimeSignature(ctx),
    ctx.config?.token || ''
  ].join('|');
  const hit = POOL_CACHE.get(cacheKey);
  if (hit?.data && Date.now() - hit.at < 1000) return hit.data;
  // 同一毫秒里 20 个页面同时请求，只允许一个真正重建；其余等同一个 Promise。
  if (hit?.pending) return hit.pending;
  const pending = buildPoolInner(ctx)
    .then((data) => {
      if (POOL_CACHE.size >= 4) POOL_CACHE.delete(POOL_CACHE.keys().next().value);
      // 源池 380KB，HTTP 层每次 stringify 都要 4~6ms；信封随数据一起缓存。
      attachStable(data);
      POOL_CACHE.set(cacheKey, { at: Date.now(), data });
      return data;
    })
    .catch((err) => {
      POOL_CACHE.delete(cacheKey);
      throw err;
    });
  if (POOL_CACHE.size >= 4) POOL_CACHE.delete(POOL_CACHE.keys().next().value);
  POOL_CACHE.set(cacheKey, { at: 0, pending });
  return pending;
}

async function buildPoolInner(ctx) {
  const { registry } = ctx;
  const health = await loadHealth(ctx).catch(() => ({ sources: {} }));
  const healthRows = health.sources || {};
  const credentials = ctx.config?.configDir ? CredentialStore.for(ctx.config.configDir).listMeta() : {};
  const items = [];

  for (const entry of registry.list()) {
    const row = healthRows[entry.id];
    const kind = kindOf(entry);
    const board = boardKey(entry);
    // search 0 条以前因为 ok=true 被跳过，源池只显示绿标，像是没体检过。
    // 搜索能力和整条源是否死亡要分开：有内容但搜索 0 条，也要把原因挂出来。
    const searchMiss = Boolean(row && Number(row.items) > 0 && Number(row.search) === 0);
    const failure = row && (row.ok === false || row.searchError || searchMiss) ? classifyFailure(row) : '';
    const disposition = failure ? dispositionOf(failure) : '';
    const credential = credentials[entry.id] || null;
    const hasCredential = Boolean(credential?.hasToken || credential?.hasHeaders);
    // auth 是 121 条的大头，但“可登录 / 要手填 / 已失效”是三种动作，
    // 在源池行上先标明，避免用户点进每条源才知道该怎么补。
    const remedy = failure === 'auth'
      ? authRemedy({ loginReady: Boolean(entry.raw?.loginUrl), hasCredential })
      : '';
    const mod = moduleInfoOf(ctx.modules, entry.module);
    items.push(
      itemCommon({
        key: `reg:${entry.id}`,
        scope: 'reg',
        id: entry.id,
        name: entry.name,
        canonicalId: entry.canonicalId || '',
        aliases: Array.isArray(entry.aliases) ? entry.aliases : [],
        subtitle: entry.id,
        board,
        kind,
        kindLabel: categoryShort(kind),
        group: entry.group || '',
        groupLabel: categoryLabel(entry.group),
        groupSource: entry.groupSource || '',
        aiClass: entry.aiClass || null,
        engine: entry.engine,
        engineLabel: ENGINE_LABEL[entry.engine] || entry.engine,
        // 来源身份：模块、源包、运行状态都透给池子，页面才能按“聚多多/源包”找源。
        module: mod.id,
        moduleName: mod.name,
        moduleStatus: mod.status,
        moduleStatusLabel: mod.statusLabel,
        moduleOnline: mod.online,
        moduleEnabled: mod.enabled,
        pack: entry.pack || '',
        // 子服务自己登记的源把模块 id 写在 pack 上；别在行里再重复一个「jdd」标签。
        packName: entry.pack && entry.pack !== entry.module ? packLabel(entry.pack) : '',
        provider: entry.module || entry.pack || 'manual',
        enabled: entry.enabled !== false,
        status: statusOf(entry, row),
        quality: qualityOf(entry, row),
        channel: channelOf(entry),
        channelLabel: CHANNEL_LABEL[channelOf(entry)],
        detail: healthDetail(row),
        failure,
        failureLabel: failure ? failureLabel(failure) : '',
        disposition,
        dispositionLabel: disposition ? dispositionLabel(disposition) : '',
        remedy,
        remedyLabel: remedy ? remedyLabel(remedy) : '',
        healthAt: row?.at || 0,
        play: row?.play,
        playOk: row?.playOk || 0,
        playStatus: row?.playStatus || '',
        playError: row?.playError || '',
        sourceGroup: entry.userGroup || '',
        loginReady: Boolean(entry.raw?.loginUrl),
        loginPage: loginPageOf(entry),
        passwordLogin: Boolean(entry.raw?.loginUrl && supportsPasswordLogin(entry.raw)),
        headerCredential: canUseHeaderCredentials(entry.engine),
        credential,
        tab: board === 'read' ? 'sources' : 'tvbox',
        sub: board === 'read' ? (kind === 'comic' ? 'comic' : kind === 'audio' ? 'audio' : kind === 'web' ? 'rss' : 'novel') : ''
      })
    );
  }

  if (ctx.iptv) {
    for (const src of ctx.iptv.listSources()) {
      const status = liveStatus(src);
      items.push(
        itemCommon({
          key: `live:${src.id}`,
          scope: 'live',
          id: src.id,
          name: src.name,
          subtitle: src.url,
          board: 'live',
          kind: 'live',
          kindLabel: '直播',
          channel: 'pure',
          channelLabel: CHANNEL_LABEL.pure,
          group: 'live',
          groupLabel: '直播源',
          engine: 'iptv',
          engineLabel: 'IPTV',
          enabled: src.enabled !== false,
          status,
          detail: `${src.channels || 0} 频道 · ${src.alive || 0}/${src.lines || 0} 线路可用`,
          healthAt: src.lastSync ? Date.parse(src.lastSync) || 0 : 0,
          tab: 'tv',
          sub: ''
        })
      );
    }
  }

  if (ctx.catvod) {
    for (const host of ctx.catvod.status()) {
      const status = catStatus(host);
      items.push(
        itemCommon({
          key: `cat:${host.id}`,
          scope: 'cat',
          id: host.id,
          name: host.name,
          subtitle: host.url,
          // 猫源包不是和影视并列的板块，它只是影视下的一种接入方式；
          // 源池按用户脑子里的分类收进「影视」，子页仍回影视的猫源页。
          board: 'video',
          kind: 'cat',
          kindLabel: '猫源',
          channel: 'pure',
          channelLabel: CHANNEL_LABEL.pure,
          group: 'cat',
          groupLabel: '猫源包',
          engine: 'catvod',
          engineLabel: 'CatVod',
          enabled: host.enabled !== false,
          status,
          detail: `${host.sites || 0} 站点 · ${host.running ? '运行中' : host.lastError ? '启动失败' : '未运行'}`,
          healthAt: host.uptime ? Date.now() - host.uptime : 0,
          tab: 'tvbox',
          sub: 'cat'
        })
      );
    }
  }

  items.sort(sortItems);
  const stats = {
    total: items.length,
    enabled: items.filter((x) => x.enabled).length,
    ok: items.filter((x) => x.status === 'ok').length,
    bad: items.filter((x) => x.status === 'bad').length,
    warn: items.filter((x) => x.status === 'warn').length,
    off: items.filter((x) => x.status === 'off').length,
    untested: items.filter((x) => x.status === 'untested').length,
    // 质量闸门只补测注册源；直播/猫源有自己的探活，不能把它们的“未体检”算成补测对象。
    registryUntested: items.filter((x) => x.scope === 'reg' && x.status === 'untested').length,
    registry: items.filter((x) => x.scope === 'reg').length,
    registryEnabled: items.filter((x) => x.scope === 'reg' && x.enabled).length,
    registryBad: items.filter((x) => x.scope === 'reg' && x.status === 'bad').length,
    registryWarn: items.filter((x) => x.scope === 'reg' && x.status === 'warn').length,
    registryOff: items.filter((x) => x.scope === 'reg' && x.status === 'off').length,
    registryPure: items.filter((x) => x.scope === 'reg' && x.channel === 'pure').length,
    registryAdult: items.filter((x) => x.scope === 'reg' && x.channel === 'adult').length,
    registryUntrusted: items.filter((x) => x.scope === 'reg' && !isTrustedQuality(x.quality)).length,
    // 接入页只描述默认纯净出口：成人源单独用 adult / adultT4 表示，不能混进 untrusted。
    registryPureEnabled: items.filter((x) => x.scope === 'reg' && x.channel === 'pure' && x.enabled).length,
    registryPureBad: items.filter((x) => x.scope === 'reg' && x.channel === 'pure' && x.status === 'bad').length,
    registryPureUntested: items.filter((x) => x.scope === 'reg' && x.channel === 'pure' && x.status === 'untested').length,
    registryPureUntrusted: items.filter((x) => x.scope === 'reg' && x.channel === 'pure' && !isTrustedQuality(x.quality)).length,
    playTested: items.filter((x) => x.scope === 'reg' && x.play !== undefined).length,
    playOk: items.filter((x) => x.scope === 'reg' && (x.playOk > 0 || x.play === 1)).length,
    playFail: items.filter((x) => x.scope === 'reg' && x.play === 0 && !['needs-parse', 'needs-client', 'unprobed'].includes(x.playStatus)).length,
    playParse: items.filter((x) => x.scope === 'reg' && x.playStatus === 'needs-parse').length,
    playClient: items.filter((x) => x.scope === 'reg' && x.playStatus === 'needs-client').length,
    playUnprobed: items.filter((x) => x.scope === 'reg' && x.playStatus === 'unprobed').length,
    live: items.filter((x) => x.scope === 'live').length,
    cat: items.filter((x) => x.scope === 'cat').length,
    // 与 T4 默认闸门口径一致：纯净频道 + 启用 + 有正向体检证据。
    // untested 不再算可信；否则“可信出源”会把 249 条没测过的源一起算进去。
    trusted: items.filter((x) => x.scope === 'reg' && x.enabled && x.channel === 'pure' && isTrustedQuality(x.quality)).length
  };
  const byKind = {};
  const byBoard = {};
  const byQuality = {};
  const byChannel = {};
  const byEngine = {};
  const byFailure = {};
  const byDisposition = {};
  const byRemedy = {};
  for (const item of items) {
    byKind[item.kind] = (byKind[item.kind] || 0) + 1;
    byBoard[item.board] = (byBoard[item.board] || 0) + 1;
    byQuality[item.quality] = (byQuality[item.quality] || 0) + 1;
    byChannel[item.channel] = (byChannel[item.channel] || 0) + 1;
    // 引擎维度是判断「兼容能力有没有退化」的唯一靠谱口径：
    // 总失败数里混着站点 503、缺 token，不能直接说明解析器坏了。
    if (item.scope === 'reg') {
      const key = item.engine || 'unknown';
      const row = (byEngine[key] ||= {
        engine: key,
        label: item.engineLabel || key,
        total: 0,
        ok: 0,
        bad: 0,
        untested: 0,
        pureTotal: 0,
        pureOk: 0
      });
      row.total++;
      if (item.status === 'ok') row.ok++;
      else if (item.status === 'untested') row.untested++;
      else row.bad++;
      if (item.channel === 'pure') {
        row.pureTotal++;
        if (item.status === 'ok') row.pureOk++;
      }
    }
    if (item.status === 'bad') {
      // 直播/猫源没有统一 health 行，但它们也是源池里的异常；
      // 单独归到 other，别让「全部异常 295」和原因合计 294 对不上。
      const fid = item.failure || (item.scope === 'reg' ? 'unknown' : 'other');
      byFailure[fid] = (byFailure[fid] || 0) + 1;
      // 处置是工作队列：规则修复、补凭证、等重试、站点侧、人工复核分开算。
      const did = item.disposition || 'review';
      byDisposition[did] = (byDisposition[did] || 0) + 1;
      if (did === 'credential') {
        const rid = item.remedy || 'token';
        byRemedy[rid] = (byRemedy[rid] || 0) + 1;
      }
    }
  }
  const failureRows = Object.entries(byFailure)
    .map(([id, count]) => ({ id, count, label: failureLabel(id) }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const dispositionRows = Object.entries(byDisposition)
    .map(([id, count]) => ({
      id,
      count,
      label: dispositionLabel(id),
      action: dispositionMeta(id).action,
      tone: dispositionMeta(id).tone
    }))
    .sort((a, b) => dispositionMeta(a.id).rank - dispositionMeta(b.id).rank);
  const remedyRows = Object.entries(byRemedy)
    .map(([id, count]) => ({ id, count, label: remedyLabel(id) }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  // 体检覆盖：只统计注册源，直播/猫源有各自探活，不能混进百分比。
  const registryItems = items.filter((x) => x.scope === 'reg');
  const covered = registryItems.filter((x) => x.status !== 'untested').length;
  const healthCoverage = {
    at: Number(health.at || 0),
    covered,
    total: registryItems.length,
    pct: registryItems.length ? Math.round((covered / registryItems.length) * 100) : 0,
    stale: !health.at || Date.now() - Number(health.at) > 6 * 3600_000
  };

  // AI 状态只给“能不能用 + 模型名”，不回传 key / baseUrl：
  // 源池页需要在点按钮之前就告诉用户“分类为什么是灰的”。
  const llm = ctx.ai?.status?.().llm || {};
  stats.ai = {
    ready: true,
    local: !llm.enabled,
    model: llm.enabled ? llm.model || '' : '本地规则',
    label: llm.enabled ? 'AI 模型分类' : '本地规则分类'
  };

  const out = {
    at: Date.now(),
    stats: {
      ...stats,
      byKind,
      byBoard,
      byQuality,
      byChannel,
      byEngine: Object.values(byEngine)
        .map((row) => ({ ...row, rate: row.total ? Math.round((row.ok / row.total) * 100) : 0 }))
        .sort((a, b) => b.total - a.total || a.engine.localeCompare(b.engine)),
      byFailure: failureRows,
      byDisposition: dispositionRows,
      byRemedy: remedyRows,
      health: healthCoverage
    },
    items
  };
  return out;
}

/**
 * Web 源描述：同一个源不只能走 T4，还能直接作为 DSPlayer 的 Web 源打开。
 * 复用 /app/ 的阅读前端，不复制一套页面；前端按 ?source= 选源。
 * 纯函数，便于单测；base/token 由调用方按当前请求算。
 */
export function webSourceOf(entry, base, token = '') {
  return {
    ok: true,
    type: 3,
    name: entry.name,
    mediaType: entry.mediaType,
    engine: entry.engine,
    api: withToken(`${base}/app/?source=${encodeURIComponent(entry.id)}`, token),
    // 给管理台/壳子看的说明：Web 源只是同一源的另一入口，不复制源数据。
    hint: 'DSPlayer 新建 Web 源时填 api；阅读/漫画/听书可直接用，影视仍建议走 T4'
  };
}

export function registerPool(router, ctx) {
  const { registry } = ctx;
  router.get('/api/v1/pool', async () => buildPool(ctx));

  // 语义查重只给预览，不自动删：同名可能是镜像、不同线路，也可能只是撞名
  router.get('/api/v1/pool/duplicates', async (req, url) => {
    const q = parseQuery(url);
    const pool = await buildPool(ctx);
    return duplicateGroups(pool.items, {
      min: Number(q.min) || 2,
      includeOff: q.off === '1'
    });
  });

  // 合并同名/同作品源：保留一条主源，其余标别名并停用；旧 id 仍解析到主源。
  router.post('/api/v1/pool/merge', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const keep = String(body.keep || '').trim();
    const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
    if (!keep || !ids.length) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 keep 或 ids', 400);
    const r = await registry.mergeSources(keep, ids);
    for (const id of r.merged) ctx.gateway?.invalidate?.(id);
    await ctx.audit?.record('pool.merge', { target: r.keep, detail: `merged=${r.merged.length}` });
    return r;
  });

  router.post('/api/v1/pool/unmerge', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const id = String(body.id || '').trim();
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 id', 400);
    const r = await registry.unmergeSource(id);
    await ctx.audit?.record('pool.unmerge', { target: id, detail: `keep=${r.keep}` });
    return r;
  });

  router.get('/api/v1/sources/:id/web', async (req, url, params) => {
    const entry = registry.get(params.id);
    if (!entry) throw new AppError(ErrorCode.NOT_FOUND, '源不存在：' + params.id, 404);
    const base = baseUrlOf(req, ctx.config || {});
    return webSourceOf(entry, base, ctx.config?.token || '');
  });

  /**
   * 批量启停 / 改分类。keys 带前缀，避免注册表和直播源 id 撞车。
   * 分类只对注册表生效；直播源和猫源包的“分类”由各自类型决定，不硬改。
   */
  router.post('/api/v1/pool/bulk', async (req) => {
    const body = await readJsonBody(req);
    const keys = Array.isArray(body.keys) ? body.keys.map(String).filter(Boolean).slice(0, 2000) : [];
    if (!keys.length) throw new AppError(ErrorCode.BAD_REQUEST, '需要 keys（源池条目 key 列表）', 400);
    if (keys.length > 2000) throw new AppError(ErrorCode.BAD_REQUEST, '一次最多改 2000 条', 400);

    const regIds = [];
    const liveIds = [];
    const catIds = [];
    for (const key of keys) {
      if (key.startsWith('reg:')) regIds.push(key.slice(4));
      else if (key.startsWith('live:')) liveIds.push(key.slice(5));
      else if (key.startsWith('cat:')) catIds.push(key.slice(4));
    }

    const patch = normalizeBulkPatch(body.patch || {});
    const result = {
      updated: 0,
      sources: 0,
      live: 0,
      cat: 0,
      skipped: [],
      missing: [],
      ok: [],
      failed: []
    };

    if ('group' in patch && !regIds.length) {
      throw new AppError(ErrorCode.BAD_REQUEST, '改分类只支持普通源；直播源和猫源包按类型固定', 400);
    }
    if ('group' in patch) {
      const r = bulkPatch(registry, { ids: regIds, patch: { group: patch.group } });
      result.sources += r.updated;
      result.updated += r.updated;
      result.missing.push(...r.missing);
      result.ok.push(...(r.ok || []).map((id) => `reg:${id}`));
      result.failed.push(...(r.failed || []).map((x) => ({ id: `reg:${x.id}`, error: x.error })));
      result.skipped.push(...liveIds.map((id) => `live:${id}`), ...catIds.map((id) => `cat:${id}`));
    }

    if ('enabled' in patch) {
      for (const id of regIds) {
        const entry = registry.setEnabled(id, patch.enabled, {
          by: 'pool',
          reason: patch.enabled ? '' : 'manual',
          clearQuarantine: Boolean(patch.enabled)
        });
        if (!entry) {
          result.missing.push(`reg:${id}`);
          result.failed.push({ id: `reg:${id}`, error: '源不存在' });
          continue;
        }
        await ctx.gateway?.invalidate?.(id);
        result.ok.push(`reg:${id}`);
        result.sources++;
        result.updated++;
      }
      if (!ctx.iptv) {
        for (const id of liveIds) result.failed.push({ id: `live:${id}`, error: '直播源支持未启用' });
      } else {
        for (const id of liveIds) {
          const src = await ctx.iptv.setEnabled(id, patch.enabled).catch(() => null);
          if (!src) {
            result.missing.push(`live:${id}`);
            result.failed.push({ id: `live:${id}`, error: '直播源不存在' });
            continue;
          }
          result.ok.push(`live:${id}`);
          result.live++;
          result.updated++;
        }
      }
      if (!ctx.catvod) {
        for (const id of catIds) result.failed.push({ id: `cat:${id}`, error: '猫源支持未启用' });
      } else {
        for (const id of catIds) {
          const host = ctx.catvod.store.host(id);
          if (!host) {
            result.missing.push(`cat:${id}`);
            result.failed.push({ id: `cat:${id}`, error: '猫源包不存在' });
            continue;
          }
          result.ok.push(`cat:${id}`);
          host.enabled = patch.enabled !== false;
          await ctx.catvod.store.save();
          if (!host.enabled) await ctx.catvod.host(id)?.stop({ quiet: true });
          result.cat++;
          result.updated++;
        }
      }
    }

    // 手动启用等于用户否决了巡检的停用结论：名单必须同步清，否则巡检条还挂着
    // “已停用 N”，而源其实已经开了。只允许 Patrol 写名单，这里只发清除指令。
    if ('enabled' in patch && patch.enabled !== false) {
      await ctx.patrol?.clearDisabledByPatrolMany?.([...regIds, ...liveIds, ...catIds]);
    }

    await ctx.audit?.record('pool.bulk', {
      target: `${result.updated}/${keys.length}`,
      detail: JSON.stringify({ patch })
    });
    return { ...result, patch };
  });
}
