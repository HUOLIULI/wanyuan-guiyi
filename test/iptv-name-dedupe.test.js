import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeChannelName,
  categoryOf,
  nameSimilarity,
  findDuplicatePairs,
  pairKey
} from '../src/iptv/name-sim.js';
import { IptvManager } from '../src/iptv/store.js';

function line(name, url, group = '央视频道') {
  return { group, name, url };
}

async function makeManager(sources) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-dedupe-'));
  const m = new IptvManager({ configDir: dir });
  m.state = {
    version: 2,
    sources: [{ id: 'a', name: 'a', url: 'https://example.com/a.m3u', enabled: true, items: sources }],
    probes: {},
    overrides: {}
  };
  return { m, dir };
}

function keyOf(m, name) {
  const c = m.channels({ includeHidden: true, includeMerged: true }).find((x) => x.name === name);
  if (!c) throw new Error(`测试频道不存在：${name}`);
  return c.key;
}

test('归一化：全半角/空格/分隔符/清晰度/通用后缀全部去掉，括号内地区词保留', () => {
  assert.equal(normalizeChannelName('CCTV－1 高清'), 'cctv1');
  assert.equal(normalizeChannelName('ｃｃｔｖ４ｋ'), 'cctv4k');
  assert.equal(normalizeChannelName('浙江 卫视'), '浙江');
  assert.equal(normalizeChannelName('广东电视台 超清'), '广东');
  // 括号里的「港澳」不能被当噪声删掉，它是版本区分信息
  assert.equal(normalizeChannelName('CCTV1（港澳）'), 'cctv1港澳');
  assert.equal(normalizeChannelName('CCTV1 [HD]'), 'cctv1');
});

test('分类口径：央视/卫视/港澳台/地方/其他', () => {
  assert.equal(categoryOf('央视频道'), 'central');
  assert.equal(categoryOf('卫视频道'), 'satellite');
  assert.equal(categoryOf('港澳台'), 'hkmo');
  assert.equal(categoryOf('广东地方台'), 'local');
  assert.equal(categoryOf('随便一个分组'), 'other');
});

test('相似度：完全一致（含噪声差异）自动合并', () => {
  const r = nameSimilarity('CCTV-1 高清', 'CCTV1');
  assert.equal(r.exact, true);
  assert.equal(r.decision, 'merge');
  assert.equal(r.autoMerge, true);
  assert.ok(r.reasons.includes('normalized_exact'));
});

test('相似度：短名是长名的强包含且增量很短时自动合并', () => {
  // CCTV1 与 CCTV1综合：覆盖率 5/6，增量 2 字
  const r = nameSimilarity('CCTV1', 'CCTV1综合');
  assert.equal(r.contained, true);
  assert.equal(r.decision, 'merge');
  assert.ok(r.coverage >= 0.6);
  assert.ok(r.extra.length <= 4);
  assert.ok(r.reasons.includes('high_confidence_containment'));
});

test('相似度：港澳/海外等版本限定词挡住自动合并，只进待确认', () => {
  const r = nameSimilarity('CCTV1', 'CCTV1港澳');
  assert.equal(r.contained, true);
  assert.equal(r.editionBlocked, true);
  assert.equal(r.decision, 'confirm');
  assert.equal(r.autoMerge, false);
  assert.equal(r.needsConfirm, true);
  assert.ok(r.reasons.includes('edition_suffix'));
  assert.ok(r.reasons.includes('manual_confirmation_required'));
});

test('相似度：纯编辑距离模糊命中（0.7~0.9）只进待确认，不自动合并', () => {
  // 中央一台 vs 中央二台：仅末字不同，4 字中 1 个差异，score=0.75
  const r = nameSimilarity('中央一台', '中央二台');
  assert.equal(r.contained, false);
  assert.equal(r.score, 0.75);
  assert.equal(r.decision, 'confirm');
  assert.equal(r.autoMerge, false);
});

