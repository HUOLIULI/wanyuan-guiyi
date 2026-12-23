import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkArchitecture, checkModules, REVERSE_EDGE_LIMITS } from '../scripts/check-arch.mjs';

test('依赖方向：core 的模块不反向依赖 kernel / server', () => {
  const { violations } = checkArchitecture();
  assert.deepEqual(violations, [], '依赖方向被破坏：' + JSON.stringify(violations));
  assert.equal(checkArchitecture().checked, 13, '架构规则应覆盖 13 个域');
});

test('架构裁决：repo → ai 反向边锁在 2 条，加第三条必须红', async () => {
  const arch = checkArchitecture();
  assert.equal(arch.reverseEdges['repo -> ai'], 2, '当前 repo → ai 应为 2 条（诊断 + 归因）');
  assert.equal(REVERSE_EDGE_LIMITS['repo -> ai'], 2);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-arch-'));
  await fs.mkdir(path.join(root, 'src/repo'), { recursive: true });
  await fs.mkdir(path.join(root, 'src/ai'), { recursive: true });
  await fs.writeFile(path.join(root, 'src/ai/probe.js'), 'export const x = 1;\n');
  for (const name of ['one', 'two']) {
    await fs.writeFile(path.join(root, 'src/repo', `${name}.js`), "import { x } from '../ai/probe.js';\nexport default x;\n");
  }
  const two = checkArchitecture(root);
  assert.deepEqual(two.violations, [], '2 条反向边应放行');
  await fs.writeFile(path.join(root, 'src/repo/three.js'), "import { x } from '../ai/probe.js';\nexport default x;\n");
  const three = checkArchitecture(root);
  assert.equal(three.violations.length, 1);
  assert.match(three.violations[0].reason, /repo -> ai.*3 条.*上限 2/);
});

test('模块清单：内置套件与 10 个子模块齐全', () => {
  const { modules, problems } = checkModules();
  assert.deepEqual(problems, []);
  for (const id of ['suite', 'sources-core', 'packs-cn', 'jdd', 'danmu', 'music', 'musicbox', 'adult', 'hongguo', 'duoju', 'pikpak']) {
    assert.ok(modules.includes(id), `缺少模块 ${id}`);
  }
  assert.equal(modules.length, 11, '当前应有套件与 10 个子模块');
});
