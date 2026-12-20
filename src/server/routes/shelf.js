/**
 * 服务端书架：把阅读前端的“最近读/阅读进度”从 localStorage 提到服务端。
 *
 * 壳子（DSPlayer）本身的书架是本地数据库，不对外开放 HTTP；能共享的是同一套
 * T4 书源和“读哪本、读到哪”。这里存一份轻量 JSON，供 /app/ 跨设备恢复，
 * 也让 T4 书源与阅读前端使用同一个 sourceId/bookId 口径。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readJsonBody } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';

const MAX_ITEMS = 120;
const MAX_PROGRESS = 80;
const EXPORT_FORMAT = 'wanyuan-shelf';
const EXPORT_VERSION = 1;
// 同一进程内串行化「读-改-写」，避免进度同步与加书架并发时后写覆盖先写。
let writeChain = Promise.resolve();

function shelfFile(ctx) {
  return path.join(ctx.configDir || '.', 'shelf.json');
}

async function readShelf(ctx) {
  try {
    const data = JSON.parse(await fs.readFile(shelfFile(ctx), 'utf8'));
    return normalize(data);
  } catch {
    return { items: [], progress: {}, updatedAt: 0 };
  }
}

async function writeShelf(ctx, data) {
  const file = shelfFile(ctx);
  await fs.mkdir(path.dirname(file), { recursive: true });
  // 不能用 `${pid}.tmp`：同进程两个并发写会复用同一个临时文件，
  // 一个 rename 成功后另一个 rename 就 ENOENT（实测书架 500 的根因）。
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function keyOf(item = {}) {
  return String(item.key || `${item.source || item.sourceId || ''}|${item.id || item.bookUrl || ''}`);
}

function normalizeProgress(input = {}) {
  const out = {};
  for (const [key, value] of Object.entries(input || {})) {
    if (!key || !value || typeof value !== 'object') continue;
    out[key] = {
      pct: Math.max(0, Math.min(1, Number(value.pct) || 0)),
      at: Number(value.at) || 0
    };
  }
  const keys = Object.keys(out)
    .sort((a, b) => (out[b].at || 0) - (out[a].at || 0))
    .slice(0, MAX_PROGRESS);
  return Object.fromEntries(keys.map((k) => [k, out[k]]));
}

function normalize(input = {}) {
  const items = Array.isArray(input.items) ? input.items : [];
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const key = keyOf(item);
    if (!key || key === '|' || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...item, key });
    if (out.length >= MAX_ITEMS) break;
  }
  return {
    items: out,
    progress: normalizeProgress(input.progress),
    updatedAt: Number(input.updatedAt) || 0
  };
}

/**
 * 合并书架。导入备份时不能把本机更新的阅读进度冲掉：
 * 只有导入项比现有项更新，或者导入项没有时间戳时，才接受导入项。
 */
function mergeItems(current, incoming, { preferNewer = false } = {}) {
  const map = new Map();
  for (const item of current || []) {
    const key = keyOf(item);
    if (key && key !== '|') map.set(key, item);
  }
  for (const raw of incoming || []) {
    if (!raw || typeof raw !== 'object') continue;
    const key = keyOf(raw);
    if (!key || key === '|') continue;
    const item = { ...raw, key, at: Number(raw.at) || Date.now() };
    const old = map.get(key);
    if (preferNewer && old && Number(old.at) > item.at) continue;
    // Map 保留插入顺序；先删再插，把更新的书放到最前面。
    map.delete(key);
    map.set(key, item);
  }
  return [...map.values()]
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .slice(0, MAX_ITEMS);
}

function mergeProgress(current, incoming, { preferNewer = false } = {}) {
  const out = { ...(current || {}) };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (!key || !value || typeof value !== 'object') continue;
    const next = {
      pct: Math.max(0, Math.min(1, Number(value.pct) || 0)),
      at: Number(value.at) || Date.now()
    };
    const old = out[key];
    if (preferNewer && old && Number(old.at) > next.at) continue;
    out[key] = next;
  }
  return normalizeProgress(out);
}

function applyBody(current, body = {}, { importMode = '' } = {}) {
  if (body.item) {
    const item = { ...body.item, key: keyOf(body.item), at: Number(body.item.at) || Date.now() };
    current.items = [item, ...current.items.filter((x) => keyOf(x) !== item.key)].slice(0, MAX_ITEMS);
  }
  if (Array.isArray(body.items)) {
    current.items = mergeItems(current.items, body.items, { preferNewer: importMode === 'merge' });
  }
  if (body.progress && typeof body.progress === 'object') {
    current.progress = mergeProgress(current.progress, body.progress, { preferNewer: importMode === 'merge' });
  }
  if (body.remove) {
    const key = String(body.remove);
    current.items = current.items.filter((x) => keyOf(x) !== key);
  }
  if (body.clear === true) {
    current.items = [];
    current.progress = {};
  }
  if (importMode === 'replace') {
    current.items = normalize({ items: body.items || [] }).items;
    current.progress = normalizeProgress(body.progress || {});
  }
  current.updatedAt = Date.now();
  return current;
}

async function mutateShelf(ctx, fn) {
  const task = writeChain.then(async () => {
    const current = await readShelf(ctx);
    await fn(current);
    current.updatedAt = Date.now();
    await writeShelf(ctx, current);
    return current;
  });
  writeChain = task.catch(() => {});
  return task;
}

function exportEnvelope(data) {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    items: data.items,
    progress: data.progress
  };
}

export function registerShelf(router, ctx) {
  router.get('/api/v1/shelf', async () => {
    const data = await readShelf(ctx);
    return {
      ...data,
      stats: {
        books: data.items.length,
        reading: Object.keys(data.progress).length,
        lastAt: data.items.reduce((n, x) => Math.max(n, Number(x.at) || 0), 0)
      }
    };
  });

  // 书架备份：导出格式带 format/version，导入时能识别旧文件并给出明确错误。
  router.get('/api/v1/shelf/export', async () => exportEnvelope(await readShelf(ctx)));

  router.post('/api/v1/shelf/import', async (req) => {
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
    const data = await mutateShelf(ctx, (current) => applyBody(current, body, { importMode: mode }));
    return {
      ...data,
      imported: {
        mode,
        books: Array.isArray(body.items) ? body.items.filter((x) => x && typeof x === 'object').length : 0,
        reading: hasProgress ? Object.keys(body.progress).length : 0
      }
    };
  });

  router.post('/api/v1/shelf', async (req) => {
    const body = await readJsonBody(req);
    return mutateShelf(ctx, (current) => applyBody(current, body));
  });
}
