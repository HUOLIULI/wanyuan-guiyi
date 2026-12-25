import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('源池二级导航：影视/直播/猫源三个入口复用 showTab，不再需要深链', () => {
  const html = read('src/server/admin/page.html');
  const core = read('src/server/admin/app/00-core.js');
  assert.match(html, /data-hub="tvbox" data-sub="cms"[^>]*>影视</);
  assert.match(html, /data-hub="tv"[^>]*>直播</);
  assert.match(html, /data-hub="tvbox" data-sub="cat"[^>]*>猫源</);
  assert.match(core, /SOURCE_HUBS = \{ pool: 1, ai: 1, tvbox: 1, tv: 1 \}/);
  assert.match(core, /syncSourceHub\(tab\)/);
  assert.match(core, /data-sub="' \+ sub \+ '"/);
});

test('T9 直播空态：零源时显示可见添加入口，列表与空态互斥', () => {
  const html = read('src/server/admin/page.html');
  const iptv = read('src/server/admin/app/80-iptv.js');
  assert.match(html, /id="tvEmpty" hidden/);
  assert.match(html, /id="btnTvEmptyAdd"/);
  assert.match(html, /id="btnTvEmptyReload"/);
  assert.match(iptv, /empty\.hidden = !!list\.length/);
  assert.match(iptv, /wrap\.hidden = !list\.length/);
  assert.match(iptv, /function openTvAdd\(force\)/);
});

