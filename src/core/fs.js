/** 文件存在性判断：只回答「在不在」，不吞掉权限之外的信息。 */
import fs from 'node:fs/promises';

/** 跟随符号链接；断链返回 false。 */
export async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** 不跟随符号链接；断链本身也算存在，用于自更新替换目录。 */
export async function lexists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch {
    return false;
  }
}
