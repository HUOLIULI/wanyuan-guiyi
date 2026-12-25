/**
 * 修复历史与停用解释的只读聚合（V37）。
 *
 * 数据口径（不新建第二套历史文件）：
 *   1. AI 队列 config/ai-queue.json：每个源的 runs[] 是实际执行明细，
 *      旧队列没有 runs 时用当前 status/note/updatedAt 合成一条“最近状态”；
 *   2. 源条目 repaired 字段：确定性规则修复写回的字段、操作者、时间、快照路径；
 *   3. config/repairs/*.json：修复前快照，也是既有回滚接口的数据源。
 * 每个源的快照文件只有一份（按源 id 覆盖），因此它只能表示“最近一次修复前”，
 * 更早的规则修复轮次若没有进 runs，无法从现有字段还原——这是已知边界。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeEnabledState } from '../core/enabled-state.js';

export const CATVOD_ENGINE = 'catvod';

export const RESULT_LABELS = Object.freeze({
  verified: '修复并复验通过',
  repaired: '修复动作完成（复验未完全通过/未复验）',
  applied: '规则已写回（写入时校验通过，后续以体检为准）',
  success: '成功',
  failed: '修复失败',
  error: '执行异常',
  network: '网络/源站故障，未改规则',
  'network-retry': '网络故障，退避复测中',
  'isolated-network': '网络连续失败，已隔离停用',
  approval: '需要人工放行（信任闸）',
  skipped: '跳过：无需或暂不能自动修',
  planned: '预演：未实际执行',
  'would-isolate-network': '预演：达到隔离条件（未实际停用）',
  unknown: '结果未知（旧数据未记录执行结果）',
  snapshot: '修复前快照（是否成功未持久化）'
});

/** 前端结果筛选的分组；具体 outcome 保留在 row.result。 */
export const RESULT_GROUPS = Object.freeze({
  success: ['verified', 'repaired', 'applied', 'success'],
  failed: ['failed', 'error', 'network', 'network-retry', 'isolated-network', 'approval'],
  skipped: ['skipped', 'planned', 'would-isolate-network', 'unknown', 'snapshot']
});

export const STOP_REASONS = Object.freeze({
  manual: {
    label: '人工停用',
    tone: 'warn',
    desc: '管理员手动停用了这条源。重新启用不会清除源配置、凭证或修复记录。'
  },
  patrol: {
    label: '巡检连续失败停用',
    tone: 'bad',
    desc: '巡检任务按连续失败阈值自动停用；恢复前建议先重测，确认站点恢复后再启用，否则可能被再次停用。'
  },
  quarantine: {
    label: '自动隔离',
    tone: 'bad',
    desc: '连续体检失败（常见为搜索/正文为空，或 AI 修复判定网络不可达）后被隔离。隔离证据与时间见下方，确认恢复后可解除隔离并启用。'
  },
  probe: {
    label: '入库探活未通过',
    tone: 'warn',
    desc: '源导入、订阅拉取或自动入库时探活失败，未通过的源默认停用。地址、鉴权或站点恢复后，重测通过再启用。'
  },
  prune: {
    label: '清理任务停用',
    tone: 'muted',
    desc: '清理/瘦身任务把长期失效或重复的来源停用。若仍需要该源，重测后恢复；确认无用可删除。'
  },
  merged: {
    label: '重复源已合并',
    tone: 'muted',
    desc: '重复源合并后，旧条目被停用并保留到主源的别名关系（aliasOf）。直接恢复旧条目可能再次产生重复，通常应查看主源或取消合并。'
  },
  legacy: {
    label: '旧版本停用：原因未记录',
    tone: 'muted',
    desc: '该源由旧版本写入，只保留 enabled=false，没有 reason/by/at。无法推断当时的停用原因，请以最近体检和错误信息为准。'
  }
});

