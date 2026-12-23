# KNOWN-GAPS：已知架构债与暂不修项

> 口径：只登记“确认存在、当前不修”的问题。每条固定五段：**现状（文件:行）→ 证据 → 风险 → 裁决 / 建议处理时机**。
> 最后更新：阶段 5（收尾与交接）。已修项直接删除，不留在本文件里当成绩单。

## 1. 架构债

### 1.1 `ai` ↔ `repo` 双向依赖（已裁决：不重构，门禁钉死）

**现状（文件:行）**

- `ai → repo` 共 5 条：`src/ai/drpy-maker.js:11`、`src/ai/fixer.js:11`、`src/ai/json-maker.js:12`、`src/ai/py-maker.js:11`、`src/ai/service.js:17`，都从 `../repo/probe.js` 取 `probeEntry` / `pMap`。
- `repo → ai` 共 2 条：`src/repo/manager.js:14`（`diagnoseSource` / `fixSource`）、`:15`（`triageFailure` / `Cause`）。
- 这是能力包之间的历史环，不是某次改动引入的；两边都在正常使用对方。

**证据**

```bash
grep -rn "repo/probe" src/ai          # 5 条
grep -rn "from '../ai/" src/repo      # 2 条
node -e "import('./scripts/check-arch.mjs').then(m=>console.log(m.checkArchitecture().reverseEdges))"
# { 'repo -> ai': 2 }
```

`scripts/check-arch.mjs:47` 新增 `REVERSE_EDGE_LIMITS = { 'repo -> ai': 2 }`；超过 2 条直接判违规。已用临时文件 `src/repo/__arch_probe.js` 制造第 3 条边，`node scripts/check-arch.mjs` 退出码 1，删除后恢复绿。

**风险**

- AI 造源 / 修源与源仓库探针无法独立拆包；单测加载任一侧都会拖入另一侧。
- 真正的风险是“边数悄悄增长”：新代码顺手 import 一下，环会越来越难拆。现在由门禁兜住增量。

**裁决 / 建议处理时机**

- **不重构**。拆 `probe` 到 `core` 或改成注入的收益，低于触碰 AI 修源主链路的回归风险。
- 反向边只许减不许增；`ai → repo` 侧同样不鼓励新增。
- 下次真要独立拆包（例如 AI 单独发版）时，再把 `probeEntry` / `pMap` 下沉，并同步删掉这条上限。

### 1.2 `adapters → catvod` 显式例外（保留）

**现状（文件:行）**

- `src/adapters/catvod/index.js:17` 静态 import `../../catvod/host.js` 的 `getCatHosts`。
- `scripts/check-arch.mjs:22` 的 `RULES.adapters.allow` 为它开了一条具名例外：`'adapters/catvod/index.js -> catvod'`。
- 反方向已被禁止：`RULES.catvod.forbid` 含 `adapters`。

**证据**

```bash
grep -rn "catvod/host" src/adapters/catvod/index.js
grep -n "adapters/catvod/index.js -> catvod" scripts/check-arch.mjs
```

**风险**

- 其他适配器若照抄这条路径，会绕过“适配器只被 core 网关驱动”的约束。例外是具名的、单文件的，不会自动扩散。

**裁决 / 建议处理时机**

- 保留。猫源适配器本质是 catvod host 的薄包装，强行注入只会多一层无意义间接。
- 新增任何 `adapters → 能力包` 例外，必须在 `check-arch.mjs` 写具名边并在本文件登记理由；不接受通配。

## 2. 功能与文档层暂不修

### 2.1 隐藏的 `#paneList` DOM 仍在

**现状（文件:行）**

- 容器：`src/server/admin/page.html:366`（`<div id="paneList" ... hidden>`）到 `:414`。
- 渲染入口：`src/server/admin/app/00-core.js:27` 仍取 `#paneList`。
- C5 已把「直接启用 / 保护」搬到可见源池行；隐藏表不再承载这两个动作。
- `features.json` 的 383 条入口口径仍包含该容器内控件。

**证据**

```bash
grep -rn "paneList" src/server/admin
grep -n "直接启用\|保护" src/server/admin/app/25-pool-10-kpis.js
```

**风险**

- 后续若有人往隐藏表重新加动作，可能再造“隐藏表里的假入口”。当前由 `check-ui` / `features.json` 兜底，但静态口径识别不了运行态隐藏。

**裁决 / 建议处理时机**

- 暂不物理删除。删除会改动入口口径与主表，收益只是少一段 DOM。
- 与下一次 `features.json` 全量口径刷新一起做；做之前任何新动作只许加在可见源池行。

### 2.2 体检管线只统一到顶层结论

**现状（文件:行）**

- 顶层已统一：`src/server/routes/sources.js:654`、`:667` 用 `probeVerdict(report.status).ok` 产出 `ok`，与前端 `testVerdict` 同口径。
- 更深的分项（搜索 / 详情 / 播放）仍由 `src/server/health.js:22` 与 `src/patrol/index.js` 的 recheck 各自组织，字段不完全一致。

**证据**

```bash
grep -n "probeVerdict" src/server/routes/sources.js src/server/health.js
grep -n "recheck\|playEvidence\|searchEvidence" src/patrol/index.js | head
```

**风险**

