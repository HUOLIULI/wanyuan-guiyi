import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

/** 随包音源：新增只追加，已有文件/条目一律不覆盖，用户停用状态也保留。 */
export const BUNDLED_MUSIC_SOURCES = [
  {
    id: '念心音源.js',
    name: '念心音源',
    repo: null
  },
  {
    id: '星澜聚合音源.js',
    name: '星澜聚合音源',
    repo: {
      provider: 'github',
      owner: 'lick563',
      repo: 'Xinglan-aggregate-sound-sources',
      label: 'lick563/Xinglan-aggregate-sound-sources',
      asset: /^stellarwave-v?[\d.]+\.js$/i
    }
  }
];

/** 解析 LX 自定义源文件头的 @name / @version 等字段。 */
export function parseSourceMeta(text = '') {
  const head = String(text).slice(0, 8_000);
  const field = (key) => {
    const m = new RegExp(`@${key}\\s+([^\\r\\n]*?)(?=\\s+\\*?\\s*@|\\s*\\*/|\\s*$)`, 'im').exec(head);
    return m ? m[1].trim() : '';
  };
  const version = field('version').replace(/^v/i, '');
  return {
    name: field('name'),
    version,
    author: field('author'),
    description: field('description'),
    homepage: field('homepage') || field('update_url'),
    license: field('license')
  };
}

/** 只编译不执行：确认脚本至少是合法 JS，避免把半截下载写进 LX 源目录。 */
export function validateSourceScript(text = '') {
  const body = String(text || '');
  if (!body.trim()) throw new Error('音源脚本为空');
  if (Buffer.byteLength(body) > 5 * 1024 * 1024) throw new Error('音源脚本超过 5MB');
  if (!/globalThis\s*(?:\.|\[['"])lx/.test(body)) throw new Error('不是 LX 自定义源：缺少 globalThis.lx');
  if (!/EVENT_NAMES/.test(body)) throw new Error('不是 LX 自定义源：缺少 EVENT_NAMES');
  // vm.Script 只做语法编译，不执行顶层代码。
  // eslint-disable-next-line no-new
  new vm.Script(body, { filename: 'music-source.js' });
  return true;
}

/** 从脚本里能认出的平台；认不出就按 LX 常见五家给。 */
export function supportedSourcesOf(id, text) {
  if (String(id).startsWith('星澜')) return ['kg', 'tx', 'wy', 'kw', 'mg', 'qs'];
  const out = [];
  for (const key of ['kg', 'tx', 'wy', 'kw', 'mg', 'qs']) {
    if (new RegExp(`['"]${key}['"]`).test(String(text))) out.push(key);
  }
  return out.length ? out : ['kg', 'tx', 'wy', 'kw', 'mg'];
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function ensureRuntime({ root }) {
  const lxRoot = path.join(root, 'vendor', 'projects', 'lx-music-sync-server');
  const vendorData = path.join(lxRoot, 'data');
  const moduleData = path.join(root, 'data', 'modules', 'music', 'lx');
  try {
    await fs.access(moduleData);
  } catch {
    try {
      await fs.cp(vendorData, moduleData, { recursive: true, force: false });
    } catch {
      await fs.mkdir(moduleData, { recursive: true }).catch(() => {});
    }
  }
  return {
    lxRoot,
    sourceDir: path.join(moduleData, 'users', 'source', 'wanyuan'),
    metaFile: path.join(moduleData, 'users', 'source', 'wanyuan', 'sources.json')
  };
}

/**
 * LX 模块开箱即用：把随包音源补进同步服务的用户源目录。
 * 规则是「按 id 补齐」而不是「一个都没有才装」——这样老用户升级后也能多出星澜，
 * 同时不覆盖用户自己传的源、不改用户已经停用的开关。
 */
export async function ensureMusicSource({ root, logger = null } = {}) {
  try {
    const mods = JSON.parse(await fs.readFile(path.join(root, 'config', 'modules.json'), 'utf8'));
    if (mods?.modules?.music?.enabled === false) return { installed: false, reason: 'module-disabled' };
  } catch {
    // 没这个文件就按旧行为继续
  }

  const { lxRoot, sourceDir, metaFile } = await ensureRuntime({ root });
  const lxOk = await fs.stat(lxRoot).then((s) => s.isDirectory()).catch(() => false);
  if (!lxOk) return { installed: false, reason: 'missing' };

  const sourceRoot = path.join(root, 'apps', 'builtin', 'music', 'source');
  let list = await readJson(metaFile, []);
  if (!Array.isArray(list)) list = [];
  const byId = new Map(list.map((x) => [x?.id, x]).filter(([id]) => id));
  const installed = [];
  const repaired = [];
  let changed = false;

  await fs.mkdir(sourceDir, { recursive: true });
  for (const item of BUNDLED_MUSIC_SOURCES) {
    const bundled = path.join(sourceRoot, item.id);
    let code;
    try {
      code = await fs.readFile(bundled, 'utf8');
    } catch {
      continue;
    }
    validateSourceScript(code);
    const meta = parseSourceMeta(code);
    const target = path.join(sourceDir, item.id);
    const entry = byId.get(item.id);
    const exists = await fs.stat(target).catch(() => null);
    if (!exists?.isFile()) {
      await fs.writeFile(target, code, 'utf8');
      repaired.push(item.id);
    }
    if (!entry) {
      list.push({
        id: item.id,
        name: item.name || meta.name || item.id,
        version: meta.version || '0.0.0',
        author: meta.author || '',
        description: meta.description || '',
        homepage: meta.homepage || '',
        size: Buffer.byteLength(code),
        supportedSources: supportedSourcesOf(item.id, code),
        enabled: true,
        uploadTime: new Date().toISOString(),
        allowUnsafeVM: false,
        requireUnsafe: false
      });
      installed.push(item.id);
      changed = true;
    } else if (!exists?.isFile()) {
      // 条目在、文件被删：补回文件，但保留原有 enabled。
      changed = true;
    }
    // 旧版本或早期安装可能写进 0.0.0 / 空作者，按真实文件头补正，不改 enabled。
    if (entry && meta.version && (!entry.version || entry.version === '0.0.0')) {
      entry.version = meta.version;
      entry.name = entry.name || meta.name || item.name || item.id;
      entry.author = entry.author || meta.author || '';
      changed = true;
    }
  }

  if (changed) {
    await fs.writeFile(metaFile, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
    logger?.info?.('已装载内置音乐音源', { installed, repaired });
  }
  return { installed, repaired, installedCount: installed.length, reason: changed ? '' : 'exists' };
}
