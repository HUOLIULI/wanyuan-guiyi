/**
 * 门禁数字的唯一事实源：解析、渲染、替换。
 *
 * 规则：README / HANDOFF / 使用说明 里的门禁数字只能出现在
 * METRICS:BEGIN / METRICS:END 之间，由 `npm run metrics:refresh` 整段替换。
 * 任何手改都会让 `npm run ui` 的 check-docs-numbers 变红。
 */

export const METRICS_BEGIN = '<!-- METRICS:BEGIN 由 npm run metrics:refresh 生成，禁止手改 -->';
export const METRICS_END = '<!-- METRICS:END -->';

export const DOC_FILES = ['README.md', 'HANDOFF.md', '使用说明.md'];

function pick(text, regex, label) {
  const m = String(text).match(regex);
  if (!m) throw new Error(`无法解析 ${label} 输出：${String(text).slice(-400)}`);
  return m;
}

/** 把五个门禁命令的输出解析成稳定结构；解析失败直接抛，不用旧数字兜底。 */
export function parseMetrics({ arch, ui, features, lint, test }) {
  const a = pick(arch, /(\d+)\s*条跨层 import[，,]\s*(?:(\d+)\s*条本地引用全部存在[，,]\s*)?(\d+)\s*个模块/, 'arch');
  const u = pick(ui, /(\d+)\s*个 id\s*\/\s*(\d+)\s*处引用[，,]\s*(\d+)\s*条接口调用对得上\s*(\d+)\s*条路由/, 'ui');
  const f = pick(features, /(\d+)\s*个功能\s*\/\s*(\d+)\s*条入口（(\d+)\s*操作\s*\+\s*(\d+)\s*自动）/, 'features');
  const l = pick(lint, /(\d+)\s*个文件语法正常/, 'lint');
  const p = pick(test, /^# pass (\d+)$/m, 'test pass');
  const x = pick(test, /^# fail (\d+)$/m, 'test fail');
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    gitHead: '',
    arch: {
      edges: Number(a[1]),
      modules: Number(a[3]),
      violations: 0,
      localImports: a[2] === undefined ? 0 : Number(a[2]),
      missingImports: 0
    },
    ui: { ids: Number(u[1]), refs: Number(u[2]), calls: Number(u[3]), routes: Number(u[4]) },
    features: { features: Number(f[1]), entries: Number(f[2]), actions: Number(f[3]), auto: Number(f[4]) },
    visibility: { defaultVisible: 0, needsExpand: 0, deepLinkOnly: 0, unreachable: 0 },
    lint: { files: Number(l[1]) },
    test: { pass: Number(p[1]), fail: Number(x[1]), total: Number(p[1]) + Number(x[1]) }
  };
}

/** 从 features.json 的 counts.visibility 取四态，避免和入口表各写一份。 */
export function attachVisibility(metrics, featuresJson) {
  const v = featuresJson?.counts?.visibility || {};
  return {
    ...metrics,
    visibility: {
      defaultVisible: Number(v['默认可见'] || 0),
      needsExpand: Number(v['需展开或切换'] || 0),
      deepLinkOnly: Number(v['仅深链可达'] || 0),
      unreachable: Number(v['默认隐藏实际不可达'] || 0)
    }
  };
}

/** 文档里渲染的整段；只放数字，不放生成时间，避免每次刷新制造无意义 diff。 */
export function renderMetricsBlock(metrics) {
  const a = metrics.arch || {};
  const u = metrics.ui || {};
  const f = metrics.features || {};
  const v = metrics.visibility || {};
  const l = metrics.lint || {};
  const t = metrics.test || {};
  return [
    METRICS_BEGIN,
    '| 门禁 | 当前数字 |',
    '|---|---|',
    `| 架构 | ${a.edges} 条跨层 import / ${a.modules} 个模块 / ${a.violations} 违规 |`,
    `| 引用 | ${a.localImports || 0} 条本地引用 / ${a.missingImports || 0} 缺失 |`,
    `| 界面 | ${u.ids} 个 id / ${u.refs} 处引用 / ${u.calls} 条接口调用 / ${u.routes} 条路由 |`,
    `| 功能主表 | ${f.features} 个功能 / ${f.entries} 条入口（${f.actions} 操作 + ${f.auto} 自动） |`,
    `| 可见性 | ${v.defaultVisible} 默认 / ${v.needsExpand} 需展开 / ${v.deepLinkOnly} 深链 / ${v.unreachable} 不可达 |`,
    `| 语法 | ${l.files} 个文件 / 2 组分片 |`,
    `| 测试 | ${t.pass} 通过 / ${t.fail} 失败 |`,
    METRICS_END
  ].join('\n');
}

/** 替换成对标记之间的整段；标记缺失或重复就报错，防止文档悄悄失去同步。 */
export function replaceMetricsBlock(text, block) {
  const src = String(text);
  const begin = src.indexOf(METRICS_BEGIN);
  const end = src.indexOf(METRICS_END);
  if (begin < 0 || end < 0) throw new Error('缺少 METRICS:BEGIN / METRICS:END 标记');
  if (src.indexOf(METRICS_BEGIN, begin + 1) >= 0) throw new Error('METRICS:BEGIN 重复');
  if (src.indexOf(METRICS_END, end + 1) >= 0) throw new Error('METRICS:END 重复');
  return src.slice(0, begin) + block + src.slice(end + METRICS_END.length);
}

/** 文档当前标记段是否与 metrics 完全一致。 */
export function docsBlockMatches(text, metrics) {
  const begin = String(text).indexOf(METRICS_BEGIN);
  const end = String(text).indexOf(METRICS_END);
  if (begin < 0 || end < 0 || end < begin) return false;
  return String(text).slice(begin, end + METRICS_END.length) === renderMetricsBlock(metrics);
}
