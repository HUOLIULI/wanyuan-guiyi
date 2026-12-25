/**
 * 服务端书架：收藏与观看进度的服务端存储。
 *
 * 历史：最初只有一份 configDir/shelf.json，所有配置档共用。V40 起支持
 *   - 按访问配置档分文件：shelves/<profileId>.json（默认档仍是 shelf.json）；
 *   - 跨档共享开关：开启后所有档读写同一份 shelf.shared.json，首次开启做幂等合并；
 *   - 关闭共享不删数据：各档原文件保留；显式「拆回各档」会先备份再把合并结果写回。
 *
 * 配置档令牌（wy_pf_）在 app.js 仍被挡在 /api/v1 之外（只读订阅凭据），
 * 因此分档选择由主令牌请求通过 ?pid= / X-Wanyuan-Profile 显式指定；
 * 未配置 token 的开放部署沿用“无鉴权”的既有口径，pid 同样可指定。
 *
 * 合并去重/冲突时间规则在 core/shelf-share.js，本文件只负责文件、并发写与 HTTP 适配。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJsonBody } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { writeJsonAtomic } from '../../core/atomic.js';
import {
  DEFAULT_PROFILE_ID,
  SHELVES_DIR,
  BACKUP_DIR,
  SHARED_MAX_ITEMS,
  SHARED_MAX_PROGRESS,
  profileShelfFile,
  shelvesDir,
  backupDir,
  sharedShelfFile,
  shareStateFile,
  isSafeProfileId,
  assertSafeProfileId,
  normalizeShelf,
  applyShelfMutation,
  mergeProfileSnapshots,
  shelfStats,
  normalizeShareState,
  shelfKeyOf
} from '../../core/shelf-share.js';

const EXPORT_FORMAT = 'wanyuan-shelf';
const EXPORT_VERSION = 1;
// 多档合并/拆回可能超过早期单档 120/80 的容量；路由层统一放宽到共享上限，
// 避免迁移回滚时静默截断（纯函数默认值仍保留 120/80，兼容旧调用）。
const ROUTE_MAX_ITEMS = SHARED_MAX_ITEMS;
const ROUTE_MAX_PROGRESS = SHARED_MAX_PROGRESS;

// 同一文件的「读-改-写」串行化；不同配置档文件用不同链，互不阻塞。
const writeChains = new Map();

function chainFor(file) {
  const prev = writeChains.get(file) || Promise.resolve();
  const tail = prev.catch(() => {});
  writeChains.set(file, tail);
  return prev;
}

async function readShelfFile(file, { maxItems = ROUTE_MAX_ITEMS, maxProgress = ROUTE_MAX_PROGRESS } = {}) {
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    return normalizeShelf(raw, { maxItems, maxProgress });
  } catch {
    return { items: [], progress: {}, updatedAt: 0 };
  }
}

async function writeShelfFile(file, data) {
  await writeJsonAtomic(file, data);
}

async function mutateShelfFile(file, fn, caps = {}) {
  const task = chainFor(file).then(async () => {
    const current = await readShelfFile(file, caps);
    await fn(current);
    current.updatedAt = Date.now();
    await writeShelfFile(file, current);
    return current;
  });
  // 链尾吞掉失败，避免一次失败让后续写全部卡死；调用方仍通过返回的 task 收到错误。
  writeChains.set(file, task.catch(() => {}));
  return task;
}

async function readShareState(ctx) {
  try {
    const raw = JSON.parse(await fs.readFile(shareStateFile(ctx.configDir), 'utf8'));
    return normalizeShareState(raw);
  } catch {
    return normalizeShareState();
  }
}

async function writeShareState(ctx, state) {
  await writeJsonAtomic(shareStateFile(ctx.configDir), state, { backup: true });
}

/** 已知配置档 + 默认档 + shelves/ 下的孤儿文件（例如删除配置档后留下的数据）。 */
async function listProfileIds(ctx) {
  const ids = [DEFAULT_PROFILE_ID];
  try {
    for (const p of ctx.profiles?.list?.() || []) {
      const id = String(p?.id || '');
      if (isSafeProfileId(id) && !ids.includes(id)) ids.push(id);
    }
  } catch {
    /* profile store 不可用时只保留默认档 */
  }
  try {
    const dir = shelvesDir(ctx.configDir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      // _backup 是子目录；只收直接位于 shelves/ 下的 <id>.json。
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -'.json'.length);
      if (isSafeProfileId(id) && !ids.includes(id)) ids.push(id);
    }
  } catch {
    /* 目录尚未创建：只有默认档 */
  }
  return ids;
}

