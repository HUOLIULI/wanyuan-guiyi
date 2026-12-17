/**
 * 原子落盘：先写同目录临时文件再 rename 覆盖。
 *
 * 为什么单拎一个模块：`fs.writeFile(目标)` 是「打开即截断」，进程在写的那一瞬间被回收
 * （容器重启、OOM、Ctrl-C、超时 kill）就留下 0 字节或半截文件。运行时源、体检结果、
 * 订阅列表都是几 MB 的 JSON，一旦截断等于整库丢失 —— 这个坑真踩过一次：
 * config/sources.runtime.json 变成 0 字节，252 个源全没了。
 * 现在统一走 tmp + rename（rename 在同一文件系统内是原子操作），并可选留一版 .bak。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 原子写文本。
 * @param {string} file 目标文件
 * @param {string} text 内容
 * @param {{backup?: boolean}} [opts] backup=true 时把旧文件复制一份 .bak
 */
let seq = 0;

export async function writeTextAtomic(file, text, opts = {}) {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  // 临时文件名必须唯一：多个模块同时落盘时共用一个 `.tmp`，
  // 后来的 writeFile 会把前一个的内容覆盖掉，先 rename 完的那个再 rename 就 ENOENT。
  const tmp = `${file}.${process.pid}.${(seq++).toString(36)}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  if (opts.backup) {
    try {
      const st = await fs.stat(file);
      if (st.size > 0) await fs.copyFile(file, `${file}.bak`);
    } catch {
      /* 第一次写，没有旧版本可备份 */
    }
  }
  await fs.rename(tmp, file);
}

/** 原子写 JSON（2 空格缩进 + 末尾换行，方便 diff）。 */
export function writeJsonAtomic(file, data, opts = {}) {
  return writeTextAtomic(file, `${JSON.stringify(data, null, 2)}\n`, opts);
}
