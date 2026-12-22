# 万源归一 · AI 接手说明

> 这份文件是给“下一个接手项目的 AI / 工程师”看的，不是给最终用户的广告页。
> 先读它，再读根目录 `README.md`、`使用说明.md`，最后按任务需要查 `docs/`。

## 0. 交接快照

| 项目 | 值 |
|---|---|
| 项目名 | 万源归一（Wanyuan） |
| 当前版本 | **1.2.2** |
| Git 基线 | 上一基线 `8798caf`（v1.2.1）；本轮提交见 `git log -1`（版本 1.2.2） |
| 工作树状态 | 本轮改动提交到 `main`；以 `git status` 实时结果为准 |
| 生成时间 | 2026-12-22（Asia/Shanghai） |
| 运行态参考 | 本地 `7788`；源池 367 / 注册 357 / 纯净 336 / T4 307；模块 9 个，运行 5 个 |
| 绿色包 | 源码包之外单独交付，`dist/wanyuan-1.2.2-green.zip`；**本交接包不包含 dist、node_modules、运行数据** |
| Git 发布状态 | 以 GitHub Release 页面为准；发布标签见 `v1.2.2` |

运行数字会随体检、模块启停、上游变化而变；不要把这些数字写死到新逻辑里，先用 `/api/v1/pool`、`/api/v1/modules` 重新取。

## 1. 先读顺序

1. `README.md`：项目定位、支持矩阵、模块化、启动方式。
2. `使用说明.md`：面向小白的安装、管理台、接壳子、排障。
3. `docs/13-模块化地图.md`：五层单向依赖与目录边界。
4. `docs/20-前端三板块与MV.md`：当前 `/app/` 只保留音乐、MV、我的；阅读前端已下线。
5. `docs/05-API参考.md`、`docs/03-统一数据协议.md`：改接口前必读。
6. `handoff/git-status.txt`、`handoff/working-tree.diff`：本轮未提交改动。

## 2. 项目是什么

把 Legado 书源 / 漫画源 / 订阅源、TVBox JSON/XML、drpy2/3、Python BaseSpider、采集规则 JSON、猫源、IPTV 直播源，装进一个 Node 20+ 进程，对外主要输出：

- `/t4.json`：T4 / DSPlayer 主配置（纯净源）
- `/t4-adult.json`：圣人源（默认关闭，必须显式开）
- `/json/*.json`、`/api.php`：TVBox / Legado 兼容出口
- `/tv/all.txt`、`/tv/all.m3u`：直播原始出口
- `/app/`：自带的音乐 / MV 前端，不是阅读器
- `/m/<id>/`：增强模块的统一反代入口

核心设计是 **一个端口、一个源池、两套出口**：只有 `7788` 对外，子模块用随机回环端口，经 `/m/<id>/` 桥接。

## 3. 目录地图

| 路径 | 作用 |
|---|---|
| `src/core/` | 源模型、分类、质量判定、去重、凭证等纯逻辑 |
| `src/kernel/` | 模块宿主、端口分配、健康检查、反代、启停/卸载 |
| `src/server/` | HTTP 路由、管理台、`/app/` 前端、音乐/MV、源池读模型 |
| `src/adapters/` | legado / tvbox / drpy / python / json-rule / catvod 适配器 |
| `src/modules/` | 内置模块与 `suite` 聚合模块 |
| `apps/` | 通用 Node 项目托管声明（内置 + local） |
| `config/` | 跟踪的配置样例/字典；运行态 `sources.runtime.json` 等被 `.gitignore` 排除 |
| `test/` | 322 个回归用例（源码包带，绿色包不带） |
| `scripts/` | lint、ui、arch、smoke、打包、升级、诊断 |
| `install/` | 一键安装、启动、停止、状态 |
| `docs/` | 深入文档；`docs/shots/` 是历史截图 |
| `vendor/` | 上游模块源码/二进制缓存；被 Git 忽略，本交接包不带，运行请用绿色包 |

## 4. 当前功能边界

### 4.1 管理台

顶层只有三块：

- **源池**：唯一源清单；导入、源仓库、体检、AI 分类、查重、启停、凭证、单条详情。
- **接入**：T4 主配置、T4+ 圣人配置、TVBox / Legado 兼容、直播频道表、模块入口。
- **系统**：模块、自动化、更新、AI 维护等。

管理台 hash 深链已修复：`#sources`、`#modules`、`#api`、`#auto`、`#update` 可直接打开；刷新和前进后退不会回到“全部源”。

接入页里“曲库”和“多平台音乐”已合并成一张 **音乐前端** 卡，入口统一 `/app/#music`；后端 `/m/music`、`/m/musicbox/` 只作为 provider，不再作为网页入口展示。