function profileName(ctx, id) {
  if (id === DEFAULT_PROFILE_ID) return '默认档（旧书架）';
  const row = ctx.profiles?.find?.(id);
  return row?.name || id;
}

/**
 * 解析本次请求要操作的配置档。
 * 配置档令牌在 app 层已被禁止访问 /api/v1，这里只处理主令牌/开放部署的显式 pid。
 */
function resolveProfileId(req, url, ctx) {
  const q = url?.searchParams;
  const fromHeader = req?.headers?.['x-wanyuan-profile'];
  const id = String(
    q?.get('pid') || q?.get('profileId') || fromHeader || DEFAULT_PROFILE_ID
  ).trim() || DEFAULT_PROFILE_ID;

  if (id === DEFAULT_PROFILE_ID) return DEFAULT_PROFILE_ID;
  assertSafeProfileId(id);

  if (ctx.profiles && typeof ctx.profiles.find === 'function') {
    if (!ctx.profiles.find(id)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `配置档不存在：${id}`, 400);
    }
  } else {
    // 非默认档必须能校验归属；没有 profile store 时宁可报错，也不把数据写到任意文件名。
    throw new AppError(ErrorCode.INTERNAL, '访问配置档未初始化，无法按档读写书架', 503);
  }
  return id;
}

async function collectSnapshots(ctx, ids) {
  return Promise.all(ids.map(async (profileId) => ({
    profileId,
    data: await readShelfFile(profileShelfFile(ctx.configDir, profileId))
  })));
}

function summarizeProfiles(ids, snapshots, ctx) {
  return ids.map((id, i) => {
    const data = snapshots[i]?.data || { items: [], progress: {} };
    return {
      id,
      name: profileName(ctx, id),
      items: data.items.length,
      progress: Object.keys(data.progress).length,
      updatedAt: data.updatedAt || 0
    };
  });
}

/** 不写盘的合并预览（开关页用）。 */
async function buildPreview(ctx) {
  const ids = await listProfileIds(ctx);
  const snapshots = await collectSnapshots(ctx, ids);
  const merged = mergeProfileSnapshots(snapshots);
  return {
    ids,
    profiles: summarizeProfiles(ids, snapshots, ctx),
    counts: merged.counts,
    conflicts: merged.conflicts,
    stats: merged.stats
  };
}

async function readSharedShelf(ctx) {
  return readShelfFile(sharedShelfFile(ctx.configDir), {
    maxItems: SHARED_MAX_ITEMS,
    maxProgress: SHARED_MAX_PROGRESS
  });
}