const BY_LABEL = Object.freeze({
  admin: '管理员',
  'ai-repair': 'AI 修源',
  ai: 'AI 修源',
  automation: '自动巡检/隔离',
  patrol: '巡检任务',
  prune: '清理任务',
  merge: '合并去重',
  legacy: '旧版本迁移',
  pool: '源池操作',
  revive: '人工恢复'
});

function timeOf(value) {
  if (!value) return 0;
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

function iso(value) {
  const t = timeOf(value);
  return t ? new Date(t).toISOString() : '';
}

/** 把 run.before/after 的体检状态、启停状态和 reason 压成一行可展示文本。 */
function stateSummary(state) {
  if (!state || typeof state !== 'object') return '';
  const parts = [];
  if (state.status) parts.push(String(state.status));
  if (state.enabled === false) parts.push('停用');
  else if (state.enabled === true) parts.push('启用');
  if (state.reason) parts.push(String(state.reason));
  return parts.join(' · ');
}

function isCatvod(entry) {
  return String(entry?.engine || '').toLowerCase() === CATVOD_ENGINE;
}

function isRuleEngine(entry) {
  const e = String(entry?.engine || '');
  return e.startsWith('legado') || e === 'json-rule';
}

function actionLabelOf(run, repaired) {
  run = run || {};
  repaired = repaired || null;
  if (run.repairKind === 'host' || isCatvod({ engine: run.engine })) return '猫源宿主级修复';
  const by = String(repaired?.by || run.action || '');
  if (by.includes('toc')) return '目录规则修复';
  if (by.includes('content')) return '正文规则修复';
  if (by.includes('rule') || run.repairKind === 'rule') return '采集规则修复/重建';
  if (run.result === 'verified' || run.result === 'repaired') return 'AI 规则修复';
  return '修复执行';
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 读取 config/repairs 下的快照索引（文件名 → 解析内容）。 */
async function readSnapshotIndex(configDir) {
  const dir = path.join(configDir || 'config', 'repairs');
  const map = new Map();
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return { dir, map };
  }
  for (const name of files) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    const data = await readJsonFile(full);
    if (!data || !data.id) continue;
    map.set(String(data.id), {
      id: String(data.id),
      at: iso(data.at),
      file: name,
      relative: path.posix.join('repairs', name),
      raw: data.raw ?? null
    });
  }
  return { dir, map };
}

function queueItems(queue) {
  if (!queue) return [];
  if (typeof queue.list === 'function') {
    const r = queue.list();
    if (Array.isArray(r?.rows)) return r.rows;
  }
  if (queue.state && queue.state.items && typeof queue.state.items === 'object') {
    return Object.values(queue.state.items);
  }
  return [];
}

function resultMatches(rowResult, filter) {
  if (!filter || filter === 'all') return true;
  if (RESULT_GROUPS[filter]) return RESULT_GROUPS[filter].includes(rowResult);
  return rowResult === filter;
}

/**
 * 聚合修复历史。
 * @param {object} o
 * @param {object} o.registry Registry 实例（getRaw 取合并别名原始条目）
 * @param {object} o.queue RepairQueue 实例
 * @param {string} o.configDir
 * @param {number} [o.limit=200]
 * @param {number} [o.offset=0]
 * @param {string} [o.sourceId] 精确源 id
 * @param {string} [o.source] id/名称模糊搜索
 * @param {string} [o.result] 结果分组或精确 outcome
 * @param {string} [o.engine] 引擎精确匹配
 * @param {string} [o.q] 同 source 的别名查询
 */
