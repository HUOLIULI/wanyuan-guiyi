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

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const WEB = path.join(ROOT, 'src/server/web');

test('前端三件套存在且同源', () => {
  for (const f of ['app.html', 'app.css', 'app.js']) {
    assert.ok(fs.existsSync(path.join(WEB, f)), `缺 ${f}`);
  }
  const html = fs.readFileSync(path.join(WEB, 'app.html'), 'utf8');
  assert.match(html, /href="\/app\/app\.css"/);
  assert.match(html, /src="\/app\/app\.js"/);
  const js = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  assert.ok(!/https?:\/\/cdn|unpkg|jsdelivr/.test(js), '前端不应引外链 CDN');
  // 阅读 + 音乐两条线的接口必须都在（网关 / Subsonic），改地址要同步改这里
  for (const api of ['/api/v1/sources', '/api/v1/search', '/api/v1/detail', '/api/v1/content', '/m/music/rest/']) {
    assert.ok(js.includes(api), `前端没接 ${api}`);
  }
  // 前端只做 Legado 阅读 + LX 音乐 + MV；影视入口与播放接口已主动移除，防止被误加回来
  assert.ok(!/id="view-watch"|data-tab="watch"/.test(html), '影视页签/页面已移除');
  assert.ok(!js.includes('/api/v1/play'), '前端不再接影视播放接口');
  // 完整 APK 壳层：四个主板块与 MV 入口必须真的接上，不能只摆按钮
  for (const id of ['view-mv', 'view-mine', 'bottomNav', 'mvModal']) assert.match(html, new RegExp(id));
  assert.match(html, /data-tab="mv"/);
  assert.match(js, /api\/v1\/music\/mv\/(feed|search)/);
  assert.match(js, /function openMv/);
  assert.match(js, /api\/v1\/music\/mv\/play/);
  assert.match(js, /mv-badge/);
  assert.match(html, /完整 MV 优先/);
});

test('音乐榜单先分组，切组时二级 chip 跟着重建', () => {
  const js = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  // 26 个榜单不能回到平铺；四个场景组必须存在。
  for (const name of ['热歌', '新歌', '风格', '地区']) {
    assert.ok(js.includes(`name: '${name}'`), `缺分组 ${name}`);
  }
  // 切一级组要按当前组重画二级 chip；只 toggle 选中态会把上一组的入口留在页面上。
  assert.match(js, /boardsInGroup\(S\.music\.boards, S\.music\.group\)/);
  assert.match(js, /tabs\.innerHTML = subBoards\.map/);
  assert.match(js, /tabs\.classList\.toggle\('hidden'/);
});

test('阅读搜索有单源兜底与超时收口', () => {
  const js = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(WEB, 'app.css'), 'utf8');
  // 单源无结果要能换源，不能只剩一句“没搜到”
  assert.match(js, /readAltNow/);
  assert.match(js, /readAlt/);
  assert.match(js, /searchReadAlternates/);
  // 换源结果必须按书名+作者去重，且卡片带来源
  assert.match(js, /it\.title \|\| ''\) \+ '\|'/);
  assert.match(js, /sourceName/);
  // 接口要有超时，慢源不能把整页永久卡在“搜索中”
  assert.match(js, /AbortController/);
  assert.match(js, /timeoutMs/);
  assert.match(css, /\.empty-act/);
});

test('阅读器有章节目录抽屉与续读记录', () => {
  const html = fs.readFileSync(path.join(WEB, 'app.html'), 'utf8');
  const js = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(WEB, 'app.css'), 'utf8');
  for (const id of ['rdTocBtn', 'rdTocMask', 'rdTocList', 'rdTocClose']) assert.match(html, new RegExp(id));
  // 目录必须能从当前章打开、点一条就跳章，不能只是摆一个按钮
  assert.match(js, /function openToc/);
  assert.match(js, /rd-toc-item/);
  assert.match(js, /openChapter\(Number\(b\.dataset\.i\)\)/);
  // 续读要存书名 / 封面 / 章节，且点击后回到原章
  assert.match(js, /wy-recent/);
  assert.match(js, /function rememberRead/);
  assert.match(js, /function recentHtml/);
  assert.match(js, /openReadDetail\(\{ sourceId: r\.source/);
  assert.match(css, /\.rd-toc-mask/);
  assert.match(css, /\.recent-book/);
  // 书架抽屉要有备份/恢复入口，且走服务端书架接口
  assert.match(js, /spExport/);
  assert.match(js, /spImport/);
  assert.match(js, /\/api\/v1\/shelf\/export/);
  assert.match(js, /\/api\/v1\/shelf\/import/);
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

test('管理台第一屏保留阅读 / 音乐前端入口', () => {
  const page = fs.readFileSync(path.join(ROOT, 'src/server/admin/page.html'), 'utf8');
  const core = fs.readFileSync(path.join(ROOT, 'src/server/admin/app/00-core.js'), 'utf8');
  // 收口成「源 / 接入 / 系统」后，成品前端仍必须能从第一屏点进去，不能只留旧书签。
  assert.match(page, /id="frontRead"[^>]*href="\/app\/"/);
  assert.match(page, /id="frontMusic"[^>]*href="\/app\/#music"/);
  assert.match(core, /#frontRead/);
  assert.match(core, /#frontMusic/);
  // 带 #hash 的地址不能把 token 拼到 hash 后面，否则服务端收不到。
  assert.match(core, /var hash = ''/);
  assert.match(core, /\+ hash/);
});
