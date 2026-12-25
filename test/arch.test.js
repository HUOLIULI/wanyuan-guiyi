import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkArchitecture, checkModules, REVERSE_EDGE_LIMITS } from '../scripts/check-arch.mjs';

test('依赖方向：core 的模块不反向依赖 kernel / server', () => {
  const arch = checkArchitecture();
  assert.deepEqual(arch.violations, [], '依赖方向被破坏：' + JSON.stringify(arch.violations));
  // V35 时 radio 已作为独立能力包加入 check-arch.mjs（RULES 第 14 个域），同步计数。
  assert.equal(arch.checked, 14, '架构规则应覆盖 14 个域');
  assert.deepEqual(arch.missingImports, [], '本地引用目标不存在：' + JSON.stringify(arch.missingImports));
  assert.ok(arch.localImports > 500, `本地引用应覆盖全仓，当前 ${arch.localImports}`);
});

test('本地引用存在性：目标缺失会红，注释/字符串夹具不算引用', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-arch-refs-'));
  await fs.mkdir(path.join(root, 'src/core'), { recursive: true });
  const entry = path.join(root, 'src/core/a.js');
  await fs.writeFile(entry, "import './missing.js';\n");
  let arch = checkArchitecture(root);
  assert.equal(arch.missingImports.length, 1);
  assert.equal(arch.missingImports[0].specifier, './missing.js');

  await fs.writeFile(path.join(root, 'src/core/missing.js'), 'export const ok = 1;\n');
  await fs.writeFile(entry, [
    "import './missing.js';",
    "import './dir';",
    "const fixture = \"import './also-missing.js'\";",
    "// require('./commented-out.js')",
    "export { fixture };"
  ].join('\n'));
  await fs.mkdir(path.join(root, 'src/core/dir'));
  await fs.writeFile(path.join(root, 'src/core/dir/index.js'), 'export const dir = 1;\n');
  arch = checkArchitecture(root);
  assert.deepEqual(arch.missingImports, []);
  await fs.rm(root, { recursive: true, force: true });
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
