/**
 * 书架「按访问配置档分文件 + 跨档共享」的纯逻辑与路径约定。
 *
 * 为什么独立成 core：
 *   - 合并/去重/冲突计数是纯函数，单测可以不碰文件系统；
 *   - shelf 路由与（未来的）备份/迁移工具共用同一套键与时间规则；
 *   - 不 import 任何 server 层模块，满足架构分层检查。
 *
 * 数据布局（都在 configDir 下）：
 *   shelf.json                     默认档 / 老版本单文件（id=default）
 *   shelves/<profileId>.json       每个访问配置档独立的书架
 *   shelf.shared.json              开启共享后的合并书架（共享写入的唯一目标）
 *   shelf-share.json                共享开关、合并时间、来源档与计数（幂等状态）
 *   shelves/_backup/               拆回各档时的时间戳备份，回滚不砸原数据
 *
 * 去重键：与旧版一致，优先 item.key，否则 `source|id`（source 缺省用 sourceId）。
 */
import path from 'node:path';
import { AppError, ErrorCode } from './errors.js';

export const DEFAULT_PROFILE_ID = 'default';
export const SHELVES_DIR = 'shelves';
export const BACKUP_DIR = path.join(SHELVES_DIR, '_backup');
export const SHARED_SHELF_FILE = 'shelf.shared.json';
export const SHARE_STATE_FILE = 'shelf-share.json';

// 单档容量保持历史值；共享档要容纳多个配置档，给更宽松的上限（仍是软保护，避免无限增长）。
export const MAX_ITEMS = 120;
export const MAX_PROGRESS = 80;
export const SHARED_MAX_ITEMS = 5000;
export const SHARED_MAX_PROGRESS = 5000;

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CONFLICT_SAMPLE_LIMIT = 50;

/** 配置档 id 只允许安全文件名字符；profile store 生成的是 pf_<hex>，这里再挡路径穿越。 */
export function isSafeProfileId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && id !== '_backup';
}

export function assertSafeProfileId(id) {
  if (id === DEFAULT_PROFILE_ID) return id;
  if (!isSafeProfileId(id)) {
    throw new AppError(ErrorCode.BAD_REQUEST, `非法的配置档标识：${String(id).slice(0, 64)}`, 400);
  }
  return id;
}

export function profileShelfFile(configDir, profileId = DEFAULT_PROFILE_ID) {
  const id = assertSafeProfileId(profileId);
  if (id === DEFAULT_PROFILE_ID) return path.join(configDir, 'shelf.json');
  return path.join(configDir, SHELVES_DIR, `${id}.json`);
}

export function shelvesDir(configDir) {
  return path.join(configDir, SHELVES_DIR);
}

export function backupDir(configDir) {
  return path.join(configDir, BACKUP_DIR);
}

export function sharedShelfFile(configDir) {
  return path.join(configDir, SHARED_SHELF_FILE);
}

export function shareStateFile(configDir) {
  return path.join(configDir, SHARE_STATE_FILE);
}

export function shelfKeyOf(item = {}) {
  return String(item.key || `${item.source || item.sourceId || ''}|${item.id || item.bookUrl || ''}`);
}

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** 阅读进度：只保留 pct/at，并按最近时间截断。 */
export function normalizeProgress(input = {}, { max = MAX_PROGRESS } = {}) {
  const out = {};
  for (const [key, value] of Object.entries(input || {})) {
    if (!key || !value || typeof value !== 'object') continue;
    out[key] = {
      pct: clampPct(value.pct),
      at: Number(value.at) || 0
    };
  }
  const keys = Object.keys(out)
    .sort((a, b) => (out[b].at || 0) - (out[a].at || 0))
    .slice(0, max);
  return Object.fromEntries(keys.map((k) => [k, out[k]]));
}

/** 书架条目：补 key、去重、截断；无效条目（无 source/id）直接丢弃。 */
export function normalizeShelf(input = {}, { maxItems = MAX_ITEMS, maxProgress = MAX_PROGRESS } = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = shelfKeyOf(item);
    if (!key || key === '|' || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, key });
    if (out.length >= maxItems) break;
  }
  return {
    items: out,
    progress: normalizeProgress(input.progress, { max: maxProgress }),
    updatedAt: Number(input.updatedAt) || 0
  };
}

/**
 * 合并书架条目（导入备份 / 单档写入用）。
 * preferNewer=true（merge 模式）时，已有条目更新就跳过导入项；
 * 否则导入项覆盖同 key 旧值（保留旧行为：后到的写入生效）。
 */
export function mergeItems(current = [], incoming = [], {
  preferNewer = false,
  maxItems = MAX_ITEMS,
  now = Date.now()
} = {}) {
  const map = new Map();
  for (const item of current) {
    const key = shelfKeyOf(item);
    if (key && key !== '|') map.set(key, item);
  }
  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') continue;
    const key = shelfKeyOf(raw);
    if (!key || key === '|') continue;
    const item = { ...raw, key, at: Number(raw.at) || now };
    const old = map.get(key);
    if (preferNewer && old && Number(old.at) > item.at) continue;
    // Map 保留插入顺序；先删再插，把更新的书放到最前面。
    map.delete(key);
    map.set(key, item);
  }
  return [...map.values()]
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, maxItems);
}

