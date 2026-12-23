import test from 'node:test';
import assert from 'node:assert/strict';
import { METRICS_BEGIN, METRICS_END, parseMetrics, renderMetricsBlock, replaceMetricsBlock, docsBlockMatches } from '../scripts/metrics.mjs';

const sample = {
  arch: { edges: 1, modules: 2, violations: 0, localImports: 12, missingImports: 0 },
  ui: { ids: 3, refs: 4, calls: 5, routes: 6 },
  features: { features: 7, entries: 8, actions: 9, auto: 1 },
  visibility: { defaultVisible: 2, needsExpand: 3, deepLinkOnly: 4, unreachable: 0 },
  lint: { files: 10 },
  test: { pass: 11, fail: 0, total: 11 }
};

test('metrics 解析：五个门禁输出都能落成稳定数字', () => {
  const m = parseMetrics({
    arch: '✓ 架构检查通过：459 条跨层 import，627 条本地引用全部存在，11 个模块清单正常',
    ui: '✓ 界面接线正常：336 个 id / 297 处引用，111 条接口调用对得上 183 条路由',
    features: '✓ 功能主表正常：190 个功能 / 383 条入口（377 操作 + 6 自动）',
    lint: '✓ 284 个文件语法正常，2 组分片拼接正常',
    test: '# tests 367\n# pass 367\n# fail 0'
  });
  assert.equal(m.arch.edges, 459);
  assert.equal(m.arch.localImports, 627);
  assert.equal(m.ui.routes, 183);
  assert.equal(m.features.entries, 383);
  assert.equal(m.lint.files, 284);
  assert.equal(m.test.pass, 367);
});

test('metrics 渲染：数字段包含全部门禁且可整段替换', () => {
  const block = renderMetricsBlock(sample);
  assert.match(block, /1 条跨层 import/);
  assert.match(block, /12 条本地引用 \/ 0 缺失/);
  assert.match(block, /8 条入口/);
  assert.match(block, /11 通过 \/ 0 失败/);
  const text = `前言\n${METRICS_BEGIN}\n旧数字\n${METRICS_END}\n后记`;
  const next = replaceMetricsBlock(text, block);
  assert.equal(next, `前言\n${block}\n后记`);
  assert.equal(docsBlockMatches(next, sample), true);
});

test('metrics 标记缺失或重复必须报错，不能静默通过', () => {
  assert.throws(() => replaceMetricsBlock('没有标记', 'x'), /缺少/);
  assert.throws(() => replaceMetricsBlock(`${METRICS_BEGIN}\n${METRICS_BEGIN}\n${METRICS_END}`, 'x'), /重复/);
  assert.equal(docsBlockMatches('没有标记', sample), false);
});
