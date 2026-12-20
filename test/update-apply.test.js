import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyStagedUpdate, rollbackMoved } from '../src/server/update-apply.js';

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-apply-'));
  await fs.mkdir(path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'config'), { recursive: true });
  await fs.mkdir(path.join(root, 'data'), { recursive: true });
  await fs.mkdir(path.join(root, 'apps/builtin'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), '{"version":"1.0.0"}\n');
  await fs.writeFile(path.join(root, 'src/index.js'), 'OLD\n');
  await fs.writeFile(path.join(root, 'apps/builtin/old.js'), 'OLD\n');
  await fs.writeFile(path.join(root, 'config/keep.json'), '{"keep":true}\n');
  await fs.writeFile(path.join(root, 'data/keep.txt'), 'keep\n');
  await fs.writeFile(path.join(root, '.env'), 'SECRET=1\n');
  await fs.writeFile(path.join(root, 'restart-marker.mjs'),
    "import fs from 'node:fs'; fs.writeFileSync('restarted.txt', 'ok');\n");

  const stage = path.join(root, '.runtime/updates/stage');
  await fs.mkdir(path.join(stage, 'src'), { recursive: true });
  await fs.mkdir(path.join(stage, 'apps/builtin'), { recursive: true });
  await fs.writeFile(path.join(stage, 'package.json'), '{"version":"1.0.1"}\n');
  await fs.writeFile(path.join(stage, 'src/index.js'), 'NEW\n');
  await fs.writeFile(path.join(stage, 'apps/builtin/new.js'), 'NEW\n');
  return { root, stage, updates: path.join(root, '.runtime/updates') };
}

const job = (root, stage, extra = {}) => ({
  root,
  stageRoot: stage,
  version: '1.0.1',
  fromVersion: '1.0.0',
  jobId: 'test-job',
  pid: 0,
  entry: 'restart-marker.mjs',
  args: [],
  logFile: path.join(root, '.runtime/updates/update.log'),
  resultFile: path.join(root, '.runtime/updates/result.json'),
  ...extra
});

test('替换：代码换新、配置与数据保留、备份旧代码并拉起服务', async () => {
  const { root, stage, updates } = await setup();
  const result = await applyStagedUpdate(job(root, stage));
  assert.equal(result.ok, true);
  assert.equal(result.restarted, true);
  assert.equal(await fs.readFile(path.join(root, 'package.json'), 'utf8'), '{"version":"1.0.1"}\n');
  assert.equal(await fs.readFile(path.join(root, 'src/index.js'), 'utf8'), 'NEW\n');
  assert.equal(await fs.readFile(path.join(root, 'apps/builtin/old.js'), 'utf8').catch(() => ''), '', '被替换目录里的旧文件应随目录一起进备份');
  assert.equal(await fs.readFile(path.join(root, 'config/keep.json'), 'utf8'), '{"keep":true}\n');
  assert.equal(await fs.readFile(path.join(root, 'data/keep.txt'), 'utf8'), 'keep\n');
  assert.equal(await fs.readFile(path.join(root, '.env'), 'utf8'), 'SECRET=1\n');
  assert.equal(await fs.readFile(path.join(result.backupDir, 'src/index.js'), 'utf8'), 'OLD\n');

  let restarted = '';
  for (let i = 0; i < 50; i += 1) {
    restarted = await fs.readFile(path.join(root, 'restarted.txt'), 'utf8').catch(() => '');
    if (restarted) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal(restarted, 'ok');
  assert.ok(await fs.stat(path.join(updates, 'result.json')).then((s) => s.isFile()));
  await fs.rm(root, { recursive: true, force: true });
});

test('替换：版本不一致时不动任何文件', async () => {
  const { root, stage } = await setup();
  await fs.writeFile(path.join(stage, 'package.json'), '{"version":"9.9.9"}\n');
  const result = await applyStagedUpdate(job(root, stage));
  assert.equal(result.ok, false);
  assert.match(result.error, /不一致/);
  assert.equal(await fs.readFile(path.join(root, 'package.json'), 'utf8'), '{"version":"1.0.0"}\n');
  assert.equal(await fs.readFile(path.join(root, 'src/index.js'), 'utf8'), 'OLD\n');
  await fs.rm(root, { recursive: true, force: true });
});

test('回滚：逆序删新文件并把备份搬回原位', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-rollback-'));
  const backup = path.join(root, 'backup');
  await fs.mkdir(backup, { recursive: true });
  await fs.writeFile(path.join(backup, 'a.txt'), 'old-a');
  await fs.writeFile(path.join(root, 'a.txt'), 'new-a');
  await fs.writeFile(path.join(root, 'b.txt'), 'new-b');
  const err = await rollbackMoved([
    { rel: 'a.txt', target: path.join(root, 'a.txt'), backup: path.join(backup, 'a.txt'), hadOld: true },
    { rel: 'b.txt', target: path.join(root, 'b.txt'), backup: '', hadOld: false }
  ]);
  assert.equal(err, '');
  assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'old-a');
  assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8').catch(() => ''), '');
  await fs.rm(root, { recursive: true, force: true });
});
