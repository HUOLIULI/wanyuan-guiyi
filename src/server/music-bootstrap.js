import fs from 'node:fs/promises';
import path from 'node:path';

const SOURCE_ID = '念心音源.js';

/**
 * LX 模块开箱即用：首次启动时把随包带的公开音源放进同步服务的用户源目录。
 * 只在一个源都没有时动手；用户自己传过源、或主动停用，就不覆盖。
 *
 * 没有音源时 LX 能搜到歌单，但 stream 会报
 * "Could not resolve music URL (all quality/source candidates failed)"。
 */
export async function ensureMusicSource({ root, logger = null } = {}) {
  // 无源包会把 music 模块设为 enabled:false；此时不要偷偷补音源。
  try {
    const mods = JSON.parse(await fs.readFile(path.join(root, 'config', 'modules.json'), 'utf8'));
    if (mods?.modules?.music?.enabled === false) return { installed: false, reason: 'module-disabled' };
  } catch {
    // 没这个文件就按旧行为继续
  }

  const lxRoot = path.join(root, 'vendor', 'projects', 'lx-music-sync-server');
  const bundled = path.join(root, 'apps', 'builtin', 'music', 'source', SOURCE_ID);
  // 包目录可能是只读的（手机插件把它解在 assets 里）：LX 自己的 data 一旦不可写，
  // 启动阶段就会在 users/config 上失败。数据统一放到模块可写目录，首次把旧数据搬一次。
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
  const sourceDir = path.join(moduleData, 'users', 'source', 'wanyuan');
  const metaFile = path.join(sourceDir, 'sources.json');

  try {
    await fs.access(bundled);
    await fs.access(lxRoot);
  } catch {
    return { installed: false, reason: 'missing' };
  }

  let list = [];
  try {
    const raw = JSON.parse(await fs.readFile(metaFile, 'utf8'));
    if (Array.isArray(raw)) list = raw;
  } catch {
    // 没有元数据就是全新安装
  }
  if (list.length) return { installed: false, reason: 'exists' };

  const stat = await fs.stat(bundled);
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.copyFile(bundled, path.join(sourceDir, SOURCE_ID));
  const entry = {
    id: SOURCE_ID,
    name: '念心音源',
    version: '1.0.1',
    author: '念心小站',
    description: '音源更新，关注微信公众号: 念心小站',
    homepage: '',
    size: stat.size,
    supportedSources: ['kg', 'tx', 'wy', 'kw', 'mg'],
    enabled: true,
    uploadTime: new Date().toISOString(),
    allowUnsafeVM: false,
    requireUnsafe: false
  };
  await fs.writeFile(metaFile, JSON.stringify([entry], null, 2));
  logger?.info?.('已装载内置音乐音源', { source: SOURCE_ID });
  return { installed: true, id: SOURCE_ID };
}