- 顶层结论一致，分项细节可能有差异；做统计或新前端时容易挑错字段。

**裁决 / 建议处理时机**

- 暂不合并。真要做时以 `src/server/health.js` 为唯一探测源，巡检只消费结论，不再自行拼装。
- 触发条件：新增第二个消费分项的出口，或巡检与体检结论再次分叉。

### 2.3 `dryRun` 仍会写巡检历史

**现状（文件:行）**

- `src/patrol/index.js:415` 的 `runOnce({ dryRun })` 已原生支持干跑；`:614-661` 保证干跑不开源、不动名单、不消连败、不自愈、不删源。
- 但 `:519` 仍更新 `lastRunAt`，`:538-541` 仍写 `history`，只靠 `summary.dryRun` 区分。

**证据**

```bash
grep -n "dryRun" src/patrol/index.js | head
grep -n "lastRunAt\|history" src/patrol/index.js | tail
```

**风险**

- 干跑会在巡检历史里留下一条记录；不影响源状态，但严格“零副作用试跑”不成立。

**裁决 / 建议处理时机**

- 暂不扩大改动。若后续做“演练 / 预演”独立视图，再把历史写入纳入 `dryRun` 分支。

### 2.4 主表可见性仍是静态推断

**现状（文件:行）**

- `features.json` 的 `visibility` 按入口所在容器与默认展开状态标注，不读运行态。
- 批次 2 已发现被删按钮藏在默认隐藏的 `#paneList`，说明静态标注会漏。

**证据**

```bash
node scripts/check-features.mjs
node -e "const f=JSON.parse(require('fs').readFileSync('src/server/admin/features.json'));console.log(f.counts)"
```

**风险**

- 新增入口若只填“需展开或切换”，可能实际不可达；`unreachable=0` 是静态口径，不等于浏览器实测为零。

**裁决 / 建议处理时机**

- 保留静态口径。新增入口必须同时给出默认可见性证据（截图或实测步骤），不能只填字段。
- 与 2.1 的主表口径刷新一起处理。

### 2.5 影视参数级自愈：由 V2 修源闭环承接，参数级因 0/31 证据不单独实现

**现状（文件:行）**

- `src/patrol/index.js:54` 明确记录：影视参数级自愈尚未实现。
- V0.5 已删除 `src/patrol/index.js` 原先调用 `src/ai/repair-tvbox.js` 的死分支（该文件不存在，`git log --all` 无记录），并同步移除 `autoHeal` / `healLimit` 配置与巡检汇总里的 `healed` 字段。
- V0《修源 v1 适用面》复算当前 31 条 failed：严格参数级（有证据的域名/路径/query 变化）**0/31**；端点级候选仅 3 条 timeout，且不能证明是换址。拍板结论：不以原形态恢复 `repair-tvbox`，参数级不单独实现。

**证据**

```bash
grep -rn "repair-tvbox\|selfHeal\|autoHeal\|healLimit" src test scripts
# 0 条（历史实现已删；本文件与巡检注释是唯一保留的债务说明）
git log --all -- src/ai/repair-tvbox.js
# 0 条
```

**风险**

- 影视采集站换域名/接口路径后，只能等人工修源或重新导入，不会自动恢复。
- 不能用一个假实现“保留能力”：那会把未验证的源标成已自愈，污染巡检证据。

**裁决 / 建议处理时机**

- V2 修源闭环承接此债，但按真实靶子实施：Legado 规则级 15/31、Catvod 宿主级 13/31；网络类 3/31 不修，走停用/隔离。
- 参数级因 0/31 证据不单独实现，也不恢复 `repair-tvbox.js`；未来若出现可证明的换址样本，再重新立项。
- 本条在 V2 设计稿中细化“宿主级修什么、怎么复测、失败怎么回滚”，不把宿主更新伪装成源记录修复。

### 2.6 制源候选池只到内存预览计划，不写源仓库候选表

**现状（文件:行）**

- `src/core/intake/preview.js` 的 `previewUrl()` 命中 CMS / 单站点 `{api}` 后只返回卡片；`POST /api/v1/sources/preview` 把卡片放进 `PreviewPlanStore`（15 分钟），不写 `config/repo.json`。
- 确认入库走 `POST /api/v1/sources/batch { planId, probe: true }`，此时才 `registry.register`。
- `config/repo.json` 的 `candidates` 仍只由源仓库同步写入（`src/repo/manager.js`）。

**证据**

```bash
grep -n "PreviewPlanStore\|planId" src/server/routes/sources.js src/core/intake/plan-store.js
grep -n "state.candidates" src/repo/manager.js | head
node scripts/v1-forge-evidence.mjs   # 10 次预览 10 请求；只有第 1 次 commit 写源文件
```

**风险**

- 用户若期待“制源后立刻出现在源仓库候选池”，当前需要先在预览里确认入库；未确认的生成源不会出现在 `/api/v1/repo/candidates`。
- 预览计划只活 15 分钟，过期后要重新贴 URL。

**裁决 / 建议处理时机**

- V1 按已批方案保持 preview 干跑、不落盘，避免一次识别污染 `config/repo.json`。
- 若产品上需要“制源即写源仓库候选”，单独立项新增入口，复用 `RepoManager` 的候选记录与探活，不在 preview 里偷写。
