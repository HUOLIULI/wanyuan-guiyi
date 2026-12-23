# KNOWN-GAPS：已知架构债与暂不修项

> 口径：只登记“确认存在、当前批次不修”的问题；每条都要能落到 `文件:行` 或可复现命令。
> 最后更新：批次 C（状态模型与 IA 收口）。

## 1. 架构债

### 1.1 `ai` ↔ `repo` 双向依赖（循环）

- `src/ai/drpy-maker.js:11`、`src/ai/fixer.js:11`、`src/ai/json-maker.js:12`、`src/ai/py-maker.js:11`、`src/ai/service.js:17` 从 `../repo/probe.js` 引入 `probeEntry` / `pMap`。
- `src/repo/manager.js:14-15` 从 `../ai/fixer.js`、`../ai/triage.js` 引入诊断/修复与归因。
- 当前 `check-arch` 的 `RULES.ai` 与 `RULES.repo` 都没有互相禁用，所以门禁是绿的，但依赖图存在环。
- 影响：AI 造源/修源与源仓库探针无法独立拆包；单测里加载任一侧都会拖入另一侧。
- 处理建议（阶段 5）：把 `probeEntry` / `pMap` 下沉到 `core` 或独立 `probe` 能力包；`repo/manager` 对 AI 的调用改为注入，而不是静态 import。

### 1.2 `adapters → catvod` 显式例外

- `scripts/check-arch.mjs` 的 `RULES.adapters.allow` 显式放行 `adapters/catvod/index.js -> catvod`。
- 同时 `RULES.catvod.forbid` 禁止 `catvod` 反向依赖 `adapters`；方向本身是单向的，但 `adapters` 规则里为它开了一个洞。
- 影响：新增其他适配器若照抄这条路径，会绕过“适配器只被 core 网关驱动”的约束。
- 处理建议（阶段 5）：评估把 catvod host 改为由 `core/gateway` 注入，删掉 `allow` 例外；在此之前新增例外必须写明理由。

## 2. 批次 C 之后仍保留

> C2 / C3 / C4 已在本批次解决，对应旧条目移除。以下为实施后确认仍存在、但不阻塞收尾的项。

### 2.1 隐藏的 `#paneList` DOM 仍在

- C5 已把「直接启用 / 保护」动作收敛到可见的源池行（`src/server/admin/app/25-pool-10-kpis.js`），并删掉 `20-sources.js` 里的重复入口与全局函数调用。
- 但 `#paneList` 容器与 `20-sources.js` 的源表渲染代码仍在，`features.json` 仍按 383 条入口统计；物理删除会改动入口口径，留待阶段 5 与主表刷新一起处理。
- 风险：后续若有人往 `20-sources.js` 重新加动作，可能再次造出“隐藏表里的假入口”。

### 2.2 体检管线只统一到顶层结论

- C4 已让 `POST /sources/:id/test` 同时返回顶层 `ok` 与 `health`，前端 `testVerdict` 与后端 `probeVerdict` 同口径。
- 更深一层的 `health` 子探测（搜索/详情/播放分项）仍由 `src/health.js` 与巡检 `recheck` 各自组织，未合并成单一管线；当前结论一致，分项字段仍有差异。
- 处理建议（阶段 5）：以 `health.js` 为单一探测源，巡检只消费其结论，不再自行拼装。

### 2.3 `dryRun` 仍会写巡检历史

- C3 已把 `dryRun` 下沉为 `Patrol.runOnce({dryRun})` 原生参数，干跑不启用、不清名单、不清连败、不自愈、不删源。
- 但 `runOnce` 结束仍会更新 `lastRunAt` / 历史记录，干跑与真跑在巡检历史里只能靠 `summary.dryRun` 区分；这不影响源状态，暂不扩大改动。
- 处理建议：若后续要严格“零副作用试跑”，把历史写入也纳入 `dryRun` 分支。

### 2.4 主表可见性仍是“静态推断”

- `features.json` 的 `visibility` 按入口所在容器与默认展开状态标注；批次 2 已发现被删按钮藏在默认隐藏的 `#paneList`，说明静态标注会漏。
- 处理建议：阶段 3 的可达性校准已建立四态枚举与《不可达入口清单》；后续新增入口必须同时给出默认可见性证据，不能只填“需展开或切换”。
