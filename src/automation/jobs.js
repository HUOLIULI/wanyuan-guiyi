/**
 * 自动化作业：每件事都必须「可解释、可回退、有上限」。
 *
 * 三条底线，写在这里而不是散在代码里：
 *   1. 只做幂等的事：备份、归位、按体检结论停源。跑两次和跑一次结果一样。
 *   2. 不悄悄删东西：死源只停用不删除，停用记原因，随时能一键恢复。
 *   3. 有数量上限：备份只留 N 份；停源一次最多停一批，避免配置写错时整库被关。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../core/atomic.js';
import { normalizeGroupFields } from '../core/registry.js';
import { loadHealth, runPlayProbe } from '../server/health.js';

const HOUR = 3600_000;

/** 配置快照的文件清单：能改坏、且恢复后需要解释的文件。凭据不进来。 */
export const BACKUP_FILES = Object.freeze([
  'sources.runtime.json',
  'sources.json',
  'modules.json',
  'channels.json',
  'health.json',
  'repo.json',
  'iptv.json',
  'subscriptions.json',
  'profiles.json',
  'epg.json',
  'automation.json'
]);

/** 备份：把「改坏了就回不去」的几份配置打成一份快照，只留最近 N 份。 */
export async function runBackup(ctx, { keep = 7 } = {}) {
  const configDir = ctx.configDir;
  const root = path.join(configDir, 'backups');
  await fs.mkdir(root, { recursive: true });
  const at = Date.now();
  const baseStamp = new Date(at).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // 同一秒可能连续备份两次（例如恢复前自动安全快照紧接手动备份）。
  // 目录名必须唯一，否则第二次会把第一次快照原地覆盖，恢复源就变成了「坏配置本身」。
  let stamp = baseStamp;
  let dir = path.join(root, stamp);
  for (let n = 1; ; n += 1) {
    try {
      await fs.mkdir(dir, { recursive: false });
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      stamp = `${baseStamp}-${n}`;
      dir = path.join(root, stamp);
    }
  }
  const copied = [];
  const wanted = BACKUP_FILES;
  for (const name of wanted) {
    try {
      await fs.copyFile(path.join(configDir, name), path.join(dir, name));
      copied.push(name);
    } catch {
      /* 这个文件还没生成，跳过 */
    }
  }
  await writeJsonAtomic(path.join(dir, 'meta.json'), { at, files: copied });
  // 轮转：只留最近 keep 份，早的先删；目录名就是 ISO 时间，按名排序即按时间
  const dirs = (await fs.readdir(root, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const drop = dirs.slice(0, Math.max(0, dirs.length - keep));
  for (const name of drop) await fs.rm(path.join(root, name), { recursive: true, force: true });
  return { files: copied.length, kept: dirs.length - drop.length, path: path.relative(configDir, dir), dropped: drop.length };
}

/** 分类归位：把字典外的分组退回 userGroup，把空分类按媒体类型补上。 */
export async function runReclassify(ctx) {
  const list = ctx.registry.list();
  const changed = [];
  for (const entry of list) {
    const before = `${entry.group || ''}|${entry.userGroup || ''}`;
    normalizeGroupFields(entry);
    if (`${entry.group || ''}|${entry.userGroup || ''}` !== before) changed.push({ id: entry.id, group: entry.group });
  }
  if (changed.length && ctx.registry.persist) await ctx.registry.save();
  return { scanned: list.length, changed: changed.length, sample: changed.slice(0, 5) };
}

/**
 * 判定「这条源是不是真的死了」。
 * 只看体检记录里的硬指标：搜索 0 条且正文 0 字。
 * 站点临时抽风、需要 WebView、没体检过的，一律不动 —— 停错了比没停更麻烦。
 */
export function looksDead(record) {
  if (!record || record.ok !== false) return false;
  if (record.needsWebview) return false;
  const search = Number(record.search || 0);
  const body = Number(record.body || 0);
  return search === 0 && body === 0;
}

/** 连续两次体检都判死才停用：单次失败可能只是站点当时挂了。 */
export async function runQuarantine(ctx, { state = {}, maxPerRun = 50 } = {}) {
  const health = await loadHealth(ctx);
  const fails = { ...(state.quarantineFails || {}) };
  const entries = ctx.registry.list({ enabled: true });
  const disabled = [];
  let waiting = 0;
  const now = Date.now();
  for (const entry of entries) {
    const rec = health.sources?.[entry.id];
    // 太久以前的体检结论不算数：半年前的死源可能已经换了域名
    const fresh = rec && rec.at && now - rec.at < 30 * 24 * HOUR;
    if (fresh && looksDead(rec)) {
      fails[entry.id] = (fails[entry.id] || 0) + 1;
      if (fails[entry.id] >= 2 && disabled.length < maxPerRun) {
        ctx.registry.setEnabled(entry.id, false, { by: 'automation', reason: 'quarantine' });
        ctx.registry.patch(entry.id, {
          quarantined: { at: now, reason: `连续 ${fails[entry.id]} 次体检搜索与正文均为空`, auto: true }
        });
        ctx.gateway?.invalidate?.(entry.id);
        disabled.push({ id: entry.id, name: entry.name });
        delete fails[entry.id];
      } else {
        waiting += 1;
      }
    } else {
      delete fails[entry.id];
    }
  }
  if (disabled.length && ctx.registry.persist) await ctx.registry.save();
  return { checked: entries.length, disabled: disabled.length, waiting, sample: disabled.slice(0, 5), fails };
}

/** 一键恢复：把被自动停用的源全部放回来（人工停用的不动）。 */
export async function runRestoreQuarantined(ctx) {
  const list = ctx.registry.list().filter((e) => e.quarantined && e.enabled === false);
  for (const entry of list) {
    ctx.registry.setEnabled(entry.id, true, { by: 'automation', reason: '', clearQuarantine: true });
    const live = ctx.registry.get(entry.id);
    if (live) delete live.quarantined;
    ctx.gateway?.invalidate?.(entry.id);
  }
  if (list.length && ctx.registry.persist) await ctx.registry.save();
  return { restored: list.length, ids: list.map((e) => e.id) };
}

/** 上游同步：和内置自动同步同一个入口，重复开时直接拒绝，避免两边同时拉。 */
export async function runSync(ctx) {
  if (!ctx.repo) throw new Error('源仓库未启用');
  if (ctx.repo.config?.repo?.autoSyncMinutes > 0) {
    throw new Error('内置自动同步已开启（repo.autoSyncMinutes），别在两处同时拉');
  }
  const r = await ctx.repo.sync({ deep: false });
  return { added: r?.added ?? r?.total ?? 0, upstreams: ctx.repo.listUpstreams().length };
}

/** 播放复检：每次只补最久没验的 40 条，避免一天把站点全打一遍。 */
export async function runPlayRecheck(ctx, { limit = 40, concurrency = 3 } = {}) {
  const r = await runPlayProbe(ctx, { limit, concurrency });
  return {
    tested: r.total,
    ok: r.ok,
    fail: r.fail,
    skipped: r.skipped,
    remaining: r.remaining,
    sample: r.rows.slice(0, 5).map((x) => ({ name: x.name, status: x.status }))
  };
}

/**
 * 节目单刷新：按最久没更新的顺序补，一次最多 5 个，单个失败不拖垮整批。
 * 失败时 EpgManager 会保留旧缓存并把错误写在源行，下一轮继续试。
 */
export async function runEpgRefresh(ctx, { limit = 5 } = {}) {
  const epg = ctx.iptv?.epg;
  // 直播默认不启用：作业仍按时跑，但不能把「没开这个功能」记成失败
  if (!epg) return { kind: 'epg', skippedReason: 'IPTV 未启用', total: 0, attempted: 0, refreshed: [], failed: [] };
  const now = Date.now();
  const FRESH_MS = 6 * HOUR;
  // 按「最近一次确认」排：304 也算确认过，否则同一份没变的源会被每轮反复排到最前
  const confirmedAt = (s) => Number(s.checkedAt) || Number(s.updatedAt) || 0;
  const list = epg.listSources(now).filter((s) => s.enabled).sort((a, b) => confirmedAt(a) - confirmedAt(b));
  // 连败退避中的源不试：坏上游每轮都打一次只会白等超时
  const backoff = list.filter((s) => s.backoff).length;
  // 开机时调度器会把新作业当成到期：6 小时内刚确认过的源不再下载，避免每次重启都拉 9MB
  const due = list.filter((s) => !s.backoff && (!confirmedAt(s) || s.error || now - confirmedAt(s) >= FRESH_MS || s.stale));
  const batch = due.slice(0, Math.max(1, Number(limit) || 5));
  const refreshed = [];
  const failed = [];
  for (const s of batch) {
    try {
      const r = await epg.refresh(s.id);
      refreshed.push({
        id: s.id,
        name: r?.name || s.name,
        channels: r?.channels || 0,
        programmes: r?.programmes || 0,
        notModified: Boolean(r?.notModified)
      });
    } catch (err) {
      failed.push({ id: s.id, name: s.name, error: String(err.message || err) });
    }
  }
  return {
    total: list.length,
    skipped: list.length - batch.length,
    backoff,
    attempted: batch.length,
    refreshed,
    failed,
    sample: refreshed.slice(0, 5).map((x) => ({ name: x.name, channels: x.channels }))
  };
}

/**
 * 直播源自动重拉：按「最久没确认」补，一次最多 5 个。
 * 304/同内容只更新确认时间；上游骤减会被 IptvManager 拦下并保留旧表。
 */
export async function runIptvRefresh(ctx, { limit = 5 } = {}) {
  const iptv = ctx.iptv;
  // 直播默认不启用：作业仍按时跑，但不能把「没开这个功能」记成失败
  if (!iptv) return { kind: 'iptv', skippedReason: 'IPTV 未启用', total: 0, attempted: 0, changed: 0, unchanged: 0, refreshed: [], failed: [] };
  const now = Date.now();
  const FRESH_MS = 6 * HOUR;
  const confirmedAt = (s) => Number(s.checkedAt) || Date.parse(s.lastSync || '') || 0;
  const list = iptv.listSources().filter((s) => s.enabled).sort((a, b) => confirmedAt(a) - confirmedAt(b));
  // 连败退避中的源不试：坏上游每轮都打一次只会白等超时
  const backoff = list.filter((s) => s.backoff).length;
  const due = list.filter((s) => !s.backoff && (!confirmedAt(s) || s.error || now - confirmedAt(s) >= FRESH_MS));
  const batch = due.slice(0, Math.max(1, Number(limit) || 5));
  const refreshed = [];
  const failed = [];
  for (const s of batch) {
    try {
      const r = await iptv.refresh(s.id);
      refreshed.push({
        id: s.id,
        name: r?.name || s.name,
        channels: r?.channels || 0,
        notModified: Boolean(r?.notModified)
      });
    } catch (err) {
      failed.push({ id: s.id, name: s.name, error: String(err.message || err) });
    }
  }
  return {
    kind: 'iptv',
    total: list.length,
    skipped: list.length - batch.length,
    backoff,
    attempted: batch.length,
    changed: refreshed.filter((x) => !x.notModified).length,
    unchanged: refreshed.filter((x) => x.notModified).length,
    refreshed,
    failed,
    sample: refreshed.slice(0, 5).map((x) => ({ name: x.name, channels: x.channels }))
  };
}

/** 消费 AI 修源队列：只修上次排队的，不重新扫全量；修完深探，过了才算出证据。 */
export async function runAiQueue(ctx, { limit = 5 } = {}) {
  if (!ctx.ai?.processQueue) throw new Error('AI 助手未启用');
  const r = await ctx.ai.processQueue({ limit });
  return {
    total: r.total,
    repaired: r.repaired,
    verified: r.verified,
    failed: r.failed,
    siteDown: r.siteDown,
    queue: r.queue
  };
}

/** 作业清单：默认值写在这里，界面只负责展示和开关。 */
export const JOBS = [
  {
    id: 'backup',
    title: '配置备份',
    desc: '把运行时源表、模块表、出口开关打成快照，保留 7 份；改坏了能直接拷回去',
    everyHours: 24,
    enabled: true,
    run: runBackup
  },
  {
    id: 'reclassify',
    title: '分类归位',
    desc: '字典外的分组退回 userGroup，空分类按媒体类型补齐，防止分类越用越杂',
    everyHours: 24,
    enabled: true,
    run: runReclassify
  },
  {
    id: 'quarantine',
    title: '自动停用死源',
    desc: '连续 2 次体检「搜不到且没正文」才停用（只停不删，可一键恢复）；默认关，先看几轮体检再开',
    everyHours: 24,
    enabled: false,
    run: runQuarantine
  },
  {
    id: 'playrecheck',
    title: '播放复检',
    desc: '每次补验最久没验的 40 条音视频源，优先没播放证据的；只写播放字段，不改源。开启后每 24 小时跑一次',
    everyHours: 24,
    enabled: false,
    run: runPlayRecheck
  },
  {
    id: 'epgrefresh',
    title: '节目单刷新',
    desc: '每 12 小时刷新启用的 XMLTV 节目单，一次最多 5 个源；失败保留旧缓存，过期 48 小时会在面板标红',
    everyHours: 12,
    enabled: true,
    run: runEpgRefresh
  },
  {
    id: 'airepair',
    title: 'AI 修源队列',
    desc: '每次消费 5 条排队中的坏源，修完深探；过了标 verified，站点坏标 site。默认关',
    everyHours: 24,
    enabled: false,
    run: runAiQueue
  },
  {
    id: 'iptvrefresh',
    title: '直播源重拉',
    desc: '每 12 小时按最久没确认的顺序重拉 5 个直播上游；304/同内容只记确认时间，上游频道骤减保留旧表',
    everyHours: 12,
    enabled: true,
    run: runIptvRefresh
  },
  {
    id: 'sync',
    title: '上游同步',
    desc: '定时拉源仓库更新；已开内置自动同步时会拒绝执行，避免两个定时器抢同一个仓库',
    everyHours: 24,
    enabled: false,
    run: runSync
  }
];

export const JOB_IDS = JOBS.map((j) => j.id);