async function enableShare(ctx) {
  const state = await readShareState(ctx);
  const file = sharedShelfFile(ctx.configDir);

  // 已开启且共享文件还在（哪怕为空）：重复执行不重新合并。否则开启后在共享档里的删除，
  // 会被各档的旧快照“复活”；幂等由状态文件 + 只在首次合并保证。
  if (state.enabled) {
    try {
      const data = await readSharedShelf(ctx);
      return {
        idempotent: true,
        state,
        data,
        counts: state.counts,
        conflicts: [],
        merge: null
      };
    } catch {
      // 共享文件丢失：落到下面的现场重建（状态仍为开启）。
    }
  }

  const ids = await listProfileIds(ctx);
  const snapshots = await collectSnapshots(ctx, ids);
  const merged = mergeProfileSnapshots(snapshots);
  const now = Date.now();
  const data = {
    items: merged.items,
    progress: merged.progress,
    updatedAt: merged.updatedAt || now
  };
  await writeShelfFile(file, data);

  const nowIso = new Date(now).toISOString();
  state.enabled = true;
  state.enabledAt = state.enabledAt || nowIso;
  state.mergedAt = nowIso;
  state.mergedFrom = ids;
  state.counts = merged.counts;
  await writeShareState(ctx, state);

  return {
    idempotent: false,
    state,
    data,
    counts: merged.counts,
    conflicts: merged.conflicts,
    stats: merged.stats,
    merge: {
      counts: merged.counts,
      conflicts: merged.conflicts,
      stats: merged.stats
    }
  };
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * 关闭共享。
 * split=false（默认）：只翻开关，各档原文件与共享文件都保留；共享期间的新写入留在
 * shelf.shared.json，可通过导出/再次开启查看，也可显式拆回。
 * split=true：把当前共享数据先备份到 shelves/_backup/，再逐档写回，实现“回到独立”。
 */
async function disableShare(ctx, { split = false } = {}) {
  const state = await readShareState(ctx);
  const ids = await listProfileIds(ctx);
  const backups = [];
  let data = null;

  if (split) {
    try {
      data = await readSharedShelf(ctx);
      if (!data.items.length && !Object.keys(data.progress).length) {
        // 共享文件缺失/为空时，用各档当前数据现场合并一次，避免拆出空书架。
        const snapshots = await collectSnapshots(ctx, ids);
        const merged = mergeProfileSnapshots(snapshots);
        data = { items: merged.items, progress: merged.progress, updatedAt: merged.updatedAt || Date.now() };
      }
    } catch {
      const snapshots = await collectSnapshots(ctx, ids);
      const merged = mergeProfileSnapshots(snapshots);
      data = { items: merged.items, progress: merged.progress, updatedAt: merged.updatedAt || Date.now() };
    }

    const dir = backupDir(ctx.configDir);
    await fs.mkdir(dir, { recursive: true });
    const ts = stamp();
    for (const id of ids) {
      const file = profileShelfFile(ctx.configDir, id);
      const backupFile = path.join(dir, `${id}.${ts}.json`);
      try {
        await fs.access(file);
        await fs.copyFile(file, backupFile);
        backups.push({ id, backup: path.basename(backupFile) });
      } catch {
        // 该档原本没有文件，无需备份。
      }
      await writeShelfFile(file, data);
    }
    state.splitAt = new Date().toISOString();
  }

  state.enabled = false;
  state.disabledAt = new Date().toISOString();
  await writeShareState(ctx, state);

  return {
    split,
    state,
    backups,
    data: split ? data : undefined
  };
}

function exportEnvelope(data, meta = {}) {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    items: data.items,
    progress: data.progress,
    ...meta
  };
}

async function targetForRequest(ctx, req, url) {
  const state = await readShareState(ctx);
  const profileId = resolveProfileId(req, url, ctx);
  if (state.enabled) {
    return {
      shared: true,
      profileId,
      file: sharedShelfFile(ctx.configDir),
      caps: { maxItems: SHARED_MAX_ITEMS, maxProgress: SHARED_MAX_PROGRESS }
    };
  }
  return {
    shared: false,
    profileId,
    file: profileShelfFile(ctx.configDir, profileId),
    caps: { maxItems: ROUTE_MAX_ITEMS, maxProgress: ROUTE_MAX_PROGRESS }
  };
}

