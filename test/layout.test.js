/**
 * 端口与出口的「版式」规则。
 *
 * 这几条不是功能，是约定；破了不会立刻报错，只会在用户机器上变成
 * 「怎么又多了个端口」「同一条地址怎么出现两次」。所以用测试钉住：
 *   1. 服务型模块一律 port=0，由总服务随机回环 + 7788 统一出口
 *   2. 模块对外声明的 outlets 路径合法且全局不重复
 *   3. apiIndex 只描述模块自己的接口，路径在本模块内不重复
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { normalizeManifest } from '../src/kernel/manifest.js';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const BUILTIN = path.join(ROOT, 'src/modules/builtin');

function manifests() {
  return fs
    .readdirSync(BUILTIN)
    .map((id) => path.join(BUILTIN, id, 'manifest.json'))
    .filter((p) => fs.existsSync(p))
    .map((p) => ({ file: p, raw: JSON.parse(fs.readFileSync(p, 'utf8')) }));
}

test('服务型模块不再占固定端口', () => {
  for (const { file, raw } of manifests()) {
    if (raw.kind !== 'service' && raw.kind !== 'binary') continue;
    assert.ok(raw.service, `${raw.id} 缺 service 段`);
    assert.ok(!raw.service.port, `${path.basename(path.dirname(file))} 还写着固定端口 ${raw.service.port}，应改成 0`);
  }
});

test('outlets 路径合法且全局不重复', () => {
  const seen = new Map();
  for (const { raw } of manifests()) {
    for (const o of raw.outlets || []) {
      assert.match(o.path, /^\//, `${raw.id} 的 outlet 必须是绝对路径：${o.path}`);
      if (seen.has(o.path)) assert.fail(`outlet ${o.path} 同时出现在 ${seen.get(o.path)} 和 ${raw.id}`);
      seen.set(o.path, raw.id);
    }
  }
});

test('apiIndex 在本模块内不重复', () => {
  for (const { raw } of manifests()) {
    const paths = (raw.apiIndex || []).map((a) => a.path);
    assert.equal(new Set(paths).size, paths.length, `${raw.id} 的 apiIndex 有重复路径`);
  }
});

test('normalizeManifest 保留 outlets（界面靠它渲染，不能被过滤掉）', () => {
  const raw = {
    id: 'demo-outlet',
    name: '出口演示',
    kind: 'service',
    service: { cwd: '.', entry: 'server.js', port: 0 },
    outlets: [{ path: '/demo', label: '演示出口', desc: '给壳子填的地址' }]
  };
  const m = normalizeManifest(raw, '/tmp/demo-outlet');
  assert.equal(m.outlets.length, 1);
  assert.equal(m.outlets[0].path, '/demo');
  assert.equal(m.outlets[0].label, '演示出口');
});