export async function buildRepairHistory(o = {}) {
  const {
    registry = null,
    queue = null,
    configDir = 'config',
    limit = 200,
    offset = 0,
    sourceId = '',
    source = '',
    result = '',
    engine = '',
    q = ''
  } = o;

  const { map: snapshots } = await readSnapshotIndex(configDir);
  const rows = [];
  const repairedByKey = new Map(); // id -> 尚未与队列/快照合并的 repaired 行

  const entryOf = (id) => {
    if (!registry) return null;
    return (typeof registry.getRaw === 'function' ? registry.getRaw(id) : registry.get?.(id)) || null;
  };

  const snapshotFor = (id, repaired) => {
    const byId = snapshots.get(id);
    if (byId) return byId;
    const rel = String(repaired?.snapshot || '').replace(/\\/g, '/');
    if (rel) {
      const base = path.basename(rel);
      for (const snap of snapshots.values()) {
        if (snap.file === base || snap.relative === rel) return snap;
      }
    }
    return null;
  };

  const baseRow = (id, entry, extra = {}) => {
    const snap = extra.snapshot || snapshotFor(id, entry?.repaired);
    return {
      rowKey: extra.rowKey || `row:${id}:${extra.at || ''}:${Math.random().toString(36).slice(2, 8)}`,
      sourceId: id,
      sourceName: entry?.name || extra.sourceName || '',
      engine: entry?.engine || extra.engine || '',
      repairKind: extra.repairKind || (isCatvod(entry) ? 'host' : 'rule'),
      at: extra.at || '',
      durationMs: Number.isFinite(extra.durationMs) ? extra.durationMs : null,
      action: extra.action || '',
      actionLabel: extra.actionLabel || '',
      actions: Array.isArray(extra.actions) ? extra.actions : [],
      beforeStatus: extra.beforeStatus ?? null,
      afterStatus: extra.afterStatus ?? null,
      // 新队列 run 保存完整前后快照；旧队列/快照没有时为空字符串，前端显式标“未持久化”。
      beforeState: extra.beforeState || stateSummary(extra.before),
      afterState: extra.afterState || stateSummary(extra.after),
      result: extra.result || 'unknown',
      resultLabel: RESULT_LABELS[extra.result] || extra.result || '未知',
      error: extra.error || '',
      by: extra.by || entry?.repaired?.by || '',
      fields: extra.fields || null,
      backupKeys: extra.backupKeys || null,
      snapshot: snap?.relative || entry?.repaired?.snapshot || '',
      snapshotFile: snap?.file || '',
      rollbackable: Boolean(snap) || Boolean(entry?.repaired?.backup) || Boolean(entry?.repaired?.snapshot),
      rollbackPath: snap || entry?.repaired?.snapshot ? `/api/v1/sources/${encodeURIComponent(id)}/rollback` : '',
      rollbackNote: isCatvod(entry)
        ? '猫源宿主修复不改采集规则；如存在更早的规则快照，可回滚规则字段。bundle 版本请走猫源信任历史。'
        : '复用既有回滚接口：恢复最近一次修复前快照（config/repairs 下的按源 id 快照）。',
      evidence: Array.isArray(extra.evidence) ? extra.evidence : [],
      sourceExists: Boolean(entry),
      sourceEnabled: entry ? entry.enabled !== false : null,
      sourceReason: entry?.reason || '',
      mergedAlias: Boolean(entry?.aliasOf),
      updatedAt: extra.updatedAt || extra.at || ''
    };
  };

  // 1) 队列执行明细 + 旧队列合成行
  for (const item of queueItems(queue)) {
    const id = String(item.id || '');
    if (!id) continue;
    const entry = entryOf(id);
    const runs = Array.isArray(item.runs) ? item.runs : [];
    if (runs.length) {
      for (const run of runs) {
        const row = baseRow(id, entry, {
          rowKey: `qrun:${id}:${run.at || ''}:${run.result || ''}`,
          at: run.at || item.updatedAt,
          durationMs: run.durationMs,
          action: run.repairKind === 'host' ? 'catvod-host' : (run.action || 'ai-rule'),
          actionLabel: actionLabelOf(run, null),
          actions: run.actions,
          before: run.before,
          after: run.after,
          beforeStatus: run.before?.status || null,
          afterStatus: run.after?.status || item.status || null,
          result: run.result || item.status || 'unknown',
          error: run.error || run.detail || item.lastError || item.note || '',
          by: run.repairKind === 'host' ? 'ai-repair' : (item.attempts ? 'ai-repair' : ''),
          evidence: run.evidence,
          updatedAt: item.updatedAt,
          repairKind: run.repairKind || item.repairKind || ''
        });
        // 规则 run 与同一次写回的 repaired 合并（时间窗 10s，且都是规则通道）。
        const rep = repairedByKey.get(id);
        if (rep && row.repairKind !== 'host' && timeOf(row.at) && Math.abs(timeOf(row.at) - timeOf(rep.at)) <= 10_000) {
          mergeRepairedInto(row, rep);
          repairedByKey.delete(id);
        }
        rows.push(row);
      }
    } else {
      const result = queueStatusToResult(item.status);
      rows.push(baseRow(id, entry, {
        rowKey: `qitem:${id}:${item.updatedAt || ''}`,
        at: item.updatedAt || item.createdAt,
        action: item.repairKind === 'host' ? 'catvod-host' : 'ai-queue',
        actionLabel: item.repairKind === 'host' ? '猫源宿主修复（旧队列仅保留状态）' : 'AI 修复队列（旧记录）',
        actions: item.note ? [{ name: item.status || 'queue', label: item.status || '队列状态', ok: ['verified', 'repaired'].includes(item.status), detail: item.note }] : [],
        afterStatus: item.status || '',
        afterState: item.status ? String(item.status) : '',
        result,
        error: item.lastError || item.note || '',
        evidence: item.evidence ? [item.evidence] : [],
        updatedAt: item.updatedAt,
        repairKind: item.repairKind || ''
      }));
    }
  }

  // 2) 源条目 repaired（当前保留的最近一次规则写回）
  const registryEntries = registry && typeof registry.list === 'function' ? registry.list() : [];
  for (const entry of registryEntries) {
    if (!entry?.repaired || typeof entry.repaired !== 'object') continue;
    const rep = entry.repaired;
    const row = baseRow(entry.id, entry, {
      rowKey: `repaired:${entry.id}:${rep.at || ''}`,
      at: rep.at,
      action: `rule:${String(rep.by || '')}`,
      actionLabel: actionLabelOf(null, rep),
      actions: [{
        name: String(rep.by || 'rule'),
        label: actionLabelOf(null, rep),
        ok: true,
        detail: `写回字段：${Object.keys(rep.fields || {}).join('、') || '未记录'}`
      }],
      result: 'applied',
      error: '',
      by: rep.by || '',
      fields: rep.fields && typeof rep.fields === 'object' ? rep.fields : null,
      backupKeys: rep.backup && typeof rep.backup === 'object' ? Object.keys(rep.backup) : null,
      updatedAt: rep.at,
      repairKind: 'rule'
    });
    // 先暂存；若队列 run 已合并则丢弃，否则直接入列。
    if (!rows.some((r) => r.rowKey === row.rowKey)) {
      repairedByKey.set(entry.id, row);
      rows.push(row);
    }
  }

  // 3) 快照文件：没有被 repaired 行引用时，作为“修复前快照”单列。
  const attachedSnapshots = new Set(rows.map((r) => r.snapshotFile).filter(Boolean));
  for (const snap of snapshots.values()) {
    if (attachedSnapshots.has(snap.file)) continue;
    const entry = entryOf(snap.id);
    const row = baseRow(snap.id, entry, {
      rowKey: `snapshot:${snap.id}:${snap.at}`,
      at: snap.at,
      action: 'pre-repair-snapshot',
      actionLabel: '修复前快照（结果未持久化）',
      result: 'snapshot',
      by: entry?.repaired?.by || '',
      updatedAt: snap.at,
      repairKind: entry && isCatvod(entry) ? 'host' : 'rule'
    });
    rows.push(row);
  }

  // 时间倒序；缺失时间的排最后。
  rows.sort((a, b) => timeOf(b.at) - timeOf(a.at) || String(a.sourceId).localeCompare(String(b.sourceId)));

  const fuzzy = String(q || source || '').trim().toLowerCase();
  const filtered = rows.filter((r) => {
    if (sourceId && r.sourceId !== String(sourceId)) return false;
    if (engine && r.engine !== String(engine)) return false;
    if (!resultMatches(r.result, result)) return false;
    if (fuzzy) {
      const hay = `${r.sourceId} ${r.sourceName} ${r.engine} ${r.actionLabel} ${r.error}`.toLowerCase();
      if (!hay.includes(fuzzy)) return false;
    }
    return true;
  });

  const total = filtered.length;
  const off = Math.max(0, Number(offset) || 0);
  const lim = Math.min(500, Math.max(1, Number(limit) || 200));
  return {
    items: filtered.slice(off, off + lim),
    total,
    limit: lim,
    offset: off,
    filters: { sourceId, source: source || q, result, engine },
    note: '历史由 AI 队列 runs、源条目 repaired、config/repairs 快照聚合；旧队列/快照不保存每次修复的耗时与修前状态，缺失字段为 null。'
  };
}