### 4.2 前端 `/app/`

当前只有三个板块：

- **音乐**：推荐 / 榜单 / 搜索、试听、跨平台换源、歌词。
- **MV**：搜索、分类、封面流、自动加载下一页、连续播放。
- **我的**：本机收藏、最近播放、服务状态、进入源池。

**阅读前端已下线**：`app.html` 没有阅读 DOM，`src/server/web/app/` 分片里已删除阅读/书架/发现页逻辑，管理台也没有阅读启动入口。书 / 漫 / 听书仍由后端和 T4 / Legado 出口提供给 DSPlayer 等壳子。

前端源码按板块拆在 `src/server/web/app/*.js`（10 片）和 `src/server/web/styles/*.css`（6 片），`src/server/web.js` 启动时按文件名排序拼成 `/app/app.js`、`/app/app.css`。浏览器和壳子仍只请求这两个地址，没有构建步骤；改分片后跑 `npm run lint`（会拼起来查语法）和 `npm test`。

管理台同样没有构建步骤：样式在 `src/server/admin/styles/*.css`（10 片），源池脚本在 `admin/app/25-pool-*.js`（4 片），模块页脚本在 `admin/app/95-modules-*.js`（4 片），由 `admin.js` 的 `readApp()` / `readStyle()` 排序拼接。体检主流程 `src/server/health.js` 保留调度与落盘，搜索证据和实测探针在 `src/server/health/search.js`，主文件同名再导出，调用方无感。

### 4.3 源池口径

以 `/api/v1/pool` 为准，常见字段：

- `total`：全池（含直播、猫源）
- `registry`：注册表源
- `registryPure` / `registryAdult`：纯净 / 圣人注册源
- `byChannel.pure` / `byChannel.adult`：分级口径
- `live`：直播上游数
- `cat`：猫源 host 数
- `trusted`：默认可信 T4 源
- `ok` / `bad` / `untested` / `off`：体检状态

管理台主卡只显示 `全池 / 注册 / 直播 / 猫源` 的加法；纯净、圣人、体检、播放、AI 口径放在 title 或分级 chips，避免几个数字互相打架。

### 4.4 模块

9 个模块：`sources-core`、`suite`、`packs-cn`、`jdd`、`hongguo`、`danmu`、`music`、`musicbox`、`adult`。

- 模块只做两件事：**产源**（进源池/T4）和**带前端**（`/m/<id>/`）。
- 停用模块只停子进程、保留离线源行；真正卸载才摘源。
- 模块上游更新见 `docs/15-模块上游更新.md`；`vendor/` 被 Git 忽略，不在本交接包内。

## 5. 最近一轮已完成（2026-12-21）

- 修复管理台 hash 深链与 `hashchange`。
- 修复移动端源池页面身份丢失。
- 音乐首页快捷卡移动端改三列；底部导航从 4 列改 3 列。
- 接入页合并重复音乐后端卡；T4 计数改为 `307 / 336`，模块入口 4 个。
- 源池主卡加法、分级筛选、状态标签换行、`02 / SOURCE LIST` 去重。
- 删除阅读前端遗留 JS（约 1000 行）和失效的 `Web 源` 按钮。
- MV 分类 chips 改成真实含义标签；MV 自动加载实测 24 → 48。
- README、`使用说明.md`、`docs/20`、`guide.html` 同步“三板块/阅读下线”。
- `docs/20-前端四板块与MV.md` 更名为 `docs/20-前端三板块与MV.md`。

## 6. 已验证（本轮真实结果）

在项目根目录执行：

```bash
npm test          # 322 passed / 0 failed
npm run lint      # 258 个文件语法正常
npm run ui        # 328 id / 294 引用 / 109 接口调用 / 179 路由
npm run arch      # 352 条跨层 import / 9 个模块
WANYUAN_TOKEN=<本机口令> npm run smoke  # 14 passed / 0 failed
```

浏览器实测：

- `#sources/#modules/#api/#auto/#update` 均落到正确视图。
- `/app/#music`、`/app/#mv`、我的三板块切换无 `pageerror`。
- MV 首页滚动后从 24 条自动加载到 48 条。
- 音乐搜索能返回结果；当前搜索页显示“曲库 + 多平台”合并结果。

这些是交接时的基线；新环境重新跑，不要引用旧日志冒充新结果。

## 7. 已知边界 / 未决项

