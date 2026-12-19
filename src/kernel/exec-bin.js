/**
 * 可执行体落地。
 *
 * Android 的 /sdcard 常是 noexec：zip 里的 0755 还在，chmod 也不报错，
 * 但 access(X_OK) 仍然是 EACCES，spawn 直接失败。模块包又只能装在
 * <sdcard>/dsplayer/server/node 下，所以不能只修 zip 权限。
 *
 * 这里做两件事：
 *   1. 桌面端优先原地执行，执行位丢了就补；
 *   2. Android 或原地不可执行时，把可执行体复制到可执行的临时/应用目录再跑，
 *      cwd 仍然是项目目录，依赖相对路径的程序不受影响。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function canExec(file) {
  try {
    await fs.access(file, FS.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateDirs(dataDir = '') {
  const list = [
    process.env.WANYUAN_EXEC_DIR,
    path.join(os.tmpdir(), 'wanyuan-exec'),
    dataDir && path.join(dataDir, 'bin'),
    path.join(os.homedir(), '.cache', 'wanyuan-exec'),
    path.join(path.dirname(process.execPath), 'wanyuan-exec')
  ];
  return [...new Set(list.filter(Boolean).map((x) => path.resolve(String(x))))];
}

/**
 * 返回一个当前进程确实能执行的路径；失败返回空串，让上层给出可读错误。
 * forceCopy=true 时无条件复制，专门给 Android noexec 目录用。
 */
export async function ensureExecutable(file, { dataDir = '', forceCopy = false } = {}) {
  const src = path.resolve(file);
  if (!forceCopy && (await canExec(src))) return src;

  if (!forceCopy) {
    await fs.chmod(src, 0o755).catch(() => {});
    if (await canExec(src)) return src;
  }

  let st;
  try {
    st = await fs.stat(src);
  } catch {
    return '';
  }
  const tag = crypto.createHash('sha1').update(src).digest('hex').slice(0, 8);
  const base = path.basename(src).replace(/[^\w.-]/g, '_');

  for (const dir of candidateDirs(dataDir)) {
    try {
      await fs.mkdir(dir, { recursive: true });
      const dest = path.join(dir, `${base}-${tag}`);
      const old = await fs.stat(dest).catch(() => null);
      if (!old || old.size !== st.size || Math.abs(old.mtimeMs - st.mtimeMs) > 1000) {
        await fs.copyFile(src, dest);
        await fs.utimes(dest, st.atime, st.mtime).catch(() => {});
      }
      await fs.chmod(dest, 0o755).catch(() => {});
      if (await canExec(dest)) return dest;
    } catch {
      /* 换下一个候选目录；应用私有目录、tmp、HOME 总有一个可执行 */
    }
  }
  return '';
}