function mergeRepairedInto(target, repRow) {
  target.fields = repRow.fields;
  target.backupKeys = repRow.backupKeys;
  target.snapshot = repRow.snapshot;
  target.snapshotFile = repRow.snapshotFile;
  target.rollbackable = target.rollbackable || repRow.rollbackable;
  target.rollbackPath = target.rollbackPath || repRow.rollbackPath;
  if (!target.by) target.by = repRow.by;
  if (!target.actionLabel || target.actionLabel === '修复执行') target.actionLabel = repRow.actionLabel;
  if (repRow.actions?.length) {
    target.actions = target.actions.concat(repRow.actions);
  }
  target.evidence = Array.from(new Set([...(target.evidence || []), ...(repRow.evidence || [])]));
}

function queueStatusToResult(status) {
  switch (status) {
    case 'verified': return 'verified';
    case 'repaired': return 'repaired';
    case 'failed': return 'failed';
    case 'site': return 'network';
    case 'skipped': return 'skipped';
    case 'queued':
    case 'repairing':
    case 'diagnosed': return 'unknown';
    default: return 'unknown';
  }
}

/** 读体检结果（config/health.json；兼容旧 cwd/.runtime/health.json）。 */
export async function readHealthSnapshot(ctx = {}) {
  const candidates = [];
  const dir = ctx.configDir || 'config';
  candidates.push(path.join(dir, 'health.json'));
  candidates.push(path.resolve(process.cwd(), '.runtime', 'health.json'));
  for (const file of candidates) {
    const data = await readJsonFile(file);
    if (data && typeof data === 'object' && data.sources && typeof data.sources === 'object') {
      return { file, at: iso(data.updatedAt) || '', sources: data.sources };
    }
  }
  return { file: '', at: '', sources: {} };
}