1. **音乐后端直链仍可访问**：`/m/music`、`/m/musicbox/` 没有被 HTTP 层硬禁用，只是管理台/接入页不再展示入口。要彻底禁用需另行设计，避免破坏 LX 客户端同步。
2. **`Web 源`按钮已移除**：它原来生成 `/app/?source=`，依赖已下线的阅读前端；书/漫/听现在走 T4 / Legado。若仍需要 DSPlayer Web 源，需要重新做一个轻量阅读页，不能恢复旧入口。
3. **`.env` 不在包内**：模型地址、Key、站点 Cookie、本机 token 都没有打包。接手后从 `.env.example` 开始，自行配置；不要把真实 Key 写进源码或 Git。
4. **运行态源数据不在包内**：`config/sources.runtime.json`、`config/repo.json`、`config/health.json`、`data/`、`.runtime/` 均被忽略；新环境需要重新导入源或用绿色包的数据。
5. **`vendor/projects` 不在包内**：上游模块源码/二进制被 Git 忽略；需要运行模块时使用绿色包，或按 `docs/15` 重新拉取上游。
6. **Git 未发布**：工作树有修改；不要默认提交。用户规则是先构建绿色包，只有明确版本号/“发”才提交、打标签、上传 Release。
7. **统计数字有时效**：367/357/336/307 是 2026-12-21 的运行态；改代码后以接口返回为准。

## 8. 接手规则（用户偏好，必须遵守）

- 中文交流，先结论后细节；不要用“应该”“可能”掩盖没验证的事实。
- 不造假、不假报；没有跑过的测试不要写成通过。
- 复杂任务分批次执行，每批有可核验结果。
- UI 方向：赛博霓虹 / 玻璃液态 / 科技感；但移动端优先可读性和首屏密度。
- 音乐统一走万源前端 `/app/#music`，不恢复 LX 原版网页入口。
- 阅读前端保持下线；书/漫/听书走 T4 / Legado。
- 每次修改后默认先构建 `dist/wanyuan-<version>-green.zip` 并交付；**Git 提交/推送、打标签、上传 Release 必须等用户明确说“发”或给出版本号**。
- 不持久化保存 Git 凭据；推送前用用户已登录的 `gh` 或临时 credential helper。
- `.env`、Cookie、API Key、用户源数据绝不进 Git / 交接包。

## 9. 在新环境跑起来

```bash
# 1. 安装依赖（Node >= 20）
npm install

# 2. 生成配置：不要直接复用别人的 token / key
cp .env.example .env
# 编辑 .env：端口、token、AI 模型地址/Key、需要的话再填站点凭证

# 3. 启动
bash install/start.sh
# 或前台调试
npm start

# 4. 打开
# http://127.0.0.1:7788/        管理台
# http://127.0.0.1:7788/app/    音乐 / MV / 我的
# http://127.0.0.1:7788/guide   内置使用说明
```

没有 `config/sources.runtime.json` 时源池是空的，去管理台“源池 → 导入源 / 源仓库”重新导入；或者从绿色包复制运行数据（不要把别人的 Cookie 带进新环境）。

## 10. 下一步建议（按优先级）

1. **先复现验证**：`npm test`、`lint`、`ui`、`arch`、`smoke`，确认新环境基线；再开浏览器点三板块和五个深链。
2. **决定音乐后端边界**：是否要把 `/m/music`、`/m/musicbox/` 硬禁用；如果保留，文档要明确“仅兼容后端，不是网页入口”。
3. **决定 Web 源去留**：要么不做，要么设计一个新的轻量阅读入口；不要恢复已删除的旧链路。
4. **源池健康刷新**：重跑体检 / 播放深检，按最新结果更新 T4 可信源，不要沿用交接快照里的数字。
5. **发布**：等用户给版本号后，执行 `npm run pack:release` 和 `npm run pack:plugin:arm64`，再提交/打标签/上传三个包。

## 11. 交接包里有什么

本包包含 Git 跟踪的源码、测试、脚本、文档、示例配置和本轮新增的交接说明；额外包含：

- `handoff/MANIFEST.txt`：文件数、生成时间、排除项
- `handoff/git-status.txt`：本轮工作树状态
- `handoff/working-tree.diff`：未提交的源码差异（不含 `.env` / 运行数据）
- `handoff/recent-commits.txt`：最近提交
- `handoff/current-ui/`：2026-12-21 当前 UI 截图（源池 / 接入 / 手机音乐 / 手机 MV）

不包含：

- `node_modules/`、`vendor/projects/` 的依赖与二进制
- `dist/` 历史包
- `data/`、`.runtime/`、`config/sources.runtime.json` 等运行数据
- `.env`、Cookie、API Key、用户凭证

如果接收方需要“开箱即跑”，请同时给它 `dist/wanyuan-1.2.2-green.zip`；如果只需要改代码，本包就够了。
