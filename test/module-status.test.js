import test from 'node:test';
import assert from 'node:assert/strict';

import { moduleInfoOf } from '../src/core/module-status.js';
import { buildT4Config } from '../src/server/t4.js';

function mod(info) {
  return { statusInfo: () => info };
}

test('模块状态：服务停了算离线，原生模块 ready 算在线，手动源不受影响', () => {
  const modules = {
    get(id) {
      if (id === 'jdd') return mod({ id, name: '聚多多', kind: 'service', status: 'ready', enabled: true, service: { state: 'stopped' } });
      if (id === 'packs-cn') return mod({ id, name: '中文源包', kind: 'native', status: 'ready', enabled: true });
      return null;
    }
  };
  assert.equal(moduleInfoOf(modules, 'jdd').status, 'stopped');
  assert.equal(moduleInfoOf(modules, 'jdd').offline, true);
  assert.equal(moduleInfoOf(modules, 'packs-cn').online, true);
  assert.equal(moduleInfoOf(modules, 'packs-cn').offline, false);
  assert.equal(moduleInfoOf(modules, 'gone').status, 'missing');
  assert.equal(moduleInfoOf(modules, '').status, 'manual');
});

test('T4 出口不导出未运行模块的源，避免壳子拿到 /m/<id>/ 的死地址', () => {
  const modules = {
    get(id) {
      if (id === 'jdd') return mod({ id, name: '聚多多', kind: 'service', status: 'ready', enabled: true, service: { state: 'stopped' } });
      return mod({ id, name: id, kind: 'native', status: 'ready', enabled: true });
    }
  };
  const registry = {
    list: () => [
      { id: 'jdd-1', name: '聚多多短剧', module: 'jdd', engine: 'tvbox-json', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
      { id: 'pack-1', name: '源包影视', module: 'packs-cn', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} },
      { id: 'manual-1', name: '手动源', engine: 'drpy3', mediaType: 'video', enabled: true, channel: 'pure', raw: {} }
    ]
  };
  const all = buildT4Config({ registry, baseUrl: 'http://x', modules });
  assert.deepEqual(all.sites.map((x) => x.wanyuanId), ['pack-1', 'manual-1']);
  // 不传 modules 时保持原行为，CLI/单测里没有模块宿主也能构配置
  assert.equal(buildT4Config({ registry, baseUrl: 'http://x' }).sites.length, 3);
});
