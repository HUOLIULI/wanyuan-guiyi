/**
 * 自更新落盘器：由一个**独立进程**执行，避免「自己替换自己正在读的文件」。
 *
 * 顺序固定：等旧进程退出 → 备份旧目录 → 逐项换入 → 失败整体回滚 → 拉起新进程。
 * 只替换代码与依赖；config / data / .env / .runtime 永远不碰。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const UPDATE_ENTRIES = [
  'src',
  'apps/builtin',
  'vendor',
  'node_modules',
  'scripts',
  'docs',
  'examples',
  'jx',
  'install',
  'package.json',
  'package-lock.json',
  'README.md',
  'CHANGELOG.md',
  '使用说明.md',
  '先看这里.txt',
  '.env.example'
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function writeResult(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

function logTo(file, line) {
  const text = `[${new Date().toISOString()}] ${line}\n`;
  fs.appendFile(file, text, 'utf8').catch(() => {});
}

function spawnServer(job, logFile) {
  const env = { ...process.env, ...(job.env || {}) };
  if (process.env.pm_id || process.env.INVOCATION_ID || process.env.NOTIFY_SOCKET) {
    logTo(logFile, '检测到 pm2/systemd 托管：退出后交给托管进程拉起，不再另起子进程');
    return { managed: true, pid: 0 };
  }
  const args = [path.join(job.root, job.entry || 'src/index.js'), ...(job.args || ['serve'])];
  const child = spawn(process.execPath, args, {
    cwd: job.root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env
  });
  child.unref();
  logTo(logFile, `已拉起新进程 pid=${child.pid}：${process.execPath} ${args.join(' ')}`);
  if (job.pidFile) {
    fs.mkdir(path.dirname(job.pidFile), { recursive: true })
      .then(() => fs.writeFile(job.pidFile, String(child.pid), 'utf8'))
      .catch(() => {});
  }
  return { managed: false, pid: child.pid };
}

/** 逆序回滚：先删掉新换入的，再把备份挪回来。返回第一条回滚错误（没有则为空）。 */
export async function rollbackMoved(moved, note = () => {}) {
  let firstError = '';
  for (const item of [...moved].reverse()) {
    try {
      if (await exists(item.target)) await fs.rm(item.target, { recursive: true, force: true });
      if (item.backup && (await exists(item.backup))) await fs.rename(item.backup, item.target);
      note(`已回滚：${item.rel}`);
    } catch (rollbackErr) {
      note(`回滚失败：${item.rel} · ${rollbackErr.message}`);
      firstError ||= `${item.rel}: ${rollbackErr.message}`;
    }
  }
  return firstError;
}

export async function applyStagedUpdate(job) {
  const logFile = job.logFile || path.join(job.root, '.runtime', 'updates', 'update.log');
  const resultFile = job.resultFile || path.join(job.root, '.runtime', 'updates', 'result.json');
  const result = { ok: false, jobId: job.jobId || '', version: job.version, startedAt: new Date().toISOString(), logFile };
  let backupDir = '';
  const moved = [];

  const note = (line) => {
    logTo(logFile, line);
  };

  try {
    await fs.mkdir(path.dirname(logFile), { recursive: true });
    note(`自更新开始：${job.fromVersion || '?'} → ${job.version}`);
    if (!job.stageRoot) throw new Error('缺少 staging 目录');
    const pkg = JSON.parse(await fs.readFile(path.join(job.stageRoot, 'package.json'), 'utf8'));
    if (!pkg.version) throw new Error('新包 package.json 缺少 version');
    if (String(pkg.version) !== String(job.version)) throw new Error(`新包版本 ${pkg.version} 与目标 ${job.version} 不一致`);
    for (const rel of ['src/index.js', 'package.json']) {
      if (!(await exists(path.join(job.stageRoot, rel)))) throw new Error(`新包缺少 ${rel}`);
    }

    if (job.pid && alive(job.pid)) {
      note(`等待旧进程 ${job.pid} 退出…`);
      const deadline = Date.now() + Number(job.waitMs || 90_000);
      while (alive(job.pid) && Date.now() < deadline) await sleep(500);
      if (alive(job.pid)) throw new Error(`旧进程 ${job.pid} 在等待时间内没有退出，已取消替换`);
      note('旧进程已退出');
    }

    backupDir = path.join(job.root, '.runtime', 'updates', 'backups', `${job.fromVersion || 'old'}-${Date.now()}`);
    await fs.mkdir(backupDir, { recursive: true });
    note(`备份目录：${backupDir}`);

    for (const rel of UPDATE_ENTRIES) {
      const from = path.join(job.stageRoot, rel);
      if (!(await exists(from))) {
        note(`跳过（新包没有）：${rel}`);
        continue;
      }
      const target = path.join(job.root, rel);
      const backup = path.join(backupDir, rel);
      if (await exists(target)) {
        await fs.mkdir(path.dirname(backup), { recursive: true });
        await fs.rename(target, backup);
        moved.push({ rel, target, backup, hadOld: true });
      } else {
        moved.push({ rel, target, backup: '', hadOld: false });
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(from, target);
      note(`已换入：${rel}`);
    }

    result.ok = true;
    result.backupDir = backupDir;
    result.finishedAt = new Date().toISOString();
    await writeResult(resultFile, result);
    note('代码替换完成');
  } catch (err) {
    note(`替换失败：${err.message}`);
    result.error = err.message;
    result.rollbackError = await rollbackMoved(moved, note);
    result.finishedAt = new Date().toISOString();
    await writeResult(resultFile, result).catch(() => {});
  }

  // 无论成功失败都要把服务拉起来：失败时这里拉起的是回滚后的旧代码。
  // 但旧进程还活着时绝不另起一个，否则两个实例会抢同一个端口。
  try {
    if (job.pid && alive(job.pid)) {
      note('旧进程仍在运行，跳过拉起，避免双实例占端口');
      result.restarted = false;
      await writeResult(resultFile, result).catch(() => {});
      return result;
    }
    const started = spawnServer(job, logFile);
    result.restarted = true;
    result.managed = started.managed;
    result.serverPid = started.pid;
    await writeResult(resultFile, result).catch(() => {});
  } catch (err) {
    note(`拉起服务失败：${err.message}`);
    result.restartError = err.message;
    await writeResult(resultFile, result).catch(() => {});
  }

  return result;
}

/** 命令行入口：node scripts/apply-update.mjs <job.json> */
export async function runApplyFromFile(file) {
  const job = JSON.parse(await fs.readFile(file, 'utf8'));
  return applyStagedUpdate(job);
}
