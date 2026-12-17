/**
 * 源包：把「一堆散装源文件」当成一个可安装、可卸载的商品来管。
 *
 * 合并进来的几个项目里，源是以最原始的方式存在的：
 *   接口集合/影视/常规/影视JS源/*.js、接口集合/漫画/*.json、接口集合/音源/*.js …
 * 没有清单、没有分类、没有去重，500 个文件堆在目录里。
 * 直接在启动时全量 register() 会做三件坏事：起服务慢、把死源灌进壳子、卸载模块时摘不干净。
 *
 * 这里的约定：
 *   - 包只描述「目录 + 类型 + 频道」，不描述单个源；单个源的成败交给运行时体检。
 *   - 导入是显式动作（模块安装/一键导入/CLI），不是启动副作用。
 *   - 每个源都打上 module/channel，卸载模块能按 module 一次摘掉。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { detectEngine, expandPayload, parseJsonLoose } from '../core/registry.js';
import { classifyChannel } from './channel.js';

const SOURCE_EXTS = new Set(['.json', '.js', '.py', '.txt']);

/** 递归列文件（跳过 .git / node_modules / 隐藏目录）。 */
export async function walkFiles(dir, { exts = null, max = 2000 } = {}) {
  const out = [];
  const queue = [dir];
  while (queue.length && out.length < max) {
    const cur = queue.shift();
    let items = [];
    try {
      items = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const it of items) {
      if (out.length >= max) break;
      if (it.name.startsWith('.') || it.name === 'node_modules') continue;
      const full = path.join(cur, it.name);
      if (it.isDirectory()) {
        queue.push(full);
        continue;
      }
      const ext = path.extname(it.name).toLowerCase();
      if (exts && !exts.has(ext)) continue;
      out.push(full);
    }
  }
  return out;
}

/** 包内的文件按类型归堆，模块面板直接拿去展示「这个包里有什么」。 */
export async function describePack(dir) {
  const files = await walkFiles(dir, { max: 4000 });
  const byExt = {};
  let bytes = 0;
  for (const file of files) {
    const ext = path.extname(file).toLowerCase() || '(无扩展名)';
    byExt[ext] = (byExt[ext] || 0) + 1;
    try {
      bytes += (await fs.stat(file)).size;
    } catch {
      /* 文件刚好被删 */
    }
  }
  return { dir, files: files.length, bytes, byExt };
}

/** 从文件名猜一个人类可读的源名（去掉扩展名与 `(2)` 这类副本后缀）。 */
function nameFromFile(file) {
  return path
    .basename(file)
    .replace(/\.[^.]+$/, '')
    .replace(/\s*\(\d+\)$/, '')
    .replace(/[_-]+/g, ' ')
    .trim();
}

/**
 * 导入一个「源包」目录。
 *
 * @param {object} opts
 * @param {string} opts.dir        包目录（绝对路径）
 * @param {object} opts.registry   SourceRegistry
 * @param {string} opts.channel    pure / adult —— 包级频道，包内每个源都继承
 * @param {string} opts.moduleId   模块 id —— 卸载时按它摘源
 * @param {string} [opts.group]     包级一级分类（taxonomy 的 category id），源表按它筛
 * @param {string} [opts.packId]    包 id —— 源上额外记「我来自哪个包」，同模块下能分开看
 * @param {string} [opts.mediaType] 包级媒体类型（听书/漫画包用得上，脚本源识别不出时兜底）
 * @param {boolean} [opts.dryRun]   只统计不写库
 * @param {number} [opts.limit]     最多导入多少个文件（防止一次灌 3000 条把壳子拖死）
 */
