# 万源归一 · AI 接手说明

> 给下一个接手的 AI / 工程师看，不是用户广告页。先读这份，再读 `README.md`、`使用说明.md`，按需查 `docs/`。

## 0. 交接快照

| 项目 | 值 |
|---|---|
| 项目名 | 万源归一（Wanyuan） |
| 当前版本 | **1.3.0**（批次 C 后升版；上一版 1.2.2） |
| 分支 | `main` |
| 本地 HEAD | 以 `git log -1` 为准；阶段 5 之前的批次 C 收口是 `65b1b14` |
| 远端 | `HUOLIULI/wanyuan-guiyi`；v1.3.0 已推送并发布 |
| 工作树 | 阶段 5 收口时应为干净；以 `git status` 为准 |
| 运行态 | 不写死；以 `/api/v1/pool`、`/api/v1/modules` 实时返回为准 |
| 绿色包 | `dist/wanyuan-1.3.0-green.zip`；源码仓库不带 `node_modules` / 运行数据 |
| 发版状态 | **已发布 v1.3.0**（GitHub Release，发布提交 `26e43d9`） |

## 1. 门禁基线

数字由 `scripts/collect-metrics.mjs` 统一采集，写入 `metrics.json`，再由 `npm run metrics:refresh` 刷新三份文档的标记段。不要手改。

<!-- METRICS:BEGIN 由 npm run metrics:refresh 生成，禁止手改 -->
| 门禁 | 当前数字 |
|---|---|
| 架构 | 464 条跨层 import / 11 个模块 / 0 违规 |
| 引用 | 636 条本地引用 / 0 缺失 |
| 界面 | 336 个 id / 297 处引用 / 111 条接口调用 / 183 条路由 |
| 功能主表 | 190 个功能 / 383 条入口（377 操作 + 6 自动） |
| 可见性 | 58 默认 / 320 需展开 / 5 深链 / 0 不可达 |
| 语法 | 293 个文件 / 2 组分片 |
| 测试 | 390 通过 / 0 失败 |
<!-- METRICS:END -->

跑法：

```bash
npm test
npm run lint
npm run arch
npm run ui
WANYUAN_PORT=7790 WANYUAN_TOKEN=smoke npm start   # 另开终端
WANYUAN_SMOKE_BASE=http://127.0.0.1:7790 WANYUAN_TOKEN=smoke npm run smoke
```

`npm run ui` 现在包含 `check-docs-numbers`：三份文档的 METRICS 段与 `metrics.json` 不一致就红。`check-arch` 还把 `repo → ai` 的反向边锁在 2 条，新增即红；并检查所有相对 `import` / `require` 目标真实存在，缺失即红。

## 2. 项目是什么

一个 Node 20+ 进程，把 Legado 书源 / 漫画源 / 订阅源、TVBox JSON/XML、drpy2/3、Python BaseSpider、采集规则 JSON、猫源、IPTV 直播源统一成一份源池，对外输出：

- `/api/v1/*`：统一 API
- `/t4.json`、`/t4-adult.json`：T4 纯净 / 圣人
- `/api.php`、`/json/*.json`、`/export/*.json`：TVBox / Legado 兼容与裸导出
- `/tv/all.txt`、`/tv/all.m3u`：直播原始出口
- `/parse/*`：JX 解析
- `/m/<id>/`、`/danmu`、`/app/`：模块、弹幕、音乐 / MV

核心约束：一个端口、一份源池、两套出口；深链与对外响应形状是契约。

## 3. 信息架构

管理台只有三个一级入口：

- **源池**：二级为 全部源 / 维护 / 影视 / 直播 / 猫源
- **接入**：T4 / DSPlayer、TVBox / Legado 兼容、直播表、模块入口
- **系统**：模块 / 自动化与更新

旧六页签描述已废除。阅读源、影视源、直播源是源池板块与单条详情，不再和顶层并列。深链 `#repo`、`#update`、`#sources`、`#sources/list`、`#tvbox/<sub>`、`#tv`、`#modules`、`#auto` 必须继续可用。

## 4. 批次 2 ~ C 改动摘要

### 批次 2（重复功能与入口收口）

- 建立 `features.json` 功能主表与 `check-features` 门禁。
- 删源仓库重复批量条，批量操作改为逐条返回。
- 路由澄清与全量验证。

### 批次 A（可信度闭环）

- A1：源池「测一下」误判修复，抽出共享 `testVerdict` / `probeVerdict`。
- A2：批量操作部分失败不再吞，toast 显示成功 / 失败。
- A3：按体检启用后巡检名单同步下降。
- A4：死绑定清理，入口口径随主表修正。
- A5：模块回收站「重装」真实走通。
- A6：巡检 dryRun 语义与隔离清单。

### 批次 B（可见性与路径）

- B1：源池二级扩展为 全部源 / 维护 / 影视 / 直播 / 猫源。
- B2：直播零源空态给可见新增 / 订阅入口。
- B3：`#sources/list` 兼容到 `#sources`。
- B4：影视导入去重、源池行内删除 / 频道、候选入库徽标。
- B5：单条启用 / 保护入口（批次 C 收敛到可见源池行）。

### 批次 C（状态模型与 IA 收口）

