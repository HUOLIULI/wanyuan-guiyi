import test from 'node:test';
import assert from 'node:assert/strict';
import { checkArchitecture, checkModules } from '../scripts/check-arch.mjs';

test('依赖方向：core 的模块不反向依赖 kernel / server', () => {
  const { violations } = checkArchitecture();
  assert.deepEqual(violations, [], '依赖方向被破坏：' + JSON.stringify(violations));
  assert.equal(checkArchitecture().checked, 13, '架构规则应覆盖 13 个域');
});

test('模块清单：内置套件与 10 个子模块齐全', () => {
  const { modules, problems } = checkModules();
  assert.deepEqual(problems, []);
  for (const id of ['suite', 'sources-core', 'packs-cn', 'jdd', 'danmu', 'music', 'musicbox', 'adult', 'hongguo', 'duoju', 'pikpak']) {
    assert.ok(modules.includes(id), `缺少模块 ${id}`);
  }
  assert.equal(modules.length, 11, '当前应有套件与 10 个子模块');
});
