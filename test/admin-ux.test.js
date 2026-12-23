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
