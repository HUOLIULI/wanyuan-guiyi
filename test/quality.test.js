/**
 * 质量闸门测试：区分「出源」和「好用」。
 *
 * 这些用例故意用最小的 health 行，锁定三个容易退化的判断：
 *   1. 没有体检记录 ≠ 可用；
 *   2. 明确失败的源默认不进 T4/DS 聚合配置；
 *   3. 圣人只是频道，不抢内容类型。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authRemedy,
  classifyFailure,
  dispositionLabel,
  dispositionOf,
  failureLabel,
  remedyLabel,
  summarizeDispositions,
  summarizeFailures,
  summarizeRepairGroups,
  summarizeRepairPlan,
  healthScore,
  qualityOf,
  probeNeedsRepair,
  qualityOfStatus,
  qualityLabel,
  qualityRank,
  isTrustedQuality,
  playbackTrusted
} from '../src/core/quality.js';
import { buildT4Config, findEntryByKey, t4KeyOf } from '../src/server/t4.js';
import { buildDsConfig } from '../src/server/site-api.js';
import { probeVerdict, settleRow } from '../src/server/health.js';
import { kindOf, channelOf } from '../src/server/pool.js';

test('质量：没有体检记录就是未测，启用也不代表可用', () => {
  assert.equal(qualityOf({ enabled: true }, null), 'untested');
  assert.equal(qualityOf({ enabled: false }, { ok: true, body: 1 }), 'disabled');
  assert.equal(qualityLabel('untested'), '未测');
  assert.ok(qualityRank('playable') > qualityRank('untested'));
  // 默认出口只认有正向证据的源；untested 不能冒充可信。
  assert.equal(isTrustedQuality('untested'), false);
  assert.equal(isTrustedQuality('failed'), false);
  assert.equal(isTrustedQuality('disabled'), false);
  assert.equal(isTrustedQuality('degraded'), true);
  assert.equal(isTrustedQuality('playable'), true);
});

test('质量：失败、降级、可读、可用分层明确', () => {
  assert.equal(qualityOf({}, { ok: false, items: 10 }), 'failed');
  assert.equal(qualityOf({}, { ok: true, fail: ['paging'], items: 10 }), 'degraded');
  assert.equal(qualityOf({}, { ok: true, fail: [], chapters: 12, items: 10 }), 'readable');
  assert.equal(qualityOf({}, { ok: true, fail: [], body: 3000, chapters: 12 }), 'playable');
  assert.equal(qualityOf({}, { ok: true, fail: [], items: 10 }), 'searchable');
  assert.equal(qualityOfStatus('warn'), 'degraded');
});

test('频道：圣人源仍按真实内容类型归类', () => {
  assert.equal(kindOf({ channel: 'adult', group: 'adult', mediaType: 'comic' }), 'comic');
  assert.equal(kindOf({ channel: 'adult', group: 'adult', mediaType: 'video' }), 'film');
  assert.equal(kindOf({ channel: 'pure', group: 'book', mediaType: 'novel' }), 'book');
  assert.equal(channelOf({ channel: 'adult' }), 'adult');
  assert.equal(channelOf({}), 'pure');
});

test('T4 默认闸门：调用方传 exclude 时失败源一条都不出', () => {
  const entries = [
    { id: 'ok', name: '可用源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} },
    { id: 'bad', name: '失败源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} }
  ];
  const registry = {
    list: () => entries
  };
  const all = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788' });
  assert.equal(all.sites.length, 2);
  const trusted = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788', exclude: new Set(['bad']) });
  assert.deepEqual(trusted.sites.map((x) => x.wanyuanId), ['ok']);
});

test('DS 聚合闸门：exclude 生效，但单源配置不受影响', () => {
  const entries = [
    { id: 'ok', name: '可用源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} },
    { id: 'bad', name: '失败源', engine: 'legado', mediaType: 'novel', enabled: true, raw: {} }
  ];
  const registry = { list: () => entries };
  const ds = buildDsConfig({ registry, baseUrl: 'http://127.0.0.1:7788', exclude: new Set(['bad']) });
  assert.equal(ds.sites.length, 1);
  assert.equal(ds.sites[0].name.includes('可用源'), true);
});


test('播放证据：磁力/ed2k 是需客户端，不是 HTTP 坏源', () => {
  const entry = { mediaType: 'video' };
  assert.equal(playbackTrusted(entry, { playStatus: 'needs-client' }), true);
  assert.equal(playbackTrusted(entry, { playStatus: 'needs-parse' }), true);
  assert.equal(playbackTrusted(entry, { playStatus: 'needs-parse' }, { allowParse: false }), false);
  assert.equal(playbackTrusted(entry, { playStatus: 'fail' }), false);
  assert.equal(playbackTrusted({ mediaType: 'novel' }, null), true);
});

test('失败归因：凭证、网络、脚本、翻页和首屏空不能混成一个「异常」', () => {
  assert.equal(classifyFailure({ ok: false, error: '上游提示：缺少或错误的访问令牌' }), 'auth');
  assert.equal(classifyFailure({ ok: false, error: '超时 15000ms' }), 'network');
  assert.equal(classifyFailure({ ok: false, error: 'ValueError: 上游返回非 JSON（HTTP 503，https://x/api）：JSONDecodeError' }), 'network');
  assert.equal(classifyFailure({ ok: false, error: 'ValueError: 上游请求失败（MissingSchema）：' }), 'network');
  assert.equal(classifyFailure({ ok: false, fail: ['init'], error: 'setResult is not defined' }), 'script');
  assert.equal(classifyFailure({ ok: false, fail: ['paging'], paging: 'param' }), 'paging_param');
  assert.equal(classifyFailure({ ok: false, fail: ['paging'], paging: 'dup' }), 'paging_site');
  assert.equal(classifyFailure({ ok: false, fail: ['toc'], tocWhy: 'rule' }), 'toc');
  assert.equal(classifyFailure({ ok: false, items: 0, classes: 0 }), 'empty');
  assert.equal(classifyFailure({ ok: true, searchError: '搜索页结构 0' }), 'search');
  assert.equal(classifyFailure({ ok: true, searchError: '搜索规则解析失败' }), 'search');
  // 搜索 0 条即使没有抛错，也要算搜索能力失败，不能静默通过
  assert.equal(classifyFailure({ ok: true, items: 3, search: 0 }), 'search');
  // 验证码/人机验证是站点限制，不能混进「修搜索规则」队列
  assert.equal(classifyFailure({ ok: true, items: 3, search: 0, searchNote: '站内搜索需要验证码' }), 'site');
  assert.equal(classifyFailure({ ok: true, items: 3, search: 0, siteNote: '源注释：站内搜索有 4 位图片验证码' }), 'site');
  assert.equal(classifyFailure({ ok: true, error: '忽略我' }), '');
  assert.equal(failureLabel('auth'), '需令牌/登录');
  assert.equal(failureLabel('search'), '站内搜索失效');
  assert.equal(failureLabel('site'), '站点限制');
});

test('体检：搜索 0 条是软失败，报告能看到但不会把源判死', () => {
  const row = settleRow({ items: 5, classes: 1, search: 0, paging: 'ok', chapters: 2, body: 100 });
  assert.equal(row.ok, true);
  assert.equal(row.deepOk, false);
  assert.ok(row.fail.includes('search'));
  assert.ok(row.hardFail.includes('search') === false);
});

test('失败归因：汇总按数量倒序，且只算明确失败的行', () => {
  const rows = {
    a: { ok: false, error: '缺少访问令牌' },
    b: { ok: false, fail: ['home'], items: 0, classes: 0 },
    c: { ok: false, fail: ['paging'], paging: 'param' },
    d: { ok: true, fail: [], items: 1 },
    e: { ok: false, error: '超时 15000ms' }
  };
  const out = summarizeFailures(rows);
  assert.equal(out.reduce((n, x) => n + x.count, 0), 4);
  assert.equal(out[0].id, 'auth');
  assert.equal(out.find((x) => x.id === 'paging_param').count, 1);
});

test('处置分流：同样异常要落到不同工作队列', () => {
  assert.equal(dispositionOf('auth'), 'credential');
  assert.equal(dispositionOf('script'), 'fix_rule');
  assert.equal(dispositionOf('toc'), 'fix_rule');
  assert.equal(dispositionOf('content'), 'fix_rule');
  assert.equal(dispositionOf('detail'), 'fix_rule');
  assert.equal(dispositionOf('search'), 'fix_rule');
  assert.equal(dispositionOf('network'), 'retry');
  assert.equal(dispositionOf('paging_site'), 'site');
  assert.equal(dispositionOf('empty'), 'review');
  assert.equal(dispositionOf('other'), 'review');
  assert.equal(dispositionLabel('fix_rule'), '可修规则');
  // 未知归因不能丢进“可修”，否则 4 条未归类会污染 32 条规则队列。
  assert.equal(dispositionOf('unknown'), 'review');
});

test('处置汇总：只算失败行，按工作优先级排序且数量守恒', () => {
  const rows = {
    a: { ok: false, error: '缺少访问令牌' },
    b: { ok: false, error: '超时 15000ms' },
    c: { ok: false, error: 'is not defined' },
    d: { ok: false, fail: ['home'], items: 0, classes: 0 },
    e: { ok: true, fail: [], items: 1 }
  };
  const out = summarizeDispositions(rows);
  assert.equal(out.reduce((n, x) => n + x.count, 0), 4);
  assert.equal(out[0].id, 'fix_rule');
  assert.equal(out.find((x) => x.id === 'credential').count, 1);
  assert.equal(out.find((x) => x.id === 'retry').count, 1);
  assert.equal(out.find((x) => x.id === 'review').count, 1);
});

test('搜索失效：首页可用也要单独进修复组', () => {
  const rows = {
    a: { ok: true, items: 12, searchError: '搜索接口 500' },
    b: { ok: true, items: 8, searchError: '' }
  };
  const groups = summarizeRepairGroups(rows);
  assert.equal(groups.counts.search, 1);
  assert.deepEqual(groups.groups.search, ['a']);
  assert.equal(summarizeFailures(rows)[0].id, 'search');
});

test('凭证子类：已登录但失败、可登录、只能手填要分开', () => {
  assert.equal(authRemedy({ loginReady: true, hasCredential: false }), 'login');
  assert.equal(authRemedy({ loginReady: false, hasCredential: true }), 'expired');
  assert.equal(authRemedy({ loginReady: true, hasCredential: true }), 'expired');
  assert.equal(authRemedy({ loginReady: false, hasCredential: false }), 'token');
  assert.equal(remedyLabel('expired'), '凭证失效');
});


test('体检：首屏空即便旧报告没有 fail，也要补上 home 归因', () => {
  const row = { ok: false, items: 0, classes: 0 };
  settleRow(row);
  assert.deepEqual(row.fail, ['home']);
  assert.equal(row.ok, false);
});

test('体检口径：slow 可用但降级，empty 不算活，dead 才允许删', () => {
  assert.deepEqual(probeVerdict('alive'), { ok: true, degraded: false, dead: false });
  assert.deepEqual(probeVerdict('slow'), { ok: true, degraded: true, dead: false });
  assert.deepEqual(probeVerdict('empty'), { ok: false, degraded: false, dead: false });
  assert.deepEqual(probeVerdict('timeout'), { ok: false, degraded: false, dead: false });
  assert.deepEqual(probeVerdict('dead'), { ok: false, degraded: false, dead: true });
});

test('T4 key 碰撞时 api 必须使用加长后的 key，不能用固定 8 位', () => {
  // 找一对 sha1 前 8 位相同的 id；4 字节空间里约几万次就能撞上。
  const seen = new Map();
  let pair = null;
  for (let i = 0; i < 300000 && !pair; i++) {
    const id = `collision-${i}`;
    const key = t4KeyOf(id);
    if (seen.has(key)) pair = [seen.get(key), id];
    else seen.set(key, id);
  }
  assert.ok(pair, '测试样本没撞出 8 位 key，扩大样本');

  const entries = pair.map((id, i) => ({
    id,
    name: `碰撞源${i}`,
    engine: 'legado',
    mediaType: 'novel',
    enabled: true,
    raw: {}
  }));
  const registry = { list: () => entries };
  const config = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788' });
  const first = config.sites.find((x) => x.wanyuanId === pair[0]);
  const second = config.sites.find((x) => x.wanyuanId === pair[1]);

  assert.equal(first.key.length, 8);
  assert.equal(second.key.length > 8, true);
  assert.equal(first.api.endsWith(`/${first.key}`), true);
  assert.equal(second.api.endsWith(`/${second.key}`), true, '第二个源的 api 必须指向它自己的长 key');
  assert.notEqual(first.api, second.api);

  // 按 API 里的 key 反查，也要回到同一个源，不能串源。
  assert.equal(findEntryByKey(registry, second.key)?.id, pair[1]);
  assert.equal(findEntryByKey(registry, first.key)?.id, pair[0]);
});


test('修复队列按下一步动作分组', () => {
  const rows = {
    a: { ok: false, fail: ['toc'], chapters: 0, tocWhy: 'rule' },
    b: { ok: false, fail: ['content'], body: 0 },
    c: { ok: false, fail: ['detail'], detailFail: 1 },
    d: { ok: true, fail: ['paging'], deepFail: ['paging'], paging: 'single' },
    e: { ok: true, fail: [], deepFail: [] }
  };
  const q = summarizeRepairGroups(rows, { limit: 2 });
  assert.equal(q.counts.toc, 1);
  assert.equal(q.counts.content, 1);
  assert.equal(q.counts.detail, 1);
  assert.equal(q.counts.paging, 1);
  assert.deepEqual(q.groups.toc, ['a']);
  assert.deepEqual(q.groups.paging, ['d']);
  assert.equal(q.total, 4);
});

test('体检健康分：完整链路 100，正文缺失明显扣分', () => {
  const good = healthScore({ items: 12, classes: 1, search: 10, paging: 'ok', chapters: 100, body: 2000, playStatus: 'playable', playOk: 1 });
  const bad = healthScore({ items: 12, classes: 1, search: 10, paging: 'ok', chapters: 100, body: 0 });
  assert.equal(good, 100);
  assert.ok(bad < 85 && bad > 0);
});

test('修复计划区分可 AI 修与只能人工处理', () => {
  const rows = {
    a: { ok: false, fail: ['toc'], chapters: 0, tocWhy: 'rule' },
    b: { ok: false, fail: ['content'], body: 0 },
    c: { ok: false, fail: ['auth'], error: '401 token' },
    d: { ok: false, fail: ['paging'], paging: 'single' }
  };
  const plan = summarizeRepairPlan(rows);
  assert.equal(plan.autoFixableCount, 2);
  assert.deepEqual(plan.autoFixableIds.sort(), ['a', 'b']);
  assert.equal(plan.plan.find((x) => x.group === 'auth').autoFixable, false);
});

test('影视源没有正文不算扣分：只按集数与已测项评分', () => {
  const video = healthScore({ mediaType: 'video', items: 20, classes: 1, search: 8, paging: 'ok', chapters: 24 });
  assert.equal(video, 100);
});


test('修源队列：搜索能力存在但回搜仍 0 条也要进队列', () => {
  assert.equal(probeNeedsRepair({ status: 'alive', count: 12, searchCount: 0, caps: { search: true } }), true);
  assert.equal(probeNeedsRepair({ status: 'alive', count: 12, searchCount: 3, caps: { search: true } }), false);
  assert.equal(probeNeedsRepair({ status: 'alive', count: 12, searchCount: 0, caps: { search: false } }), false);
  assert.equal(probeNeedsRepair({ status: 'dead', count: 0 }), true);
});
