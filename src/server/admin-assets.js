import fs from 'node:fs';

/**
 * 管理台静态资源（目前只有字体）。
 *
 * 页面渲染在 admin.js，字体读取单独放这里：静态资源有缓存、Content-Type 和
 * 目录穿越三件事要管，不应该混进 HTML 拼装逻辑。
 */
const FONT_DIR = new URL('./admin/fonts/', import.meta.url);
const FONT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

export function readAdminFont(name) {
  const base = String(name || '');
  // 只允许「字母数字开头 + 常见文件名字符」，并显式拒绝 `..`
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base) || base.includes('..')) return null;
  const dot = base.lastIndexOf('.');
  const type = FONT_TYPES[base.slice(dot).toLowerCase()];
  if (dot < 1 || !type) return null;
  try {
    return { body: fs.readFileSync(new URL(base, FONT_DIR)), type };
  } catch {
    return null;
  }
}