export function mergeProgress(current = {}, incoming = {}, {
  preferNewer = false,
  maxProgress = MAX_PROGRESS,
  now = Date.now()
} = {}) {
  const out = { ...(current || {}) };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (!key || !value || typeof value !== 'object') continue;
    const next = {
      pct: clampPct(value.pct),
      at: Number(value.at) || now
    };
    const old = out[key];
    if (preferNewer && old && Number(old.at) > next.at) continue;
    out[key] = next;
  }
  return normalizeProgress(out, { max: maxProgress });
}

/** 对一次写请求体执行增删改/导入；返回变更后的书架（不负责落盘）。 */
export function applyShelfMutation(current, body = {}, {
  importMode = '',
  now = Date.now(),
  maxItems = MAX_ITEMS,
  maxProgress = MAX_PROGRESS
} = {}) {
  if (body.item) {
    const item = { ...body.item, key: shelfKeyOf(body.item), at: Number(body.item.at) || now };
    current.items = [item, ...current.items.filter((x) => shelfKeyOf(x) !== item.key)]
      .slice(0, maxItems);
  }
  if (Array.isArray(body.items)) {
    current.items = mergeItems(current.items, body.items, {
      preferNewer: importMode === 'merge',
      maxItems,
      now
    });
  }
  if (body.progress && typeof body.progress === 'object') {
    current.progress = mergeProgress(current.progress, body.progress, {
      preferNewer: importMode === 'merge',
      maxProgress,
      now
    });
  }
  if (body.remove) {
    const key = String(body.remove);
    current.items = current.items.filter((x) => shelfKeyOf(x) !== key);
  }
  if (body.clear === true) {
    current.items = [];
    current.progress = {};
  }
  if (importMode === 'replace') {
    current.items = normalizeShelf({ items: body.items || [] }, { maxItems, maxProgress }).items;
    current.progress = normalizeProgress(body.progress || {}, { max: maxProgress });
  }
  current.updatedAt = now;
  return current;
}

function textNorm(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '');
}

/** 收藏时间更新者胜；时间相同则保留标题/歌手/专辑信息更完整的一条。 */
export function pickNewerItem(next, old) {
  const atNext = Number(next?.at) || 0;
  const atOld = Number(old?.at) || 0;
  if (atNext !== atOld) return atNext > atOld ? next : old;
  const richness = (x) => [x?.title, x?.artist, x?.album]
    .filter((v) => String(v ?? '').trim()).length;
  const rn = richness(next);
  const ro = richness(old);
  if (rn !== ro) return rn > ro ? next : old;
  // 完全平手：保留先进入合并的（默认档优先，其余按配置档 id 排序），结果可重复。
  return old;
}

/** 历史进度：最近播放时间更新者胜；时间相同保留百分比更高的一条。 */
export function pickNewerProgress(next, old) {
  const atNext = Number(next?.at) || 0;
  const atOld = Number(old?.at) || 0;
  if (atNext !== atOld) return atNext > atOld ? next : old;
  if (Number(next?.pct) !== Number(old?.pct)) {
    return Number(next.pct) > Number(old.pct) ? next : old;
  }
  return old;
}

function pushOcc(map, key, occ) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(occ);
}

function uniqueProfiles(occ) {
  return [...new Set(occ.map((x) => x.profileId))];
}

/**
 * 把多个配置档的书架合并成一份。
 *
 * 冲突规则（可直接写进产品说明）：
 *   1) 去重键与单档一致：显式 key 优先，否则 `source|id`；
 *   2) 同一键在多个档出现时，收藏条目保留 at（收藏/加入时间）最新的一条；
 *      时间相同保留标题/歌手/专辑更完整的，再相同按固定档序（default 优先、其余 id 升序）；
 *   3) 播放历史按进度项的 at（最近播放时间）取新，时间相同取播放百分比更高者；
 *   4) 仅当同键的时间/标题/进度确实不同才算“冲突”；内容一致的重复只计 duplicates。
 *
 * @param {Array<{profileId:string,data:object}>} snapshots 各档书架（data 可空）
 */
