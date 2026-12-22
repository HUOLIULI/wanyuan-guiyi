/**
 * 可执行体落地。
 *
 * Android 的 /sdcard 常是 noexec：zip 里的 0755 还在，chmod 也不报错，
 * 但 spawn 直接 EACCES。模块包又只能装在 <sdcard>/dsplayer/server/node 下，
 * 所以不能只修 zip 权限，必须把可执行体复制到真正可执行的目录再跑。
 *
 * 另一个手机上的坑是架构：绿色包同时带了 x64 与 *-arm64 两份二进制，
 * 但 app.json 里只写了一个名字。这里按 process.arch 选对应文件，
 * 避免在 arm64 手机上直接 spawn x64 的 music-dl / hongguo。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { constants as FS } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ELF_ARCH = new Map([
  [3, 'ia32'],
  [40, 'arm'],
  [62, 'x64'],
  [183, 'arm64']
]);

const NOEXEC_ROOT = /^\/(?:sdcard|storage|mnt\/sdcard|mnt\/media[^/]*|mnt\/user|external_storage|run\/user\/0)(?:\/|$)/i;

/** 当前是不是 Android 上的 Node（Termux / DSPlayer 内置 Node 都算）。 */
export function isAndroidRuntime() {
  if (process.platform === 'android') return true;
  if (process.env.ANDROID_ROOT || process.env.ANDROID_DATA) return true;
  if (/com\.termux/i.test(process.env.PREFIX || '')) return true;
  try {
    return fsSync.existsSync('/system/bin/linker64');
  } catch {
    return false;
  }
}

/** 路径本身是不是常见的 noexec 挂载点。 */
export function isNoExecPath(file) {
  return NOEXEC_ROOT.test(path.resolve(String(file || '')));
}

/** 读 ELF 头判断二进制架构；脚本/未知格式返回空串，交给后续执行结果判断。 */
export async function binaryArch(file) {
  let fh;
  try {
    fh = await fs.open(file, 'r');
    const buf = Buffer.alloc(20);
    const { bytesRead } = await fh.read(buf, 0, 20, 0);
    if (bytesRead < 20 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) return '';
    return ELF_ARCH.get(buf.readUInt16LE(18)) || 'unknown';
  } catch {
    return '';
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * 同一个 bin 的候选顺序：先找当前架构的专用文件，再退回通用名。
 * 绿色包里的命名是 music-dl-arm64 / hongguo-multi-tv-openapi-arm64。
 */
export function binaryCandidates(bin, arch = process.arch) {
  const name = String(bin || '');
  if (!name) return [];
  const out = [];
  if (arch) out.push(`${name}-${arch}`);
  out.push(name);
  return [...new Set(out)];
}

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
 * Android / noexec 路径无条件复制：access(X_OK) 只看权限位，看不出 noexec。
 */
export async function ensureExecutable(file, { dataDir = '', forceCopy = false } = {}) {
  const src = path.resolve(file);
  const mustCopy = Boolean(forceCopy || isNoExecPath(src) || isAndroidRuntime());
  if (!mustCopy && (await canExec(src))) return src;

  if (!mustCopy) {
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
    // Android 上 dataDir 往往也在 /sdcard 下，复制过去仍然 noexec；
    // access(X_OK) 看不出挂载属性，必须按路径直接排除。
    if (isNoExecPath(dir)) continue;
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

/**
 * 按当前架构挑一个能执行的二进制，并处理 Android noexec 的复制。
 * 返回 { path, candidate } 或 { path:'', reason, mismatch }。
 */
export async function resolveExecutable(file, { arch = process.arch, dataDir = '', forceCopy = false } = {}) {
  const base = path.resolve(file);
  const dir = path.dirname(base);
  const name = path.basename(base);
  const found = [];
  const wrong = [];

  for (const candidate of binaryCandidates(name, arch)) {
    const full = path.join(dir, candidate);
    try {
      await fs.access(full);
    } catch {
      continue;
    }
    found.push(candidate);
    const got = await binaryArch(full);
    if (got && got !== 'unknown' && got !== arch) {
      wrong.push(`${candidate} 是 ${got}`);
      continue;
    }
    const exec = await ensureExecutable(full, { dataDir, forceCopy });
    if (exec) return { path: exec, candidate };
  }

  if (wrong.length) {
    return {
      path: '',
      mismatch: true,
      reason: `可执行体架构不匹配：${wrong.join('、')}，当前是 ${arch}；包内缺少 ${name}-${arch}`
    };
  }
  return {
    path: '',
    reason: found.length ? `可执行体没有执行权限：${found.join('、')}` : `缺少可执行体：${name}`
  };
}
