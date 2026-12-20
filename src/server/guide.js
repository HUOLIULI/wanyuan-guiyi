import fs from 'node:fs';
import { escapeHtml as esc } from '../core/text.js';

let cached = '';

function template() {
  if (!cached) cached = fs.readFileSync(new URL('./admin/guide.html', import.meta.url), 'utf8');
  return cached;
}

/**
 * 新手说明页：跟源码/安装包一起走，断网也能打开。
 * 内容不依赖管理台 token，避免“进不去就更看不到怎么进”的死循环。
 */
export function renderGuide(ctx = {}) {
  const version = String(ctx.version || '0.0.0');
  const port = String(ctx.config?.server?.port || 7788);
  return template().replaceAll('__VERSION__', esc(version)).replaceAll('__PORT__', esc(port));
}
