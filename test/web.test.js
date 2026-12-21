/**
 * 万源前端的静态契约。
 *
 * 这页是浏览器里唯一的入口（阅读/音乐/MV/我的），坏了用户只会看到白屏，所以钉住：
 *   1. 三个文件必须在，HTML 引用的路径和服务器挂载的一致
 *   2. 页面只依赖同源接口，不引 CDN（离线包必须能开）
 *   3. 模块自带前端（webAlias/webEntry）必须成对、且是绝对路径
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { APP_JS } from '../src/server/web.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const WEB = path.join(ROOT, 'src/server/web');

test('前端入口与源文件存在且同源', () => {
  assert.ok(fs.existsSync(path.join(WEB, 'app.html')), '缺 app.html');
  for (const dir of ['app', 'styles']) {
    assert.ok(fs.existsSync(path.join(WEB, dir)), `缺 ${dir}/ 源码目录`);
  }
  const parts = fs.readdirSync(path.join(WEB, 'app')).filter((n) => n.endsWith('.js')).sort();
  assert.ok(parts.length >= 8, '前端脚本应拆成多个板块分片');
  assert.equal(parts[0], '00-core.js', '首个分片应是内核');
  assert.ok(parts.at(-1).startsWith('90-'), '最后一个分片应是启动接线');
  const html = fs.readFileSync(path.join(WEB, 'app.html'), 'utf8');
  assert.match(html, /href="\/app\/app\.css"/);
  assert.match(html, /src="\/app\/app\.js"/);
  const js = APP_JS;
  assert.ok(!/https?:\/\/cdn|unpkg|jsdelivr/.test(js), '前端不应引外链 CDN');
  // 前端只保留音乐 / MV / 我的；阅读前端已移除，后端阅读接口和书源仍保留给壳子。
  assert.ok(js.includes('/m/music/rest/'), '前端没接 Subsonic 音乐出口');
  assert.ok(!/id="view-read"|data-tab="read"/.test(html), '阅读页签/页面应已移除');
  assert.ok(!/id="view-watch"|data-tab="watch"/.test(html), '影视页签/页面已移除');
  assert.ok(!js.includes('/api/v1/play'), '前端不再接影视播放接口');
  for (const id of ['view-music', 'view-mv', 'view-mine', 'musicHome', 'mvMore', 'bottomNav', 'mvModal']) assert.match(html, new RegExp(id));
  assert.match(html, /data-tab="mv"/);
  assert.match(js, /api\/v1\/music\/mv\/(feed|search)/);
  assert.match(js, /function openMv/);
  assert.match(js, /api\/v1\/music\/mv\/play/);
  assert.match(js, /mv-badge/);
  assert.match(html, /完整 MV 优先/);
});

test('我的页概览与 MV 聚合信息可核验', () => {
  const html = fs.readFileSync(path.join(WEB, 'app.html'), 'utf8');
  const js = APP_JS;
  for (const id of ['mvMeta', 'mineRecentList', 'mineRecentMore', 'minePoolOk', 'mineModRun']) {
    assert.match(html, new RegExp(`id="${id}"`), `缺 #${id}`);
    assert.ok(js.includes(`#${id}`) || js.includes(`'${id}'`), `#${id} 没有脚本接线`);
  }
  assert.match(js, /function renderMvMeta/);
  assert.match(js, /滚动自动加载/);
  assert.match(js, /function loadMineStats/);
  assert.match(js, /api\/v1\/pool/);
  assert.match(js, /api\/v1\/modules/);
  assert.match(js, /function decodeEntities/);
  assert.match(html, /听歌/);
});

test('音乐榜单先分组，切组时二级 chip 跟着重建', () => {
  const js = APP_JS;
  // 26 个榜单不能回到平铺；四个场景组必须存在。
  for (const name of ['热歌', '新歌', '风格', '地区']) {
    assert.ok(js.includes(`name: '${name}'`), `缺分组 ${name}`);
  }
  // 切一级组要按当前组重画二级 chip；只 toggle 选中态会把上一组的入口留在页面上。
  assert.match(js, /boardsInGroup\(S\.music\.boards, S\.music\.group\)/);
  assert.match(js, /tabs\.innerHTML = subBoards\.map/);
  assert.match(js, /tabs\.classList\.toggle\('hidden'/);
});

test('音乐首页覆盖推荐/歌单/新碟/歌手/风格/最近播放', () => {
  const html = fs.readFileSync(path.join(WEB, 'app.html'), 'utf8');
  const js = APP_JS;
  assert.match(html, /data-mode="home"/);
  assert.match(js, /getRecommendedSongs/);
  assert.match(js, /getAlbumList2/);
  assert.match(js, /getArtists/);
  assert.match(js, /getGenres/);
  assert.match(js, /\/api\/v1\/music\/recommend/);
  assert.match(js, /function loadRecentPlays/);
  assert.match(js, /function rememberPlay/);
  assert.match(js, /function openMyFavorites/);
});

test('MV 首页与搜索都能自动加载下一页', () => {
  const html = fs.readFileSync(path.join(WEB, 'app.html'), 'utf8');
  const js = APP_JS;
  assert.match(html, /id="mvMore"/);
  assert.match(html, /id="mvMoreBtn"/);
  assert.match(js, /function loadMoreMv/);
  assert.match(js, /function maybeMvMore/);
  assert.match(js, /hasMore/);
  assert.match(js, /page: page/);
});

test('模块自带前端必须成对声明', () => {
  const dir = path.join(ROOT, 'src/modules/builtin');
  for (const id of fs.readdirSync(dir)) {
    const file = path.join(dir, id, 'manifest.json');
    if (!fs.existsSync(file)) continue;
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!m.webAlias && !m.webEntry) continue;
    assert.match(m.webAlias, /^\//, `${id} 的 webAlias 必须是绝对路径`);
    assert.match(m.webEntry, /^\//, `${id} 的 webEntry 必须是绝对路径`);
    assert.ok(m.webEntry.startsWith(m.webAlias), `${id} 的 webEntry 必须挂在 webAlias 下`);
  }
});

test('管理台第一屏保留音乐前端入口且不再暴露阅读页', () => {
  const page = fs.readFileSync(path.join(ROOT, 'src/server/admin/page.html'), 'utf8');
  const core = fs.readFileSync(path.join(ROOT, 'src/server/admin/app/00-core.js'), 'utf8');
  // 阅读前端已移除，管理台不再放阅读入口；音乐/MV 仍必须能从第一屏点进去。
  assert.ok(!/id="frontRead"/.test(page), '管理台不应再暴露阅读前端');
  assert.match(page, /id="frontMusic"[^>]*href="\/app\/#music"/);
  assert.ok(!/#frontRead/.test(core), '管理台脚本不应再绑定阅读入口');
  assert.match(core, /#frontMusic/);
  // 带 #hash 的地址不能把 token 拼到 hash 后面，否则服务端收不到。
  assert.match(core, /var hash = ''/);
  assert.match(core, /\+ hash/);
});
