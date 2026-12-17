import test from 'node:test';
import assert from 'node:assert/strict';
import { checkArchitecture, checkModules } from '../scripts/check-arch.mjs';

test('依赖方向：core 的模块不反向依赖 kernel / server', () => {
  const { violations } = checkArchitecture();
  assert.deepEqual(violations, [], '依赖方向被破坏：' + JSON.stringify(violations));
});

test('模块清单：内置 8 个模块齐全', () => {
  const { modules, problems } = checkModules();
  assert.deepEqual(problems, []);
  for (const id of ['suite', 'sources-core', 'packs-cn', 'jdd', 'danmu', 'music', 'adult']) {
    assert.ok(modules.includes(id), `缺少模块 ${id}`);
  }
  assert.equal(modules.length, 8, '当前只应有套件与 7 个子模块');
});
