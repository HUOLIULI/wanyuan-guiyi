import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isAuthFreePath } from '../src/server/auth-paths.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const ADMIN = path.join(ROOT, 'src/server/admin');
const read = (p) => fs.readFileSync(path.join(ADMIN, p), 'utf8');

/** 读 PNG 的 IHDR：宽高必须和清单里声明的一致，否则浏览器判定图标不可用。 */
function pngSize(file) {
  const buf = fs.readFileSync(path.join(ADMIN, file));
  assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG', `${file} 不是 PNG`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${file} 缺 IHDR`);
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

test('PWA 清单：字段完整、图标声明与实际尺寸一致', () => {
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.name, '万源归一 · 控制台');
  assert.equal(manifest.short_name, '万源归一');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.lang, 'zh-CN');
  assert.match(manifest.theme_color, /^#[0-9A-Fa-f]{6}$/);
  assert.match(manifest.background_color, /^#[0-9A-Fa-f]{6}$/);

  const icons = manifest.icons || [];
  assert.ok(icons.length >= 3, '至少要有 192 / 512 / maskable 三枚');
  const sizes = icons.map((i) => i.sizes);
  assert.ok(sizes.includes('192x192'));
  assert.ok(sizes.includes('512x512'));
  assert.ok(icons.some((i) => i.purpose === 'maskable'), '缺 maskable 图标，安卓启动器会裁切');
  for (const icon of icons) {
    const file = icon.src.replace('/admin/', '');
    const [w, h] = icon.sizes.split('x').map(Number);
    const real = pngSize(file);
    assert.deepEqual(real, { width: w, height: h }, `${icon.src} 声明 ${icon.sizes}，实际 ${real.width}x${real.height}`);
  }
  // 快捷方式要落在真实存在的页签 hash 上（管理台用 #pool / #ai / #api 切页）
  for (const sc of manifest.shortcuts || []) {
    assert.match(sc.url, /^\/#[a-z]+$/, `快捷方式 ${sc.name} 应指向页签 hash`);
  }
});

test('PWA 静态件免 token：浏览器子请求不带 ?token=，否则装不上', () => {
  for (const p of ['/admin/manifest.webmanifest', '/admin/pwa/icon-192.png', '/admin/pwa/offline.html', '/sw.js']) {
    assert.equal(isAuthFreePath(p), true, `${p} 必须免鉴权`);
  }
  // 反面：管理台首页之外的敏感路径不能被顺手放开
  assert.equal(isAuthFreePath('/api/v1/sources'), false);
  assert.equal(isAuthFreePath('/t4-adult.json'), false);
});

test('Service Worker：接口与出口明确 bypass，导航网络优先', () => {
  const sw = read('sw.js');
  // 出口与接口不进缓存：这条是硬约束，改了会把过期源表塞给壳子
  const bypass = sw.match(/const BYPASS_PREFIXES = \[([\s\S]*?)\];/);
  assert.ok(bypass, 'BYPASS_PREFIXES 不见了');
  for (const p of ['/api/', '/export/', '/proxy', '/t4']) {
    assert.ok(bypass[1].includes(`'${p}'`), `bypass 名单缺 ${p}`);
  }
  assert.match(sw, /request\.mode === 'navigate'/, '导航要单独处理');
  assert.match(sw, /async function networkFirstNavigation/);
  // 只接管管理台根路径，模块页面等导航交还浏览器
  assert.match(sw, /url\.pathname === '\/' \|\| url\.pathname === '\/index\.html'/);
  // 只处理同源 GET
  assert.match(sw, /if \(request\.method !== 'GET'\) return;/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
});

test('管理台 head 声明清单与图标，安装引导在 03-pwa 分片里', () => {
  const admin = fs.readFileSync(path.join(ROOT, 'src/server/admin.js'), 'utf8');
  assert.match(admin, /<link rel="manifest" href="\/admin\/manifest\.webmanifest"\/>/);
  assert.match(admin, /rel="apple-touch-icon" href="\/admin\/pwa\/apple-touch-icon\.png"/);
  assert.match(admin, /name="apple-mobile-web-app-capable" content="yes"/);
  assert.match(admin, /name="theme-color" content="#0F1419"/);

  const pwa = read('app/03-pwa.js');
  assert.match(pwa, /navigator\.serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/);
  // 只有安全上下文才注册：局域网 http 下浏览器本来就不允许
  assert.match(pwa, /location\.protocol === 'https:'/);
  assert.match(pwa, /beforeinstallprompt/);
  assert.match(pwa, /iPad\|iPhone\|iPod/);
});
