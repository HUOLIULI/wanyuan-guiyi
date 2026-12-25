/**
 * 配置快照的查看与恢复。
 *
 * 备份本身由 automation/jobs.js 的 runBackup 产出（config/backups/<ISO 时间>/）。
 * 这里只做两件事：列出可用快照、把选中的一份安全地放回去。
 * 恢复前必须先打一份新的安全快照，避免「恢复错了又回不去」。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { BACKUP_FILES, runBackup } from '../automation/jobs.js';
import { AppError, ErrorCode } from '../core/errors.js';

const STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d+)?$/;
const ALLOWED = new Set(BACKUP_FILES);

function backupsRoot(configDir) {
  return path.join(configDir, 'backups');
}

/** 只读扫描，不创建目录：没有备份时返回空列表，而不是顺手写盘。 */
export async function listBackups(configDir) {
  const root = backupsRoot(configDir);
  let names = [];
  try {
    names = (await fs.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && STAMP_RE.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return { items: [], total: 0 };
  }
  const items = [];
  for (const stamp of names) {
    const dir = path.join(root, stamp);
    let meta = {};
    try {
      meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
    } catch {
      /* 手工删过 meta：仍然列出目录，按文件实际存在情况展示 */
    }
    const files = [];
    let bytes = 0;
    for (const name of ALLOWED) {
      try {
        const st = await fs.stat(path.join(dir, name));
        if (!st.isFile()) continue;
        files.push(name);
        bytes += st.size;
      } catch {
        /* 该文件不在这份快照里 */
      }
    }
    items.push({
      stamp,
      at: Number(meta.at) || Date.parse(stamp.replace(/-(\d{2})-(\d{2})$/, ':$1:$2')) || 0,
      files,
      bytes
    });
  }
  return { items, total: items.length };
}

/**
 * 恢复一份快照。
 * - dryRun 只校验，不写任何文件；
 * - 真恢复前先 runBackup 打安全快照（保留 20 份），返回 safety 路径；
 * - 源表立即 reload；modules/channels 只落盘，需要重启才生效，返回值明确提示。
 */
export async function restoreBackup(ctx, stamp, { dryRun = false } = {}) {
  const id = String(stamp || '').trim();
  if (!STAMP_RE.test(id)) throw new AppError(ErrorCode.BAD_REQUEST, '快照名不合法', 400);
  const configDir = ctx.configDir;
  const root = path.resolve(backupsRoot(configDir));
  const dir = path.resolve(root, id);
  if (path.dirname(dir) !== root) throw new AppError(ErrorCode.BAD_REQUEST, '快照路径越界', 400);

  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(path.join(dir, 'meta.json'), 'utf8'));
  } catch {
    throw new AppError(ErrorCode.NOT_FOUND, `快照不存在或缺少 meta：${id}`, 404);
  }
  const files = [];
  for (const name of meta.files || []) {
    if (!ALLOWED.has(name)) continue;
    try {
      const st = await fs.stat(path.join(dir, name));
      if (st.isFile()) files.push(name);
    } catch {
      /* meta 说有、实际丢了：跳过，不把半份快照当完整恢复 */
    }
  }
  if (!files.length) throw new AppError(ErrorCode.NOT_FOUND, `快照里没有可恢复文件：${id}`, 404);
  if (dryRun) return { ok: true, dryRun: true, stamp: id, files, restartRequired: needsRestart(files) };

  // 安全快照必须在覆盖之前完成；失败就不恢复。
  const safety = await runBackup(ctx, { keep: 20 });
  const written = [];
  for (const name of files) {
    const src = path.join(dir, name);
    const dst = path.join(configDir, name);
    const tmp = `${dst}.restore-${process.pid}.tmp`;
    await fs.copyFile(src, tmp);
    await fs.rename(tmp, dst);
    written.push(name);
  }

  let reloaded = false;
  const hotReloaded = [];
  if (written.some((n) => n.startsWith('sources')) && typeof ctx.registry?.reload === 'function') {
    for (const entry of ctx.registry.list()) ctx.gateway?.invalidate?.(entry.id);
    await ctx.registry.reload();
    reloaded = true;
  }
  if (written.includes('repo.json') && typeof ctx.repo?.load === 'function') {
    await ctx.repo.load();
    hotReloaded.push('repo');
  }
  if (written.includes('iptv.json') && typeof ctx.iptv?.load === 'function') {
    await ctx.iptv.load();
    hotReloaded.push('iptv');
  }
  if (written.includes('subscriptions.json') && typeof ctx.subs?.load === 'function') {
    await ctx.subs.load();
    hotReloaded.push('subscriptions');
  }
  if (written.includes('profiles.json') && typeof ctx.profiles?.load === 'function') {
    await ctx.profiles.load();
    hotReloaded.push('profiles');
  }
  // health.json 的读取层按 mtime/size 失效，不需要显式 reload。
  if (written.includes('health.json')) hotReloaded.push('health');
  const restartRequired = needsRestart(written);
  await ctx.audit?.record?.('config.restore', {
    target: id,
    detail: JSON.stringify({ files: written, reloaded, hotReloaded, restartRequired, safety: safety.path })
  });
  return { ok: true, stamp: id, files: written, reloaded, hotReloaded, restartRequired, safety };
}

function needsRestart(files) {
  // 源表能热重载；模块表与出口开关在启动时装配到路由/通道对象上，必须重启。
  return files.includes('modules.json') || files.includes('channels.json') || files.includes('automation.json');
}
