/**
 * 最小 ZIP 读取器（只解包，不打包）。
 *
 * 为什么不用 `unzip`：Termux / 手机壳子 / Windows 的精简环境不保证有外部命令，
 * 而「应用内更新」恰恰是最不能依赖系统工具的一条链路。这里只实现发布包用到的
 * stored / deflate 两种算法，并做 CRC 与路径校验；遇到 ZIP64、加密、分卷直接拒绝，
 * 不猜、不半解。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 200_000;
const MAX_FILE = 256 * 1024 * 1024;
const MAX_TOTAL = 1024 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) return i;
    }
  }
  return -1;
}

/** 相对路径归一化：拒绝绝对路径、盘符、`..` 与空段。 */
export function safeZipPath(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return '';
  const parts = clean.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) return '';
  return parts.join('/');
}

/**
 * 解析中央目录，返回文件清单（不解压）。
 * @param {Buffer} buf
 */
export function listZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('不是有效的 ZIP：文件过小');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 ZIP：找不到中央目录');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0) throw new Error('不支持分卷 ZIP');
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('不支持 ZIP64 发布包');
  if (count > MAX_ENTRIES) throw new Error(`ZIP 条目过多：${count}`);
  if (cdOffset + cdSize > buf.length) throw new Error('ZIP 中央目录越界');

  const out = [];
  let at = cdOffset;
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== CENTRAL) throw new Error('ZIP 中央目录损坏');
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const compSize = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const mode = (buf.readUInt32LE(at + 38) >>> 16) & 0xffff;
    const localAt = buf.readUInt32LE(at + 42);
    if (flags & 0x1) throw new Error('不支持加密 ZIP');
    if (compSize === 0xffffffff || size === 0xffffffff || localAt === 0xffffffff) throw new Error('不支持 ZIP64 文件');
    const rawName = buf.subarray(at + 46, at + 46 + nameLen);
    const name = rawName.toString(flags & 0x800 ? 'utf8' : 'utf8');
    const rel = safeZipPath(name);
    at += 46 + nameLen + extraLen + commentLen;
    if (!rel) {
      if (name.replace(/\\/g, '/').endsWith('/')) continue;
      throw new Error(`ZIP 包含不安全路径：${name}`);
    }
    if (size > MAX_FILE) throw new Error(`ZIP 单文件过大：${rel} (${size} bytes)`);
    total += size;
    if (total > MAX_TOTAL) throw new Error('ZIP 解压后体积过大');
    if (method !== 0 && method !== 8) throw new Error(`不支持的压缩算法 ${method}：${rel}`);
    out.push({ name: rel, rawName: name, flags, method, crc, compSize, size, mode, localAt, dir: name.replace(/\\/g, '/').endsWith('/') });
  }
  return out;
}

/** 按中央目录定位本地头，返回解压后的内容。 */
function readEntry(buf, entry) {
  const at = entry.localAt;
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== LOCAL) throw new Error(`ZIP 本地头损坏：${entry.name}`);
  const nameLen = buf.readUInt16LE(at + 26);
  const extraLen = buf.readUInt16LE(at + 28);
  const start = at + 30 + nameLen + extraLen;
  const end = start + entry.compSize;
  if (end > buf.length) throw new Error(`ZIP 数据越界：${entry.name}`);
  const raw = buf.subarray(start, end);
  let data;
  if (entry.method === 0) data = Buffer.from(raw);
  else {
    try {
      data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_FILE });
    } catch (err) {
      throw new Error(`ZIP 解压失败：${entry.name}（${err.message}）`);
    }
  }
  if (data.length !== entry.size) throw new Error(`ZIP 文件大小不符：${entry.name}`);
  if (crc32(data) !== entry.crc) throw new Error(`ZIP CRC 校验失败：${entry.name}`);
  return data;
}

/**
 * 解压到目录，返回 { files, dirs, totalBytes }。
 * @param {Buffer} buf
 * @param {string} dest
 * @param {{overwrite?: boolean}} [opts]
 */
export async function extractZip(buf, dest, opts = {}) {
  const entries = listZip(buf);
  const root = path.resolve(dest);
  const files = [];
  const dirs = [];
  let totalBytes = 0;
  await fs.mkdir(root, { recursive: true });
  for (const entry of entries) {
    const target = path.resolve(root, entry.name);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`ZIP 路径越界：${entry.name}`);
    if (entry.dir) {
      await fs.mkdir(target, { recursive: true });
      dirs.push(entry.name);
      continue;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    if (!opts.overwrite) {
      const exists = await fs.lstat(target).catch(() => null);
      if (exists) throw new Error(`目标已存在：${entry.name}`);
    }
    const data = readEntry(buf, entry);
    await fs.writeFile(target, data, { mode: (entry.mode & 0o111) ? 0o755 : 0o644 });
    if (entry.mode & 0o111) await fs.chmod(target, 0o755).catch(() => {});
    totalBytes += data.length;
    files.push(entry.name);
  }
  return { files, dirs, totalBytes };
}
