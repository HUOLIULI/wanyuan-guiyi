/**
 * 万源前端（音乐 / MV / 我的）的静态资源。
 *
 * 源码按板块拆在 web/app/*.js 与 web/styles/*.css，启动时按文件名排序拼成
 * 一个 /app/app.js、一个 /app/app.css。浏览器和 DSPlayer 壳子看到的仍是
 * 原来的两个地址，不需要构建步骤，也不会因为多文件加载改变执行顺序。
 *
 * 拼接顺序就是文件名顺序；分片里不要写 import/export，保持经典脚本语义。
 */
import fs from 'node:fs';

const read = (name) => fs.readFileSync(new URL(`./web/${name}`, import.meta.url), 'utf8');

/** 按文件名排序拼接一个目录下的源码分片；join('') 保留分片原有换行，输出与拆分前一致。 */
function bundle(dir, ext) {
  const base = new URL(`./web/${dir}/`, import.meta.url);
  return fs
    .readdirSync(base)
    .filter((name) => name.endsWith(ext))
    .sort()
    .map((name) => fs.readFileSync(new URL(name, base), 'utf8'))
    .join('');
}

const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const APP_HTML = read('app.html').replaceAll('__VERSION__', pkg.version);
export const APP_CSS = bundle('styles', '.css');
export const APP_JS = bundle('app', '.js');
export const APP_SOURCE_DIRS = Object.freeze({ js: 'src/server/web/app', css: 'src/server/web/styles' });