/** 读自动化隔离连续失败计数（config/automation.json 的 quarantineFails）。 */
export async function readAutomationFails(ctx = {}) {
  const file = path.join(ctx.configDir || 'config', 'automation.json');
  const data = await readJsonFile(file);
  return data?.quarantineFails && typeof data.quarantineFails === 'object' ? data.quarantineFails : {};
}

function healthSummary(row = {}) {
  const parts = [];
  if (row.status) parts.push(String(row.status));
  if (row.error || row.playError) parts.push(String(row.error || row.playError).slice(0, 200));
  if (Number.isFinite(Number(row.search))) parts.push(`搜索 ${row.search}`);
  if (Number.isFinite(Number(row.body))) parts.push(`正文 ${row.body}`);
  if (Number.isFinite(Number(row.chapters))) parts.push(`章节 ${row.chapters}`);
  return parts.join('；');
}

function reasonSuggestions(ctx) {
  const {
    id, engine, reason, isCat, isRule, failKinds = [],
    hasSnapshot, mergedTarget = null, mergedName = ''
  } = ctx;
  const enc = encodeURIComponent(id);
  const post = (label, desc, url, body, extra = {}) => ({
    key: extra.key || 'action',
    label,
    desc,
    method: extra.method || 'POST',
    path: url,
    body: body || {},
    tone: extra.tone || 'primary',
    disabled: Boolean(extra.disabled),
    ...extra
  });

  const retest = post('立即重测', '用默认关键词重跑搜索/详情/播放等链路，刷新最后错误与连续失败证据。',
    `/api/v1/sources/${enc}/test`, { keyword: '测试' }, { key: 'retest' });
  const enable = post('恢复启用', '重新启用该源；手动启用会同时清除巡检/隔离标记（合并别名除外）。',
    `/api/v1/sources/${enc}`, { enabled: true }, { key: 'enable', method: 'PATCH' });
  const isolate = post('确认隔离', '网络/持续故障且暂不修复时，写入隔离原因与证据；之后可在本页恢复。',
    `/api/v1/sources/${enc}/isolate`, { reason: '人工确认持续故障，从停用解释页隔离' },
    { key: 'isolate', tone: 'danger' });
  const remove = post('删除源', '确认无法恢复、重复或长期失效后删除。删除后不能用本页回滚（修复快照仍在磁盘）。',
    `/api/v1/sources/${enc}`, {}, { key: 'delete', method: 'DELETE', tone: 'danger' });
  const rollback = post('回滚最近修复', '复用既有回滚接口，恢复最近一次修复前的采集规则快照。',
    `/api/v1/sources/${enc}/rollback`, {}, { key: 'rollback', tone: 'warn', disabled: !hasSnapshot });

  const catRepair = post('宿主级修复', '只允许重下 bundle、刷新站点表、重启宿主、重放已声明补丁；网络故障会隔离而不是假装修好。',
    `/api/v1/sources/${enc}/repair-catvod`, {}, { key: 'catvod-repair', disabled: !isCat });
  const aiFix = post('AI 修复采集规则', '重建 Legado/采集 JSON 的解析规则；猫源不能走这条通道。',
    '/api/v1/ai/fix', { id, keyword: '测试' }, { key: 'ai-fix', disabled: !isRule });
  const tocFix = post('修复目录规则', '针对目录/章节解析失败执行确定性规则修复。',
    `/api/v1/sources/${enc}/repair-toc`, { keyword: '测试' }, { key: 'repair-toc', disabled: !isRule || !failKinds.includes('toc') });
  const contentFix = post('修复正文规则', '针对正文/播放解析失败执行确定性规则修复。',
    `/api/v1/sources/${enc}/repair-content`, { keyword: '测试' }, { key: 'repair-content', disabled: !isRule || !failKinds.includes('content') });

  const repairSet = [];
  if (isCat) repairSet.push(catRepair);
  else if (isRule) {
    if (failKinds.includes('toc')) repairSet.push(tocFix);
    if (failKinds.includes('content')) repairSet.push(contentFix);
    if (!repairSet.length) repairSet.push(aiFix);
  }

  const viewTarget = mergedTarget ? {
    key: 'view-target',
    label: `查看主源解释`,
    desc: `该条目已合并到「${mergedName || mergedTarget}」。`,
    method: 'GET',
    path: `/api/v1/sources/${encodeURIComponent(mergedTarget)}/why`,
    deepLink: `#sources/why/${mergedTarget}`,
    body: {},
    tone: 'ghost'
  } : null;
  const unmerge = mergedTarget ? post('取消合并（恢复旧条目）', '仅在确认合并错误时使用；旧条目会恢复为独立源。',
    '/api/v1/pool/unmerge', { id }, { key: 'unmerge', tone: 'warn' }) : null;

  switch (reason) {
    case 'manual':
      return [enable, retest, ...repairSet, rollback, remove].filter(Boolean);
    case 'patrol':
      return [retest, enable, ...repairSet, isolate, remove];
    case 'quarantine':
      return [retest, enable, ...repairSet, remove];
    case 'probe':
      return [retest, enable, remove];
    case 'prune':
      return [retest, enable, remove];
    case 'merged':
      return [viewTarget, unmerge, remove].filter(Boolean);
    case 'legacy':
      return [retest, enable, ...repairSet, remove];
    default:
      // 启用中（reason 为空）
      return [retest, ...repairSet, rollback, remove].filter(Boolean);
  }
}

