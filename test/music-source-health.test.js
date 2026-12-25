/**
 * 音乐音源统一健康测试：
 *   - testVerdict 纯函数：成功清零、警告不计连败、连败阈值自动停用判定、已停用不重复写；
 *   - 连续失败达阈值（测试用 2，默认阈值 3 另测）后经 enabled-state 写
 *     {enabled:false, reason:'patrol', by:'music-health', at}；
 *   - 成功一次清零；人工启用是恢复入口（reason 清空、连败归零）；
 *   - GET /api/v1/music/sources 经真实 HTTP 输出健康字段，POST .../:id/test 可手动触发。
 *
 * 不依赖外网：音源是本地临时脚本，GitHub 检查/更新链路不在本测试范围。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicSourceManager, testVerdict, DEFAULT_FAIL_THRESHOLD } from '../src/server/music-sources.js';
import { Router } from '../src/server/http.js';
import { registerUpdateRoutes } from '../src/server/routes/update.js';

const ID = '星澜聚合音源.js';
const VALID = (version = '1.0.0') => `
/** @name 星澜聚合音源 @version v${version} @author 测试 */
const { EVENT_NAMES, on, send } = globalThis.lx;
on(EVENT_NAMES.request, ({ source }) => ({ source, version: '${version}' }));
send(EVENT_NAMES.inited, { status: true, sources: { kg: {}, tx: {} } });
`;
// 注意：不能在注释里写 globalThis.lx / EVENT_NAMES 字样——校验是正则匹配原文、不剥注释。
const INVALID = 'const brokenSource = () => { throw new Error("missing lx runtime"); };\n';

async function makeRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-music-health-'));
  // 与 test/music-sources.test.js 相同的最小运行时目录结构。
  await fs.mkdir(path.join(root, 'vendor/projects/lx-music-sync-server/data/users/source'), { recursive: true });
  await fs.mkdir(path.join(root, 'apps/builtin/music/source'), { recursive: true });
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/念心音源.js'), '// placeholder');
  await fs.writeFile(path.join(root, 'apps/builtin/music/source/星澜聚合音源.js'), VALID());
  const dir = path.join(root, 'data/modules/music/lx/users/source/wanyuan');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, ID), VALID());
  await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify([{
    id: ID,
    name: '星澜聚合音源',
    version: '1.0.0',
    enabled: true,
    supportedSources: ['kg', 'tx']
  }], null, 2));
  return { root, dir, metaFile: path.join(dir, 'sources.json'), sourceFile: path.join(dir, ID) };
}

async function makeManager(t, { threshold = 2 } = {}) {
  const fixture = await makeRoot();
  const configDir = path.join(fixture.root, 'config');
  const m = await new MusicSourceManager({
    root: fixture.root,
    configDir,
    config: { musicSources: { failThreshold: threshold } }
  }).load();
  t.after(async () => { await fs.rm(fixture.root, { recursive: true, force: true }); });
  return { ...fixture, m };
}

test('testVerdict：成功清零、警告不增连败、阈值停用、已停用不重复触发', () => {
  assert.deepEqual(
    testVerdict({ ok: true, failCount: 2, threshold: 3 }),
    { status: 'ok', failCount: 0, threshold: 3, shouldDisable: false, error: '' }
  );
  const degraded = testVerdict({ ok: true, degraded: true, failCount: 2, threshold: 3 });
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.failCount, 2, '警告不是硬失败，不应增加或清零连败');
  assert.equal(degraded.shouldDisable, false);

  const first = testVerdict({ ok: false, failCount: 0, threshold: 2 });
  assert.equal(first.status, 'failed');
  assert.equal(first.failCount, 1);
  assert.equal(first.shouldDisable, false);

  const second = testVerdict({ ok: false, failCount: 1, threshold: 2 });
  assert.equal(second.failCount, 2);
  assert.equal(second.shouldDisable, true, '达到阈值且当前启用才停用');

  const alreadyOff = testVerdict({ ok: false, failCount: 9, threshold: 2, enabled: false });
  assert.equal(alreadyOff.shouldDisable, false, '已停用的源不再重复写停用事件');

  const unknown = testVerdict({ failCount: 1 });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.failCount, 1);
  assert.equal(unknown.shouldDisable, false);

  assert.equal(DEFAULT_FAIL_THRESHOLD, 3);
  const defaultThreshold = testVerdict({ ok: false, failCount: 2, enabled: true });
  assert.equal(defaultThreshold.threshold, 3);
  assert.equal(defaultThreshold.shouldDisable, true);
});

test('连续两次测试失败自动停用：写 reason/by/at，列表输出健康字段；成功清零但不擅自恢复', async (t) => {
  const { m, metaFile, sourceFile } = await makeManager(t, { threshold: 2 });

  // 首次成功：建立 lastTestAt 与 ok 结论。
  const ok = await m.testSource(ID);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.failCount, 0);
  assert.equal(ok.enabled, true);
  assert.ok(ok.lastTestAt);
  assert.equal(ok.lastVerdict, 'ok');

  await fs.writeFile(sourceFile, INVALID);
  const f1 = await m.testSource(ID);
  assert.equal(f1.status, 'failed');
  assert.equal(f1.failCount, 1);
  assert.equal(f1.enabled, true, '未到阈值不能停用');
  assert.match(f1.lastError, /LX|EVENT_NAMES|空/);

  const f2 = await m.testSource(ID);
  assert.equal(f2.failCount, 2);
  assert.equal(f2.autoDisabled, true);
  assert.equal(f2.enabled, false);
  assert.equal(f2.reason, 'patrol');
  assert.equal(f2.by, 'music-health');
  assert.ok(typeof f2.at === 'number' && f2.at > 0);

  const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
  const entry = meta.find((x) => x.id === ID);
  assert.equal(entry.enabled, false);
  assert.equal(entry.reason, 'patrol');
  assert.equal(entry.by, 'music-health');
  assert.ok(typeof entry.at === 'number');
  assert.equal(entry.disabledBy, 'patrol', '旧读侧 disabledBy 镜像保持兼容');

  // GET 列表的扁平健康字段与统一状态。
  const list = await m.list();
  const row = list.find((x) => x.id === ID);
  assert.equal(row.enabled, false);
  assert.equal(row.reason, 'patrol');
  assert.equal(row.enabledBy, 'music-health');
  assert.equal(row.status, 'failed');
  assert.equal(row.failCount, 2);
  assert.equal(row.lastVerdict, 'failed');
  assert.ok(row.lastTestAt);
  assert.ok(row.lastError);
  assert.equal(row.healthThreshold, 2);
  assert.equal(row.enabledState.reason, 'patrol');
  assert.equal(row.autoDisabled, true);

  // 恢复合法脚本后测试成功：连败清零，但不会自动重新启用（恢复入口是人工开关）。
  await fs.writeFile(sourceFile, VALID('1.0.1'));
  const recoveredTest = await m.testSource(ID);
  assert.equal(recoveredTest.status, 'ok');
  assert.equal(recoveredTest.failCount, 0);
  assert.equal(recoveredTest.enabled, false, '测试通过不等于人工启用');
  assert.equal(recoveredTest.reason, 'patrol', '停用原因保留到人工恢复');

  // 人工启用：reason/by/at 被统一状态模型清空，恢复时间记录。
  const enabled = await m.setEnabled(ID, true, { by: 'admin' });
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.reason, '');
  assert.equal(enabled.by, 'admin');
  const after = (await m.list()).find((x) => x.id === ID);
  assert.equal(after.enabled, true);
  assert.equal(after.reason, '');
  assert.equal(after.failCount, 0, '人工恢复同时清零连败');
  assert.ok(after.recoveredAt);
  assert.equal(after.recoveredBy, 'admin');
});

test('已停用源继续失败时不覆盖首次 reason/by/at', async (t) => {
  const { m, metaFile, sourceFile } = await makeManager(t, { threshold: 1 });
  await fs.writeFile(sourceFile, INVALID);
  const first = await m.testSource(ID);
  assert.equal(first.autoDisabled, true);
  const firstAt = first.at;

  const again = await m.testSource(ID);
  assert.equal(again.enabled, false);
  assert.equal(again.reason, 'patrol');
  assert.equal(again.by, 'music-health');
  assert.equal(again.at, firstAt, '阈值已达到且源已停用，不应反复改写停用时间');

  const meta = JSON.parse(await fs.readFile(metaFile, 'utf8'));
  assert.equal(meta.find((x) => x.id === ID).at, firstAt);
});

test('HTTP 接口：GET 输出健康字段，POST /:id/test 返回测试结论；PATCH 恢复启用', async (t) => {
  const { m, sourceFile } = await makeManager(t, { threshold: 2 });

  const router = new Router();
  registerUpdateRoutes(router, { musicSources: m });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const hit = router.match(req.method, url.pathname);
    if (!hit) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    try {
      // 不要在这里消费请求流：路由的 readJsonBody 还要读 body。
      const data = await hit.route.handler(req, url, hit.params);
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(data));
    } catch (err) {
      res.statusCode = err.status || 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ code: err.code || 'ERROR', msg: err.message }));
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const port = server.address().port;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  const list = await call('GET', '/api/v1/music/sources');
  assert.equal(list.status, 200);
  assert.equal(list.json.failThreshold, 2);
  const row = list.json.sources.find((x) => x.id === ID);
  assert.ok(row);
  for (const key of ['status', 'failCount', 'lastTestAt', 'lastError', 'lastVerdict', 'enabledState']) {
    assert.ok(key in row, `GET 缺少健康字段 ${key}`);
  }

  await fs.writeFile(sourceFile, INVALID);
  const test1 = await call('POST', `/api/v1/music/sources/${encodeURIComponent(ID)}/test`, {});
  assert.equal(test1.status, 200);
  assert.equal(test1.json.status, 'failed');
  assert.equal(test1.json.failCount, 1);
  assert.equal(test1.json.enabled, true);

  const test2 = await call('POST', `/api/v1/music/sources/${encodeURIComponent(ID)}/test`, {});
  assert.equal(test2.status, 200);
  assert.equal(test2.json.autoDisabled, true);
  assert.equal(test2.json.reason, 'patrol');
  assert.equal(test2.json.by, 'music-health');

  const patched = await call('PATCH', `/api/v1/music/sources/${encodeURIComponent(ID)}`, { enabled: true });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.enabled, true);
  assert.equal(patched.json.reason, '');

  const list2 = await call('GET', '/api/v1/music/sources');
  const row2 = list2.json.sources.find((x) => x.id === ID);
  assert.equal(row2.enabled, true);
  assert.equal(row2.reason, '');
  assert.equal(row2.failCount, 0);
});