export function registerShelf(router, ctx) {
  router.get('/api/v1/shelf/share', async (req, url) => {
    const state = await readShareState(ctx);
    const preview = await buildPreview(ctx);
    let shared = null;
    if (state.enabled) {
      try {
        const data = await readSharedShelf(ctx);
        shared = {
          stats: shelfStats(data),
          updatedAt: data.updatedAt || 0,
          counts: {
            items: data.items.length,
            progress: Object.keys(data.progress).length
          }
        };
      } catch {
        shared = null;
      }
    }
    return {
      enabled: state.enabled,
      state,
      profiles: preview.profiles,
      preview: {
        counts: preview.counts,
        conflicts: preview.conflicts,
        stats: preview.stats
      },
      shared
    };
  });

  router.post('/api/v1/shelf/share', async (req) => {
    const body = await readJsonBody(req);
    const action = String(body.action || '').toLowerCase();
    const hasEnableFlag = body.enabled === true || body.enabled === false;
    const wantsEnable = action === 'enable' || (hasEnableFlag && body.enabled === true);
    const wantsDisable = action === 'disable' || action === 'split'
      || (hasEnableFlag && body.enabled === false);

    if (action === 'preview' || (!wantsEnable && !wantsDisable)) {
      const preview = await buildPreview(ctx);
      const state = await readShareState(ctx);
      return {
        enabled: state.enabled,
        state,
        profiles: preview.profiles,
        counts: preview.counts,
        conflicts: preview.conflicts,
        stats: preview.stats,
        preview: { counts: preview.counts, conflicts: preview.conflicts, stats: preview.stats }
      };
    }
    if (wantsEnable && wantsDisable) {
      throw new AppError(ErrorCode.BAD_REQUEST, '不能同时开启和关闭共享', 400);
    }

    if (wantsEnable) {
      const result = await enableShare(ctx);
      return {
        ok: true,
        enabled: true,
        ...result,
        profiles: (await buildPreview(ctx)).profiles
      };
    }

    const split = action === 'split' || body.split === true;
    const result = await disableShare(ctx, { split });
    return {
      ok: true,
      enabled: false,
      ...result,
      profiles: (await buildPreview(ctx)).profiles
    };
  });

  router.get('/api/v1/shelf', async (req, url) => {
    const target = await targetForRequest(ctx, req, url);
    const data = await readShelfFile(target.file, target.caps);
    return {
      ...data,
      scope: target.shared ? 'shared' : 'profile',
      profileId: target.profileId,
      shareEnabled: target.shared,
      stats: shelfStats(data)
    };
  });

  router.get('/api/v1/shelf/export', async (req, url) => {
    const target = await targetForRequest(ctx, req, url);
    const data = await readShelfFile(target.file, target.caps);
    return exportEnvelope(data, {
      scope: target.shared ? 'shared' : 'profile',
      profileId: target.profileId,
      shareEnabled: target.shared
    });
  });

  router.post('/api/v1/shelf/import', async (req, url) => {
    const body = await readJsonBody(req);
    const hasItems = Array.isArray(body?.items);
    const hasProgress = body?.progress && typeof body.progress === 'object';
    if (!hasItems && !hasProgress) {
      throw new AppError(ErrorCode.BAD_REQUEST, '备份文件没有 items 或 progress', 400);
    }
    if (body.format && body.format !== EXPORT_FORMAT) {
      throw new AppError(ErrorCode.BAD_REQUEST, `不是万源书架备份：${body.format}`, 400);
    }
    if (body.version != null && Number(body.version) > EXPORT_VERSION) {
      throw new AppError(ErrorCode.BAD_REQUEST, `备份版本 ${body.version} 太新，请先升级服务端`, 400);
    }

    const mode = body.mode === 'replace' ? 'replace' : 'merge';
    const target = await targetForRequest(ctx, req, url);
    const data = await mutateShelfFile(target.file, (current) => {
      applyShelfMutation(current, body, { importMode: mode, ...target.caps });
    }, target.caps);

    return {
      ...data,
      scope: target.shared ? 'shared' : 'profile',
      profileId: target.profileId,
      shareEnabled: target.shared,
      imported: {
        mode,
        books: Array.isArray(body.items) ? body.items.filter((x) => x && typeof x === 'object').length : 0,
        reading: hasProgress ? Object.keys(body.progress).length : 0
      }
    };
  });

  router.post('/api/v1/shelf', async (req, url) => {
    const body = await readJsonBody(req);
    const target = await targetForRequest(ctx, req, url);
    const data = await mutateShelfFile(target.file, (current) => {
      applyShelfMutation(current, body, target.caps);
    }, target.caps);
    return {
      ...data,
      scope: target.shared ? 'shared' : 'profile',
      profileId: target.profileId,
      shareEnabled: target.shared
    };
  });
}

// 旧测试/其它模块若直接引用 key 规则，保持导出可用。
export { shelfKeyOf };