test('相似度阈值：调严 auto 阈值后，覆盖率边缘的包含对降级为待确认', () => {
  // 5 字短名包含于 7 字长名，coverage≈0.714，加权分≈0.957
  const loose = nameSimilarity('abcde', 'abcdeXY', { autoThreshold: 0.9 });
  assert.equal(loose.decision, 'merge');
  const strict = nameSimilarity('abcde', 'abcdeXY', { autoThreshold: 0.99 });
  assert.equal(strict.decision, 'confirm');
});

test('拼音首字母仅作可选维度，且碰撞时永不自动合并', () => {
  const pinyin = (name) => (name.includes('湖南') || name.includes('河南') ? 'hn' : '');
  const r = nameSimilarity('湖南卫视', '河南卫视', { pinyin });
  assert.equal(r.pinyinMatched, true);
  assert.equal(r.decision, 'confirm');
  assert.equal(r.autoMerge, false);
  assert.ok(r.reasons.includes('pinyin_initial_match'));
});

test('判重扫描：不同分类之间不产生任何配对', () => {
  const channels = [
    { key: 'c1', name: 'CCTV1', group: '央视频道', lines: 1 },
    { key: 's1', name: 'CCTV2', group: '卫视频道', lines: 1 }
  ];
  const r = findDuplicatePairs(channels);
  assert.equal(r.scanned, 2);
  assert.equal(r.categoryCounts.central, 1);
  assert.equal(r.categoryCounts.satellite, 1);
  assert.equal(r.auto.length, 0);
  assert.equal(r.pending.length, 0);
});

test('判重扫描：同分类的高置信对进 auto，版本词/模糊对进 pending', () => {
  const channels = [
    { key: 'a', name: 'CCTV-1 高清', group: '央视频道', lines: 1 },
    { key: 'b', name: 'CCTV1', group: '央视频道', lines: 2 },
    { key: 'c', name: 'CCTV1港澳', group: '央视频道', lines: 1 },
    { key: 'd', name: '中央一台', group: '央视频道', lines: 1 },
    { key: 'e', name: '中央二台', group: '央视频道', lines: 1 }
  ];
  const r = findDuplicatePairs(channels);
  const autoKeys = r.auto.map((p) => `${p.a.key}-${p.b.key}`).sort();
  assert.ok(autoKeys.some((k) => k === 'a-b' || k === 'b-a'));
  assert.equal(r.auto.some((p) => p.a.key === 'c' || p.b.key === 'c'), false);
  assert.ok(r.pending.some((p) =>
    (p.a.key === 'c' && p.b.key === 'b') || (p.a.key === 'b' && p.b.key === 'c')));
  assert.ok(r.pending.some((p) =>
    (p.a.key === 'd' && p.b.key === 'e') || (p.a.key === 'e' && p.b.key === 'd')));
});

