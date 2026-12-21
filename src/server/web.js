/**
 * 万源前端（阅读 / 音乐）的静态资源。
 *
 * 和 admin 一样在启动时读一次：这页是给人看的冷路径，没必要每次请求碰磁盘。
 * 目录里只有三个文件，不引 CDN，离线包解压就能开。
 */
import fs from 'node:fs';
import path from 'node:path';

const read = (name) => fs.readFileSync(new URL(`./web/${name}`, import.meta.url), 'utf8');

const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
export const APP_HTML = read('app.html').replaceAll('__VERSION__', pkg.version);
export const APP_CSS = read('app.css');
export const APP_JS = read('app.js');