export function mergeProfileSnapshots(snapshots = [], {
  maxItems = SHARED_MAX_ITEMS,
  maxProgress = SHARED_MAX_PROGRESS
} = {}) {
  const ordered = [...snapshots].sort((a, b) => {
    const ra = a.profileId === DEFAULT_PROFILE_ID ? 0 : 1;
    const rb = b.profileId === DEFAULT_PROFILE_ID ? 0 : 1;
    if (ra !== rb) return ra - rb;
    return String(a.profileId).localeCompare(String(b.profileId));
  });

  const itemMap = new Map();
  const progressMap = new Map();
  const itemWinner = new Map();
  const progressWinner = new Map();
  const itemOcc = new Map();
  const progressOcc = new Map();
  let updatedAt = 0;

  for (const snap of ordered) {
    const profileId = snap.profileId || DEFAULT_PROFILE_ID;
    const data = snap.data && typeof snap.data === 'object' ? snap.data : {};
    updatedAt = Math.max(updatedAt, Number(data.updatedAt) || 0);

    for (const raw of Array.isArray(data.items) ? data.items : []) {
      if (!raw || typeof raw !== 'object') continue;
      const key = shelfKeyOf(raw);
      if (!key || key === '|') continue;
      const item = { ...raw, key, at: Number(raw.at) || 0 };
      const old = itemMap.get(key);
      if (!old || pickNewerItem(item, old) === item) {
        itemMap.set(key, item);
        itemWinner.set(key, profileId);
      }
      pushOcc(itemOcc, key, {
        profileId,
        at: item.at,
        title: item.title,
        artist: item.artist,
        album: item.album
      });
    }

    for (const [key, rawValue] of Object.entries(data.progress || {})) {
      if (!key || !rawValue || typeof rawValue !== 'object') continue;
      const value = { pct: clampPct(rawValue.pct), at: Number(rawValue.at) || 0 };
      const old = progressMap.get(key);
      if (!old || pickNewerProgress(value, old) === value) {
        progressMap.set(key, value);
        progressWinner.set(key, profileId);
      }
      pushOcc(progressOcc, key, { profileId, at: value.at, pct: value.pct });
    }
  }

  const items = [...itemMap.values()]
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, maxItems);
  const progress = normalizeProgress(Object.fromEntries(progressMap), { max: maxProgress });

  // 同一部剧的「收藏」和「历史」使用同一个键；计数按键去重，避免一部剧被算成两条冲突。
  const duplicateKeySet = new Set();
  const conflictKeySet = new Set();
  let itemConflictKeys = 0;
  let progressConflictKeys = 0;
  const conflictSamples = [];

  const consider = (key, occ, kind) => {
    if (!occ || occ.length < 2) return;
    duplicateKeySet.add(key);
    const reasons = [];
    const ats = new Set(occ.map((o) => Number(o.at) || 0));
    if (ats.size > 1) reasons.push('time');
    if (kind === 'item') {
      const titles = new Set(occ.map((o) => textNorm(o.title)));
      const artists = new Set(occ.map((o) => textNorm(o.artist)));
      if (titles.size > 1 || artists.size > 1) reasons.push('content');
    } else {
      const pcts = new Set(occ.map((o) => Math.round((Number(o.pct) || 0) * 100) / 100));
      if (pcts.size > 1) reasons.push('progress');
    }
    if (!reasons.length) return;

    if (kind === 'item') itemConflictKeys += 1;
    else progressConflictKeys += 1;
    if (!conflictKeySet.has(key)) {
      conflictKeySet.add(key);
      if (conflictSamples.length < CONFLICT_SAMPLE_LIMIT) {
        conflictSamples.push({
          key,
          kind,
          reasons,
          profiles: uniqueProfiles(occ),
          winnerProfile: kind === 'item' ? itemWinner.get(key) : progressWinner.get(key)
        });
      }
    }
  };

  for (const [key, occ] of itemOcc) consider(key, occ, 'item');
  for (const [key, occ] of progressOcc) consider(key, occ, 'progress');

  return {
    items,
    progress,
    updatedAt,
    stats: shelfStats({ items, progress }),
    counts: {
      items: items.length,
      progress: Object.keys(progress).length,
      duplicateKeys: duplicateKeySet.size,
      conflictKeys: conflictKeySet.size,
      itemConflictKeys,
      progressConflictKeys
    },
    conflicts: conflictSamples
  };
}

export function shelfStats(data = {}) {
  const items = Array.isArray(data.items) ? data.items : [];
  const progress = data.progress && typeof data.progress === 'object' ? data.progress : {};
  return {
    books: items.length,
    reading: Object.keys(progress).length,
    lastAt: items.reduce((max, x) => Math.max(max, Number(x?.at) || 0), 0)
  };
}

/** 共享状态文件的规范化；损坏/缺字段时回退为关闭，避免误把旧文件当成已开启。 */
export function normalizeShareState(raw = {}) {
  const enabled = raw.enabled === true;
  return {
    version: 1,
    enabled,
    enabledAt: typeof raw.enabledAt === 'string' ? raw.enabledAt : '',
    disabledAt: typeof raw.disabledAt === 'string' ? raw.disabledAt : '',
    splitAt: typeof raw.splitAt === 'string' ? raw.splitAt : '',
    mergedAt: typeof raw.mergedAt === 'string' ? raw.mergedAt : '',
    mergedFrom: Array.isArray(raw.mergedFrom)
      ? [...new Set(raw.mergedFrom.map((x) => String(x)).filter(Boolean))].slice(0, 500)
      : [],
    counts: {
      items: Number(raw?.counts?.items) || 0,
      progress: Number(raw?.counts?.progress) || 0,
      duplicateKeys: Number(raw?.counts?.duplicateKeys) || 0,
      conflictKeys: Number(raw?.counts?.conflictKeys) || 0,
      itemConflictKeys: Number(raw?.counts?.itemConflictKeys) || 0,
      progressConflictKeys: Number(raw?.counts?.progressConflictKeys) || 0
    }
  };
}