test('存储层：高置信对可一键合并，线路归并、保留别名、不删原始频道', async () => {
  const { m, dir } = await makeManager([
    line('CCTV-1 高清', 'http://a/1.m3u8'),
    line('CCTV1', 'http://a/2.m3u8')
  ]);
  try {
    const k1 = keyOf(m, 'CCTV-1 高清');
    const k2 = keyOf(m, 'CCTV1');

    const scan = m.analyzeDedupe();
    assert.equal(scan.auto.length, 1);

    const result = await m.applyAutoDedupe();
    assert.equal(result.merged.length, 1);
    // 线路数相同时保留先扫描到的一方；方向以返回的 source/target 为准。
    const { source: mergedKey, target: rootKey } = result.merged[0];

    const root = m.channels({ includeHidden: true }).find((c) => c.key === rootKey);
    assert.equal(root.lines.length, 2);
    assert.equal(root.aliases.length, 1);
    assert.equal(root.aliases[0].key, mergedKey);
    // 默认频道出口不再重复展示被合并方
    assert.equal(m.channels().some((c) => c.key === mergedKey), false);

    // 显式 includeMerged 可看到可拆分的合并行
    const mergedRow = m.channels({ includeHidden: true, includeMerged: true })
      .find((c) => c.key === mergedKey);
    assert.ok(mergedRow);
    assert.equal(mergedRow.mergedInto, rootKey);
    assert.equal(mergedRow.mergedName, root.name);

    assert.equal(m.mergedList().length, 1);
    assert.equal(m.stats().mergedChannels, 1);

    // 拆分还原：线路回到各自的原始池，别名清空
    await m.unmerge(mergedKey);
    const restored = m.channels({ includeHidden: true });
    const a = restored.find((c) => c.key === mergedKey);
    const b = restored.find((c) => c.key === rootKey);
    assert.equal(a.lines.length, 1);
    assert.equal(b.lines.length, 1);
    assert.equal(b.aliases.length, 0);
    assert.equal(m.mergedList().length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('存储层：批量合并默认保留线路更多的一方；批量忽略写入忽略表', async () => {
  const { m, dir } = await makeManager([
    line('央视一套', 'http://a/1.m3u8'),
    line('央视一套', 'http://a/1b.m3u8'),
    line('央视一套', 'http://a/1c.m3u8'),
    line('央视一套高清', 'http://a/2.m3u8')
  ]);
  try {
    const a = keyOf(m, '央视一套');
    const b = keyOf(m, '央视一套高清');
    // 注意：同名线路在同一池，取到的 a 是聚合 key；这里 a 有 3 条、b 有 1 条。
    const r = await m.applyDedupePairs([{ a: b, b: a, score: 0.98 }], 'merge');
    assert.equal(r.merged.length, 1);
    assert.equal(r.merged[0].source, b);
    assert.equal(r.merged[0].target, a);
    const root = m.channels({ includeHidden: true }).find((c) => c.key === a);
    assert.equal(root.lines.length, 4);

    // 忽略后再次扫描，该对不再出现（忽略计数 +1）
    const ignoredPair = pairKey(a, b);
    // b 已合并，先拆再测忽略，避免「已合并 key 被跳过」干扰
    await m.unmerge(b);
    await m.applyDedupePairs([{ a, b }], 'ignore');
    const scan = m.analyzeDedupe();
    assert.equal(scan.ignoredCount, 1);
    assert.equal(scan.auto.length + scan.pending.length, 0);
    assert.ok(m.state.dedupe.ignored[ignoredPair]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('存储层：按保留方一键拆分全部别名', async () => {
  const { m, dir } = await makeManager([
    line('CCTV1', 'http://a/1.m3u8'),
    line('CCTV1高清', 'http://a/2.m3u8'),
    line('CCTV1超清', 'http://a/3.m3u8')
  ]);
  try {
    const root = keyOf(m, 'CCTV1');
    const k2 = keyOf(m, 'CCTV1高清');
    const k3 = keyOf(m, 'CCTV1超清');
    await m.mergeChannels(k2, root);
    await m.mergeChannels(k3, root);
    assert.equal(m.mergedList().length, 2);

    const split = await m.unmergeTarget(root);
    assert.equal(split.split, 2);
    assert.equal(m.mergedList().length, 0);
    const channels = m.channels({ includeHidden: true });
    assert.equal(channels.length, 3);
    assert.ok(channels.every((c) => c.aliases.length === 0));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('存储层：阈值与自动合并开关可配置并持久化校验', async () => {
  const { m, dir } = await makeManager([line('CCTV1', 'http://a/1.m3u8')]);
  try {
    const cfg = await m.setDedupeConfig({
      autoApply: false,
      thresholds: { auto: 0.95, confirmMin: 0.8 }
    });
    assert.equal(cfg.autoApply, false);
    assert.equal(cfg.thresholds.auto, 0.95);
    assert.equal(cfg.thresholds.confirmMin, 0.8);
    await assert.rejects(
      m.setDedupeConfig({ thresholds: { auto: '不是数字' } }),
      /必须是数字/
    );
    // 越界数值被夹回合法区间，而不是把阈值弄到无意义范围
    const clamped = await m.setDedupeConfig({ thresholds: { auto: 2, confirmMin: 9 } });
    assert.equal(clamped.thresholds.auto, 0.99);
    assert.equal(clamped.thresholds.confirmMin, 0.95);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