/**
 * 构造单源停用解释。字段缺失时明确为 null/[]，不编造失败次数或恢复事件。
 */
export function buildSourceWhy(input = {}) {
  const {
    entry,
    registry = null,
    healthRow = null,
    quarantineFails = null,
    auditRows = [],
    queueItem = null,
    now = Date.now()
  } = input;
  if (!entry) {
    const err = new Error('源不存在');
    err.code = 'NOT_FOUND';
    err.statusCode = 404;
    throw err;
  }
  const id = String(entry.id || '');
  const state = normalizeEnabledState(entry) || {
    enabled: entry.enabled !== false,
    reason: entry.enabled === false ? 'legacy' : '',
    by: entry.by || '',
    at: entry.at || ''
  };
  const reason = state.reason || (state.enabled === false ? 'legacy' : '');
  const quarantine = entry.quarantined && typeof entry.quarantined === 'object' ? {
    at: iso(entry.quarantined.at),
    reason: String(entry.quarantined.reason || ''),
    auto: entry.quarantined.auto !== false,
    source: String(entry.quarantined.source || '')
  } : null;
  const manualQuarantine = reason === 'quarantine' && quarantine && quarantine.auto === false;
  const meta = STOP_REASONS[reason] || (state.enabled ? {
    label: '启用中', tone: 'ok', desc: '当前没有停用原因；下方仍可查看最近体检、修复与合并证据。'
  } : STOP_REASONS.legacy);
  const reasonLabel = manualQuarantine ? '人工隔离' : meta.label;
  const reasonDesc = manualQuarantine
    ? '管理员手动确认隔离；当前统一状态码仍是 quarantine，但这不等同于巡检自动隔离。隔离证据、操作者与时间见下方，确认恢复后可解除隔离并启用。'
    : meta.desc;

  const targetId = entry.aliasOf ? String(entry.aliasOf) : '';
  const targetEntry = targetId && registry?.get ? registry.get(targetId) : null;
  const merge = targetId ? {
    targetId,
    targetName: targetEntry?.name || '',
    at: iso(state.at),
    by: state.by,
    wasEnabledBeforeMerge: entry.aliasWasEnabled !== false
  } : null;

  const repaired = entry.repaired && typeof entry.repaired === 'object' ? {
    at: iso(entry.repaired.at),
    by: String(entry.repaired.by || ''),
    fields: Object.keys(entry.repaired.fields || {}),
    hasBackup: Boolean(entry.repaired.backup),
    snapshot: String(entry.repaired.snapshot || '')
  } : null;

  const failCount = Number.isFinite(Number(quarantineFails?.[id]))
    ? Number(quarantineFails[id])
    : (Number.isFinite(Number(healthRow?.failCount)) ? Number(healthRow.failCount) : null);

  const evidence = {
    lastError: String(healthRow?.error || healthRow?.playError || entry.lastError || '').slice(0, 800),
    failCount,
    health: healthRow ? {
      at: iso(healthRow.at || healthRow.checkedAt),
      status: String(healthRow.status || ''),
      ok: healthRow.ok,
      search: healthRow.search ?? null,
      body: healthRow.body ?? null,
      chapters: healthRow.chapters ?? null,
      playError: String(healthRow.playError || '').slice(0, 500)
    } : null,
    quarantine,
    merge,
    repair: repaired,
    queue: queueItem ? {
      status: String(queueItem.status || ''),
      attempts: Number(queueItem.attempts) || 0,
      cause: String(queueItem.cause || ''),
      note: String(queueItem.note || '').slice(0, 500),
      lastError: String(queueItem.lastError || '').slice(0, 500),
      updatedAt: iso(queueItem.updatedAt)
    } : null,
    audit: Array.isArray(auditRows) ? auditRows.slice(0, 20).map((a) => ({
      at: iso(a.at),
      action: String(a.action || ''),
      actor: String(a.actor || ''),
      detail: String(a.detail || '').slice(0, 300),
      result: String(a.result || '')
    })) : []
  };

  const timeline = [];
  const pushEvent = (at, type, label, detail = '', actor = '') => {
    const t = iso(at);
    if (!t) return;
    timeline.push({ at: t, type, label, detail: String(detail || '').slice(0, 500), actor: String(actor || '') });
  };

  if (healthRow?.at || healthRow?.checkedAt) {
    pushEvent(healthRow.at || healthRow.checkedAt, 'probe',
      healthRow.ok === false ? '最近体检失败' : '最近体检完成',
      healthSummary(healthRow), 'health');
  }
  if (quarantine?.at) pushEvent(quarantine.at, 'quarantine', '写入隔离记录', quarantine.reason, quarantine.auto ? 'automation' : 'admin');
  if (repaired?.at) pushEvent(repaired.at, 'repair', '规则修复写回', `字段：${repaired.fields.join('、') || '未记录'}`, repaired.by);
  if (evidence.queue?.updatedAt) {
    pushEvent(evidence.queue.updatedAt, 'ai-queue', 'AI 修复队列更新', evidence.queue.note || evidence.queue.lastError || evidence.queue.status, 'ai-repair');
  }
  if (merge?.at) pushEvent(merge.at, 'merge', `合并到主源${merge.targetName ? `「${merge.targetName}」` : ''}`,
    `合并前是否启用：${merge.wasEnabledBeforeMerge ? '是' : '否'}`, 'merge');
  if (state.at) {
    pushEvent(state.at, state.enabled ? 'enable' : 'disable',
      state.enabled ? '最近一次启用/恢复' : `停用（${reasonLabel}）`,
      state.enabled ? '当前处于启用状态' : reasonDesc,
      state.by);
  }
  for (const a of evidence.audit) {
    if (['source.enable', 'source.disable', 'source.delete', 'pool.merge', 'pool.unmerge'].includes(a.action)) {
      pushEvent(a.at, 'audit', a.action, a.detail, a.actor);
    }
  }
  // 去重（同一时间戳的状态写入与隔离写入可能是同一动作），再按时间升序。
  const seen = new Set();
  const uniqueTimeline = timeline.filter((e) => {
    const key = `${e.at}|${e.type}|${e.label}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => timeOf(a.at) - timeOf(b.at));

  if (!state.enabled) {
    uniqueTimeline.push({
      at: '',
      type: 'recovery-gap',
      label: '未发现之后的恢复记录',
      detail: '统一启停模型只保留最后一次启用/停用时间；若经历过“停用→恢复→再停用”，中间的启用时间不会保留。当前可确认的是最后一次停用时间与现有证据。',
      actor: ''
    });
  }

  const failKinds = Array.isArray(healthRow?.fail) ? healthRow.fail.map(String) : [];
  const suggestions = reasonSuggestions({
    id,
    engine: String(entry.engine || ''),
    reason,
    isCat: isCatvod(entry),
    isRule: isRuleEngine(entry),
    failKinds,
    hasSnapshot: Boolean(repaired?.snapshot || entry.repaired?.backup),
    mergedTarget: targetId,
    mergedName: merge?.targetName || ''
  });

  return {
    id,
    name: String(entry.name || id),
    engine: String(entry.engine || ''),
    enabled: state.enabled,
    reason,
    reasonLabel,
    reasonDesc,
    tone: meta.tone || 'muted',
    by: state.by,
    byLabel: BY_LABEL[state.by] || state.by,
    at: state.at,
    recovered: state.enabled,
    evidence,
    timeline: uniqueTimeline,
    suggestions,
    deepLink: `#sources/why/${encodeURIComponent(id)}`,
    limitations: [
      '连续失败次数优先取自动化 quarantineFails；隔离后计数会被清除，此时以 quarantined.reason/at 与体检行错误为准。',
      '启停历史未做独立审计落盘（当前审计只覆盖删除/合并等动作），时间线是最后一次状态变更与现有标记的拼接，不是完整启停序列。'
    ]
  };
}