export async function importSourcePack({
  dir,
  registry,
  channel = 'pure',
  moduleId = '',
  group = '',
  packId = '',
  mediaType = '',
  dryRun = false,
  limit = 0,
  logger = null,
  exts = SOURCE_EXTS
} = {}) {
  const result = { dir, channel, module: moduleId, scanned: 0, imported: 0, duplicated: 0, failed: [], ids: [], dryRun };
  const files = await walkFiles(dir, { exts });
  const capped = limit > 0 ? files.slice(0, limit) : files;
  result.scanned = capped.length;

  for (const file of capped) {
    const base = path.basename(file);
    // 「sources.json (3).txt」这类是集合自带的索引清单（记录有哪些源、几行、状态），
    // 不是源本身。当成源导入会造出一堆没有 url 的空壳。
    if (/^sources\.json(\s*\(\d+\))?\.txt$/i.test(base)) {
      result.failed.push({ file, error: '集合索引文件，跳过' });
      continue;
    }
    const ext = path.extname(file).toLowerCase();
    try {
      if (ext === '.json' || ext === '.txt') {
        const text = await fs.readFile(file, 'utf8');
        if (!/^\s*[[{]/.test(text)) {
          result.failed.push({ file, error: '不是 JSON（看起来是纯文本清单，跳过）' });
          continue;
        }
        const payload = parseJsonLoose(text, file);
        // 接口集合里的 sources.json.txt 是 {sources:[...]} 包了一层，剥掉再展开
        const body = Array.isArray(payload) ? payload : payload?.sources ? payload.sources : payload;
        if (dryRun) {
          const entries = await expandPayload(body, { origin: file });
          result.imported += entries.length;
          continue;
        }
        const added = await registry.importPayload(body, {
          origin: file,
          dedupe: true,
          extra: {
            channel,
            module: moduleId,
            pack: packId || undefined,
            group: group || undefined,
            mediaType: mediaType || undefined
          }
        });
        result.imported += added.length;
        result.duplicated += added.skipped || 0;
        for (const item of added) {
          result.ids.push(item.id);
          // 包级频道只是默认值：包里的「51吃瓜」这种不能因为放在纯净包里就混进纯净出口
          if (channel !== 'adult') {
            const e = registry.get(item.id);
            if (e) {
              const ch = classifyChannel(e, { moduleChannel: channel, force: true });
              if (ch !== e.channel) registry.patch(e.id, { channel: ch });
            }
          }
        }
        continue;
      }

      // .js / .py：脚本源，按内容判引擎（drpy2 / drpy3 / py）
      const text = await fs.readFile(file, 'utf8');
      // 音源脚本长得像 JS，但不是 drpy —— 包里显式声明了 mediaType=audio 且目录是音源时由调用方处理，
      // 这里只做一件事：判不出引擎就记一笔，不硬塞进注册表。
      let engine = '';
      try {
        engine = detectEngine(text, { engine: ext === '.py' ? 'tvbox-py' : 'js' });
      } catch {
        engine = '';
      }
      if (!engine) {
        result.failed.push({ file, error: '认不出引擎（既不是 drpy 也不是 Python 源）' });
        continue;
      }
      if (dryRun) {
        result.imported += 1;
        continue;
      }
      const name = nameFromFile(file);
      const ch = channel === 'adult' ? 'adult' : classifyChannel({ name, raw: text, file }, { moduleChannel: channel });
      const entry = await registry.register({
        name: nameFromFile(file),
        pack: packId || undefined,
        group: group || undefined,
        file,
        raw: text,
        engine,
        channel: ch,
        module: moduleId,
        mediaType: mediaType || undefined,
        origin: file
      });
      result.imported += 1;
      result.ids.push(entry.id);
    } catch (err) {
      result.failed.push({ file, error: err.message });
      logger?.debug?.('源包导入失败', { file, err: err.message });
    }
  }
  if (!dryRun && result.ids.length) await registry.save();
  return result;
}

/** 列出包里某一类文件（主题/网页/音源这类不注册进源表的包用它）。 */
export async function listPackAssets(dir, exts) {
  const files = await walkFiles(dir, { exts: new Set(exts) });
  return files.map((file) => ({ file, name: nameFromFile(file), ext: path.extname(file).toLowerCase() }));
}
