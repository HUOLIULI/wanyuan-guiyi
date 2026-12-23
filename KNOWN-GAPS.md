# KNOWN-GAPS：已知架构债与暂不修项

> 口径：只登记“确认存在、当前批次不修”的问题；每条都要能落到 `文件:行` 或可复现命令。
> 最后更新：批次 B（可见性与路径）收口。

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

## 2. 批次 A 确认、暂不修

### 2.1 手动启用后 `quarantined` 旧标记不清理

- `src/automation/jobs.js:108-112` 的 `runRestoreQuarantined` 只处理 `quarantined && enabled === false`；管理台手动启用（`PATCH /sources/:id`）不会删除 `quarantined`。
- `src/server/automation.js` 的 `GET /automation` 因此会返回“`enabled: true` 但仍带标记”的残留项；管理台 `renderQuarantine` 只展示 `enabled === false`，所以按钮计数不受影响。
- 风险：其他直接消费 `quarantined[]` 的调用方可能把“已手动启用”的源误当成待恢复项。
- 处理建议：在单源启用/批量启用路径统一清 `quarantined`，或让 `GET /automation` 只返回 `enabled === false`；需评估是否影响 `quarantineFails` 计数语义。

### 2.2 `POST /sources/:id/test` 仍无顶层 `ok`

- `src/server/routes/sources.js` 的测试路由返回 `{...report, health}`，可用性结论在 `health.ok`；前端共享谓词 `testVerdict` 已兼容 `health.ok` 与顶层 `ok`。
- 风险：外部调用方若只读顶层 `ok` 会拿不到结论；当前仓内调用点已统一走 `testVerdict`。
- 处理建议：API 层补一个与 `health.ok` 同源的顶层 `ok`，并补契约测试；属于对外响应扩展，需单独评估兼容性。

### 2.3 单条“恢复/保护”管理台入口（批次 B 已补）

- 批次 A4 曾删除 `45-patrol.js` 中无调用的 `revivePatrolSource` / `togglePatrolKeep` 两个死绑定。
- 批次 B5 已重新接线：`45-patrol.js` 的 `revivePatrolSource` / `togglePatrolKeep` 分别调用既有 `POST /patrol/revive` / `POST /patrol/keep`；`20-sources.js` 的巡检行只在 `disabledByPatrol` 时给“恢复”，并常驻“保护/已保护”切换。
- 当前不再列为缺口；若后续要支持批量单条勾选恢复，另立需求，不沿用本项。

### 2.4 `dryRun` 是路由层临时改配置，不是 Patrol 原生参数

- `src/server/patrol.js:47-63` 在 `POST /patrol/once` 内临时保存 `autoDisable` / `autoRemove`，设为 `false`，`finally` 恢复；`Patrol.runOnce` 本身没有 `dryRun` 形参。
- 风险：若未来有别的调用方绕过该路由直接调 `runOnce`，仍会按规则真停用/删除；并发调用同一 Patrol 时，临时改配置也可能互相影响。
- 处理建议：把 `dryRun` 下沉为 `runOnce({dryRun})` 的显式参数，并让所有自动动作在单次运行上下文内读取；属于行为重构，留待后续批次。

### 2.5 主表可见性仍是“静态推断”

- `features.json` 的 `visibility` 目前按入口所在容器与默认展开状态标注；批次 2 已发现被删按钮藏在默认隐藏的 `#paneList`，说明静态标注会漏。
- 处理建议：阶段 3 的可达性校准已建立四态枚举与《不可达入口清单》；后续新增入口必须同时给出默认可见性证据，不能只填“需展开或切换”。