- C0：临时包真实巡检停用 → 可见源池行点击「直接启用」→「保护」，证据留存。
- C1：`src/core/enabled-state.js` 统一 `{enabled, reason, by, at}`；读侧兼容、懒迁移、additive。
- C2：手动启用与自动隔离放行清 `quarantined`。
- C3：`dryRun` 下沉为 `Patrol.runOnce` 原生参数。
- C4：`POST /sources/:id/test` 补顶层 `ok`，与 `health.ok` 同口径。
- C5：「直接启用 / 保护」从隐藏 `#paneList` 移到可见源池行。
- C6：3 rail IA、JDD 长尾口径、源状态「恢复」术语清零。

## 5. 关键数据流

1. **导入**：源池导入 / 源仓库 / 模块产源 → `src/adapters/*` 解析成统一源模型。
2. **入库**：`src/core/registry.js` 做去重、分类、别名、凭证绑定，写 `config/`。
3. **判定**：`src/core/quality.js` 与体检写健康证据；`enabled-state.js` 管启停原因。
4. **巡检**：`src/patrol/*` 按名单探活、标坏源、自动隔离；隔离项进自动化页。
5. **出口**：`src/server/t4.js`、`export.js`、`tv.js`、`parse` 读同一份源池，不各自维护副本。

读代码建议从 `src/index.js` 的启动序列入手，再看 `src/server/admin/` 的分片，最后看适配器。

## 6. 目录地图

| 路径 | 作用 |
|---|---|
| `src/core/` | 源模型、分类、质量、去重、凭证、`enabled-state.js` |
| `src/kernel/` | 模块宿主、端口、健康检查、反代、启停 / 卸载 |
| `src/server/` | HTTP 路由、管理台、`/app/`、源池读模型、巡检 / 清理 / 自动化入口 |
| `src/adapters/` | legado / tvbox / drpy / python / json-rule / catvod |
| `src/patrol/` | 巡检、名单、干跑、自愈 |
| `src/automation/` | 调度器、作业、隔离清单 |
| `src/modules/` | 内置模块与套件清单 |
| `apps/` | 通用 Node 项目声明（builtin / local） |
| `config/` | 配置样例与字典；运行态文件不进 Git |
| `test/` | 回归用例；绿色包不带 |
| `scripts/` | lint / ui / arch / metrics / smoke / 打包 / 自更新 |
| `install/` | 启动、停止、安装脚本 |
| `docs/` | 深入文档 |
| `dist/` | 发布包，Git 忽略 |

## 7. 当前功能边界

- 管理台：源池是唯一源清单；源仓库、体检、AI 分类、查重、启停、凭证都在源池进。
- `/app/`：只有音乐、MV、我的；阅读前端已下线，书 / 漫 / 听书走 T4 / Legado。
- 模块：产源进源池，或带 `/m/<id>/` 前端；停用只停子进程，卸载才摘源。
- 圣人出口：`/t4-adult.json`、`/json/adult.json` 默认关闭，必须显式打开。
- 巡检：停用源可由人工直接启用或保护；自动隔离源在自动化页放行。
- 状态：源启停 / 模块启停 / 自动化开关统一写 `reason/by/at`；旧布尔继续可读。

## 8. 债务指针

统一在 [KNOWN-GAPS.md](KNOWN-GAPS.md)，每条都有现状（文件:行）、证据、风险、建议时机。当前保留：

- `ai ↔ repo` 双向依赖：**裁决不重构**，用 `check-arch` 锁定 `repo → ai` 反向边 ≤2。
- `adapters → catvod` 显式例外：保留，新增例外必须写理由。
- `#paneList` DOM 仍在：动作已搬到可见源池行，物理删除留到主表口径刷新。
- 体检分项管线未合并：顶层 `ok` 已统一，分项仍各自组织。
- `dryRun` 仍写巡检历史：不影响源状态，严格零副作用留后续。
- 主表可见性仍是静态推断：新增入口必须给默认可见性证据。

## 9. 接手规则

- 中文交流，先结论后细节；没跑过的测试不写成通过。
- 复杂任务分批，每批有可核验结果与独立 commit。
- 改完默认先构建 `dist/wanyuan-<version>-green.zip`；提交 / 推送 / tag / Release 等用户明确“发”或给版本号。
- Git 凭据不持久化；用临时 `gh` 登录或临时 askpass。
- 不动 `data/`、`config/`；不新增依赖；不破坏对外契约与深链。
- 门禁数字只走 `npm run metrics:refresh`，不要手改 README / HANDOFF / 使用说明。

## 10. 新环境跑起来

```bash
npm install
cp .env.example .env
bash install/start.sh
# 管理台 http://127.0.0.1:7788/
# 音乐   http://127.0.0.1:7788/app/
# 说明   http://127.0.0.1:7788/guide
```

没有运行态源数据时源池为空，去「源池 → 导入源 / 源仓库」重新导入；或使用绿色包自带数据。

## 11. 下一步

1. `v1.3.0` 已发布；后续修复走新提交 + 新版本标签，不移动已发布标签。
2. 刷新运行态体检，确认 T4 可信源，不沿用交接快照。
3. 需要继续清债时，从 KNOWN-GAPS 里按“建议处理时机”取，不要顺手扩大范围。