test('V25 直播预览：弹层、同源代理与随包 hls.js 都有落点', () => {
  const html = read('src/server/admin/page.html');
  const iptv = read('src/server/admin/app/80-iptv.js');
  const admin = read('src/server/admin.js');
  const app = read('src/server/app.js');
  assert.match(html, /id="tvPlayerMask" hidden/);
  assert.match(html, /id="tvPlayerVideo"/);
  assert.match(html, /id="tvPlayerClose"/);
  assert.match(iptv, /function tvPreview\(c(?:, override)?\)/);
  assert.match(iptv, /\/proxy\?url=' \+ encodeURIComponent\(url\)/);
  assert.match(iptv, /Hls\.isSupported\(\)/);
  assert.match(iptv, /tvState\.hls\.destroy\(\)/);
  assert.match(admin, /src="\/admin\/hls\.min\.js"/);
  assert.match(app, /pathname === '\/admin\/hls\.min\.js'/);
  const hls = fs.statSync(path.join(ROOT, 'src/server/admin/vendor/hls.min.js'));
  assert.ok(hls.size > 100_000, 'hls.min.js 应随包提供完整实现');
});

test('#sources/list 旧链接落到 #sources 同视图，hash 不重写', () => {
  const router = read('src/server/admin/app/99-router.js');
  assert.match(router, /parts\[0\] === 'sources' && parts\[1\] === 'list'/);
  assert.match(router, /showTab\('sources', \{ noHash: true \}\)/);
});

test('影视导入不再维护第二套表单，按钮跳源池统一导入面板', () => {
  const html = read('src/server/admin/page.html');
  const tvbox = read('src/server/admin/app/30-tvbox.js');
  const importer = read('src/server/admin/app/50-import.js');
  assert.doesNotMatch(html, /tbImpPanel/);
  assert.doesNotMatch(tvbox, /submitTbImport|toggleTbImport|paintTbImp/);
  assert.match(tvbox, /window\.__wyImportPanel\(true\)/);
  assert.match(importer, /window\.__wyImportPanel = toggleImport/);
});

test('源池行内删除/频道与候选待入库徽标都有落点', () => {
  const pool = read('src/server/admin/app/25-pool-30-actions.js');
  const poolRow = read('src/server/admin/app/25-pool-10-kpis.js');
  const repo = read('src/server/admin/app/60-repo.js');
  assert.match(pool, /function poolDelete\(x, btn\)/);
  assert.match(pool, /function poolSetChannel\(x, btn\)/);
  assert.match(poolRow, /poolDelete\(x, delBtn\)/);
  assert.match(poolRow, /poolSetChannel\(x, chBtn\)/);
  assert.match(repo, /btnCandPending/);
  assert.match(repo, /Number\(d\.candidates \|\| 0\) - Number\(d\.imported \|\| 0\)/);
});

test('C5 单条巡检动作只在可见源池行，不在隐藏源表里留第二份', () => {
  const pool = fs.readFileSync(path.join(ROOT, 'src/server/admin/app/25-pool-10-kpis.js'), 'utf8');
  assert.match(pool, /__wyRevivePatrolSource\(x, restore\)/);
  assert.match(pool, /__wyTogglePatrolKeep\(x, !kept, protect\)/);
  assert.match(pool, /text: '直接启用'/);
  const hidden = fs.readFileSync(path.join(ROOT, 'src/server/admin/app/20-sources.js'), 'utf8');
  assert.doesNotMatch(hidden, /__wyRevivePatrolSource/);
  assert.doesNotMatch(hidden, /__wyTogglePatrolKeep/);
});

test('V26 EPG：XMLTV 面板、节目单弹层、频道行节目条与 epgId 手工绑定都有落点', () => {
  const html = read('src/server/admin/page.html');
  const iptv = read('src/server/admin/app/80-iptv.js');
  const server = read('src/server/iptv.js');
  assert.match(html, /id="epgPanel"/);
  assert.match(html, /id="epgUrl"/);
  assert.match(html, /id="btnEpgAdd"/);
  assert.match(html, /id="epgMask" hidden/);
  assert.match(html, /id="epgGuideBody"/);
  assert.match(iptv, /function loadEpg\(noReload\)/);
  assert.match(iptv, /function renderEpgSources\(\)/);
  assert.match(iptv, /function tvGuide\(c\)/);
  assert.match(iptv, /class: 'ch-epg'/);
  assert.match(iptv, /epgId: String\(epgIn\.value \|\| ''\)\.trim\(\)/);
  assert.match(server, /router\.get\('\/api\/v1\/iptv\/epg'/);
  assert.match(server, /router\.get\('\/api\/v1\/iptv\/epg\/guide'/);
  assert.match(server, /m\.epg\.decorate\(items\)/);
});

test('V27 EPG：面板移入频道页、过期标记、公开示例与自动刷新作业都有落点', () => {
  const html = read('src/server/admin/page.html');
  const iptv = read('src/server/admin/app/80-iptv.js');
  const jobs = read('src/automation/jobs.js');
  const scheduler = read('src/automation/scheduler.js');
  assert.match(html, /<details class="panel epg-panel" id="epgPanel" open>/);
  assert.match(html, /id="tv-ch">[\s\S]*id="epgPanel"[\s\S]*id="chBody"/);
  assert.match(html, /id="epgSample"/);
  assert.match(iptv, /panel\.open = !list\.length \|\| \(d\.stale \|\| 0\) > 0/);
  assert.match(iptv, /stale \? '过期'/);
  assert.match(iptv, /epg\.pw\/xmltv\/epg_CN\.xml/);
  assert.match(jobs, /id: 'epgrefresh'/);
  assert.match(jobs, /runEpgRefresh/);
  assert.match(scheduler, /刷新 \$\{result\.refreshed\.length\} 个节目单源/);
});

test('V30 条件刷新：304 不重解析、直播源自动重拉、骤减保护都有落点', () => {
  const iptv = read('src/server/admin/app/80-iptv.js');
  const jobs = read('src/automation/jobs.js');
  const scheduler = read('src/automation/scheduler.js');
  const store = read('src/iptv/store.js');
  const epg = read('src/iptv/epg.js');
  assert.match(iptv, /上游没变化，已确认/);
  assert.match(iptv, /节目单没变化，已确认/);
  assert.match(jobs, /id: 'iptvrefresh'/);
  assert.match(jobs, /runIptvRefresh/);
  assert.match(store, /shrinkGuard/);
  assert.match(epg, /If-None-Match|conditionalHeaders/);
  assert.match(scheduler, /直播源：变化/);
});

test('V31 刷新记录：最近三次可展开、失败退避在源行可见', () => {
  const iptv = read('src/server/admin/app/80-iptv.js');
  const jobs = read('src/automation/jobs.js');
  const scheduler = read('src/automation/scheduler.js');
  const store = read('src/iptv/store.js');
  const epg = read('src/iptv/epg.js');
  const history = read('src/core/refresh-history.js');
  assert.match(iptv, /最近 ' \+ h\.length \+ ' 次刷新/);
  assert.match(iptv, /连败 ' \+ \(s\.failCount \|\| 1\) \+ ' 次/);
  assert.match(store, /refreshSummary\(s\)/);
  assert.match(epg, /refreshSummary\(s, now\)/);
  assert.match(history, /MAX_HISTORY = 3/);
  assert.match(history, /72 \* HOUR/);
  assert.match(jobs, /s\.backoff/);
  assert.match(scheduler, /退避 \$\{result\.backoff\}/);
});

test('V28 回看：tvg-id 与 catchup 透传、频道徽标、节目单回看按钮都有落点', () => {
  const iptv = read('src/server/admin/app/80-iptv.js');
  const server = read('src/server/iptv.js');
  const store = read('src/iptv/store.js');
  const parse = read('src/iptv/parse.js');
  assert.match(parse, /export function catchupOf\(line\)/);
  assert.match(parse, /defaults = catchupOf\(line\)/);
  assert.match(store, /tvgId: it\.tvgId \|\| ''/);
  assert.match(store, /catchup: it\.catchup \? \{ \.\.\.it\.catchup \} : null/);
  assert.match(store, /catchupUrl\(\{ key, start, end, now = Date\.now\(\) \} = \{\}\)/);
  assert.match(store, /attrs\.push\(`tvg-id=/);
  assert.match(store, /catchup-source=/);
  assert.match(server, /router\.post\('\/api\/v1\/iptv\/channels\/catchup'/);
  assert.match(server, /tvgId: c\.tvgId \|\| ''/);
  assert.match(iptv, /function tvCatchup\(c, p\)/);
  assert.match(iptv, /text: on \? '从头看' : '回看'/);
  assert.match(iptv, /channels\/catchup/);
});

test('V29 EPG：tvg-id 自动对齐、多源优先级上移下移都有落点', () => {
  const epg = read('src/iptv/epg.js');
  const iptv = read('src/server/admin/app/80-iptv.js');
  const server = read('src/server/iptv.js');
  assert.match(epg, /candidates\(name = '', epgId = '', tvgId = ''\)/);
  assert.match(epg, /this\.candidates\(c\.name, c\.epgId, c\.tvgId\)/);
  assert.match(epg, /async move\(id, direction\)/);
  assert.match(epg, /usable\.find\(\(x\) => x\.fresh\) \|\| usable\[0\]/);
  assert.match(server, /body\.action === 'up' \|\| body\.action === 'down'/);
  assert.match(server, /needEpg\(\)\.guide\(\{[\s\S]*tvgId: q\.tvgId \|\| ''/);
  assert.match(iptv, /var up = move\('↑'/);
  assert.match(iptv, /var down = move\('↓'/);
  assert.match(iptv, /body: \{ action: 'up' \}/);
  assert.match(iptv, /!c\.epgId && c\.tvgId \? '&tvgId='/);
});
