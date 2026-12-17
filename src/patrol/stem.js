/**
 * 音源名称主干：同一音源的 v3 和 v13.1 要落到同一个键上。
 * 巡检只拿它做「这条音源是不是同一个」的判断，不依赖整个 LX 导入器。
 */
import path from 'node:path';

const GENERIC_DIRS = new Set(['音源', 'standalone-js', 'archive', 'src', 'js', 'sources', 'sourcelist']);

export function stemOf(file) {
  const dir = path.basename(path.dirname(file));
  const base = path.basename(file).replace(/\.js$/i, '');
  const genericBase = /^(latest|index|main|source|\d+(\.\d+)*|v?\d+)$/i.test(base);
  if (dir && !GENERIC_DIRS.has(dir) && genericBase) return stemOfName(dir);
  return stemOfName(base);
}

function stemOfName(name) {
  let s = String(name);
  s = s.replace(/\.bak$/i, '');
  s = s.replace(/[【[（(][^】\]）)]*[】\]）)]/g, ' ');
  s = s.replace(/\bv?\d+(?:\.\d+)*\b/gi, ' ');
  s = s.replace(/(公益版|公益|免费版|解密版|破解版|修复版|赞助版|会员版|特供版|优化版|测试版)/g, ' ');
  s = s.replace(/[\s\-_·、,，.。:：+~]/g, '');
  return s.toLowerCase();
}
