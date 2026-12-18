import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteManifestText } from '../src/kernel/bridge.js';

test('LX manifest 的 start_url/scope/icons 改到模块前缀', () => {
  const raw = JSON.stringify({ name: 'LX', start_url: '/', scope: '/', icons: [{ src: '/assets/logo.svg' }] });
  const d = JSON.parse(rewriteManifestText(raw, '/m/music'));
  assert.equal(d.start_url, '/m/music/');
  assert.equal(d.scope, '/m/music/');
  assert.equal(d.icons[0].src, '/m/music/assets/logo.svg');
});

test('已经带模块前缀的图标不二次追加', () => {
  const raw = JSON.stringify({ icons: [{ src: '/m/music/assets/logo.svg' }] });
  const d = JSON.parse(rewriteManifestText(raw, '/m/music'));
  assert.equal(d.icons[0].src, '/m/music/assets/logo.svg');
});
