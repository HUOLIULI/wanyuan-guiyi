# 万源归一 · AI 接手说明

> 给下一个接手的 AI / 工程师看，不是用户广告页。先读这份，再读 `README.md`、`使用说明.md`，按需查 `docs/`。

## 0. 交接快照

| 项目 | 值 |
|---|---|
| 项目名 | 万源归一（Wanyuan） |
| 当前版本 | **1.3.2**（V59 第四轮验证后升版；上一版 1.3.0） |
| 分支 | `main` |
| 本地 HEAD | 以 `git log -1` 为准；阶段 5 之前的批次 C 收口是 `65b1b14` |
| 远端 | `HUOLIULI/wanyuan-guiyi`；v1.3.2 已推送并发布 |
| 工作树 | 阶段 5 收口时应为干净；以 `git status` 为准 |
| 运行态 | 不写死；以 `/api/v1/pool`、`/api/v1/modules` 实时返回为准 |
| 绿色包 | `dist/wanyuan-1.3.2-green.zip`；源码仓库不带 `node_modules` / 运行数据 |
| 发版状态 | **已发布 v1.3.2**（GitHub Release；发布提交见 `git log -1`） |

## 1. 门禁基线

数字由 `scripts/collect-metrics.mjs` 统一采集，写入 `metrics.json`，再由 `npm run metrics:refresh` 刷新三份文档的标记段。不要手改。

<!-- METRICS:BEGIN 由 npm run metrics:refresh 生成，禁止手改 -->
| 门禁 | 当前数字 |
|---|---|
| 架构 | 551 条跨层 import / 11 个模块 / 0 违规 |
| 引用 | 855 条本地引用 / 0 缺失 |
| 界面 | 404 个 id / 361 处引用 / 151 条接口调用 / 240 条路由 |
| 功能主表 | 215 个功能 / 449 条入口（443 操作 + 6 自动） |
| 可见性 | 59 默认 / 385 需展开 / 5 深链 / 0 不可达 |
| 语法 | 394 个文件 / 2 组分片 |
| 测试 | 753 通过 / 0 失败 |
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
- **访问配置档**：`config/profiles.json` 只存令牌哈希；配置档令牌只允许 T4/TVBox `/json`/Legado 导出/CMS `/api.php`/单源 API/播放/代理/解析/直播，管理 API 与成人出口一律拒绝；T4、TVBox、Legado、CMS 与单源 API 共用 `profileAllowsEntry` 范围谓词；`handleCms` 的聚合、搜索、分类、详情都按配置档筛源，不会出现配置筛了、单源 API 又漏回去的旁路。`create/rotate` 才返回明文，`applyProfileScope` 把 personalization 写进 query 并删除客户端传入的 `sources`；逐源集合按源 id 在 `profileAllowsEntry` 统一过滤；令牌随请求传给 T4/网关生成自链接，避免把主令牌泄漏给配置档客户端；匿名纯净出口也改用 `wy_pb_` 公共只读令牌。管理台可逐个勾选源、搜索、全选当前、清空，并编辑已有配置档。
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

### 批次 D（运行时韧性，V3/V4）

- 出站：IPTV 订阅、猫源 bundle、AI 造源统一走公网校验；AI 造源后续列表/详情/自检也用 `allowPrivate:false` 的客户端，源站返回内网地址不会形成跳板。
- 修源：单修/批量/队列三条入口共用禁私网客户端；诊断、分诊、重建、复验全程不再打内网。适配器同时认 `ctx.allowPrivate` 与 `config.allowPrivate`，探活不会绕过开关。
- T4：`last-good` 持久回退 + `x-wanyuan-stale`；`/t4.json` 稳定响应补 ETag，`If-None-Match` 命中直接 304。
- 出口快照（V15）：`/json/all.json` 聚合与 `/export/tvbox.json`、`/export/legado.json` 共用 `buildOutletForRequest`，失败回退 `config/export-last-good.json`（原子写、最多 8 份），响应头 `x-wanyuan-cache` / `x-wanyuan-stale`；配置档产物含订阅令牌，不落盘。
- 出口输出（V16）：`/json` 聚合与单源、`/export/tvbox|legado` 改用 `sendJsonStable`，带 ETag，`If-None-Match` 命中返回 304（保留 cache/stale 头）；新增 `?top=N` 按 `mediaType` 每类取前 N 条，T4/TVBox/Legado 一致，1-500 之外直接 400。
- T4 健康 sidecar（V17）：`buildT4Config` 接收本次请求已加载的 `healthRows`，`sites[]` 附带 `score`（四因子健康分，0-100）与 `ms`（正整数延迟）；无体检行不写，标准壳子忽略，排序仍只由 `order=health` 改变。
- 统一 sidecar（V18）：`buildDsConfig` 接收 `healthRows`，TVBox `/json` 聚合与单源 `/json/<key>.json` 复用同一份 `score`/`ms`，`api` 仍指向 `/api/...`；`exportTvbox` 从 `exportOptions` 取体检快照，不额外探活。
- 访问：JSONL 访问日志、`/api/v1/metrics/access`、`/status`；单源出口按 key 归因到 source id，不记 token。
- 调度：巡检与源仓库自动同步加抖动，仓库连续整轮失败按 1/2/4/8 倍退避；`stop` 用代号阻止旧回调续排。
- 备份：自动化页「配置快照」可列表、恢复；恢复前自动安全快照。V19 起快照覆盖 `sources*/modules/channels/health/repo/iptv/subscriptions/profiles/automation`，恢复后源表、仓库、IPTV、订阅、配置档热重载，模块/出口开关/自动化配置提示重启；凭据文件不进快照。
- 审计记录（V23 补全）：V21 的只读审计台增加操作者下拉（带计数）、「只看 AI」预设、10/30/60 秒自动刷新；自动刷新偏好存 localStorage，页面隐藏或不在「自动化与更新」时暂停，不叠加请求。`GET /api/v1/audit` 的 `actor` 参数沿用既有契约，CSV 导出同步带入。
- 审计记录（V21）：`config/audit.jsonl` 只读视图，`AuditLog.list` 支持 `action/actor/result/q/since/offset/limit`，返回 `total/rows/actions/actors` 计数；`GET /api/v1/audit` 与 `/api/v1/audit.csv` 共用同一组过滤；管理台「系统→自动化与更新」底部可按动作/结果/关键词筛选、分页与导出 CSV，只展示不写审计，不暴露 Key/Token。
- 出口保护：默认 600 次/分钟按来源限流（`server.rateLimitPerMin`，0 关闭），命中返回 429 + `retry-after`。
- 直播：添加源支持多行粘贴，按行依次拉取；失败地址保留在输入框，成功/失败逐条计数。
- 直播编排：V20 起频道可改名、改分组、换台标、置顶、隐藏、恢复默认；V22 增加勾选后批量隐藏/恢复/改分组/置顶/取消置顶/恢复默认，批量先校验全部 key 再一次性写入，置顶按当前顺序编号；V24 增加拖拽/键盘手动排序，`POST /api/v1/iptv/channels/order` 接收 `{key,beforeKey}`（`beforeKey` 为空表示末尾）或 `{action:"auto"}` 清手动序，置顶频道固定最前且不能作为拖拽目标，首次拖动会把全部非置顶频道固化为 `manual=true`。覆盖存 `config/iptv.json` 的 `overrides`，只改展示层，重拉上游不覆盖人工结果；隐藏频道不进 txt/m3u，管理台勾「显示已隐藏」才可见。
- 直播预览（V25）：频道行「预览」在管理台弹层播放最快线路；HLS 用随包 `src/server/admin/vendor/hls.min.js`，脚本路由 `/admin/hls.min.js` 免 token 且走 CSP nonce，媒体地址统一经 `/proxy?url=...&token=...` 同源转发；Safari 走 `video.canPlayType` 原生 HLS，按速度挑第一条浏览器能解的线路，ffmpeg 自动跳过，全频道只有 ffmpeg 才提示不支持。关闭按钮/点遮罩/Escape 都会 `hls.destroy()`、暂停并清空 `video.src`。桌面实测浙江公共新闻 `currentTime=4.047`、`duration=24.184`、`paused=false`。
- 直播节目单（V26）：`src/iptv/epg.js` 新增 `EpgManager`，独立 `config/epg.json`（源）与 `config/epg-cache.json`（解析缓存）；`parseXmltv` 支持带时区时间、缺 stop 补齐、now-24h~now+72h 裁剪、单源 8 万条上限，`decodeXmlBuffer` 解 gzip 并按 XML 声明编码解码，拒绝 DOCTYPE/ENTITY。匹配 `epgId` 优先，否则归一后完全相等 100 分，前缀仅较短名 ≥5 且含数字/中文时 80 分；空节目不挂 `epg`。频道返回新增 `epgId` 与 `epg`，单频道覆盖支持 `epgId`。路由 `GET/POST /api/v1/iptv/epg`、`POST /api/v1/iptv/epg/:id`（`refresh|enabled`）、`DELETE /api/v1/iptv/epg/:id`、`GET /api/v1/iptv/epg/guide?name=&epgId=&at=`；管理台频道页顶部 EPG 面板 + 频道行节目条 + 节目单弹层（自动滚到正在播），编辑弹层可绑 `EPG 频道 ID`。真实 epg.pw 中国源实测 695 台 / 32,977 条节目、缓存 5.8MB，200 频道装饰约 88ms；绿色包实例内重新导入同样成功（695 台 / 32,992 条，CCTV-1 当前 111 条、now/next 正常）。节目单不随包预置源，避免开包即下载 9MB。
- 节目单生命周期（V27）：`src/iptv/epg.js` 增 `STALE_AFTER=48h`，`listSources(now)` 输出 `ageHours`（无缓存为 `null`）与 `stale`（启用源无缓存 / 有 error / 超 48h；停用源不标），`stats` 输出 `stale` 计数。`src/automation/jobs.js` 增 `runEpgRefresh(ctx,{limit=5})`：启用源按 `checkedAt`（旧数据回退 `updatedAt`）最旧优先，只挑无缓存、有 error、≥6h 未刷新或已过期的，单源失败不中断整批并保留旧缓存，返回 `{total,skipped,attempted,refreshed,failed,sample}`；`JOBS` 增 `epgrefresh`（每 12 小时、默认启用），`summarize` 输出「刷新 N 个节目单源，失败 M 个」，`BACKUP_FILES` 纳入 `epg.json`。管理台把 `#epgPanel` 从 `#tv-src` 移到 `#tv-ch` 顶部并改为 `details`，有健康源默认收起、无源或有过期源展开，汇总带过期数，源行三态 badge 与「N 小时前」，新增 `#epgSample` 只填公开示例。真实 `POST /api/v1/automation/epgrefresh/run` 14.3s，32,977 → 33,027 条；单测覆盖 48h/error/停用源与「最旧优先 + 单源失败不拖垮整批」。
- 直播回看与 EPG 绑定透传（V28）：`src/iptv/parse.js` 增 `attrOf/intAttr/catchupOf/mergeCatchup`，`parseM3u` 保留 `tvg-id` 与 `catchup/catchup-source/catchup-days/catchup-back/timeshift`，`#EXTM3U` 头默认值可被单条覆盖。新增 `src/iptv/catchup.js`：`canBuildCatchup` 只认完整模板与 `catchup="append"`，占位符只支持 epoch 秒（`{utc}/{utcstart}/{utcend}/{timestamp}`），`buildCatchupUrl` 校验 `days/back` 窗口、残留占位符与非 http(s)，不合法返回空串。`store.js` 线路与 `channels()` 透传 `tvgId/catchup`，`buildM3u` 写回四项属性，新增 `catchupUrl({key,start,end,now})`；`GET /api/v1/iptv/channels` 增 `tvgId`、`catchup:{type,days,playable}`，新增 `POST /api/v1/iptv/channels/catchup`。管理台频道行「回看 N 天」徽标（可构造 `ok`、不可构造 `muted`），节目单已播给「回看」、正在播给「从头看」，播放器标题改「回看 · 频道 · 节目」；`#tvPlayerMask` 提到 `z-index:90`，避免从 EPG 弹层打开时关闭按钮被盖住。真实 Wink M3U 2,991 条频道 / 2,991 带 catchup / 2,848 带 tvg-id；7837 实例 CCTV-1 回看 URL 正常且 `video.currentTime>0`，CCTV-2 的 `${offset}` 模板返回 400。
- 订阅条件下拉与直播源自动重拉（V30）：`src/core/http-cache.js` 提供 `conditionalHeaders` / `contentHash` / `isNotModified`；`EpgManager` 与 `IptvManager` 构造函数支持注入 `fetch`（仅测试），请求带 `If-None-Match` / `If-Modified-Since`，304 或 200 同 SHA-256 只更新 `checkedAt`，不解析、不覆盖缓存。`listSources` 输出 `checkedAt`，`stale/ageHours` 按 `checkedAt` 计算；`runEpgRefresh` 与新增 `runIptvRefresh` 都按 `checkedAt`（旧数据回退 `updatedAt`/`lastSync`）排序，6 小时内确认过的不重复拉。`JOBS` 新增 `iptvrefresh`（12 小时、默认开启、一次 5 个），`summarize` 输出「重拉 N 个直播源：变化 X，无变化 Y，失败 Z」。`IptvManager.shrinkGuard` 在旧表 ≥20 条、新表不足 20% 时抛错并保留旧表，错误写 `s.error`；`refresh` 返回 `{...,notModified}`。管理台两个刷新按钮区分「上游没变化，已确认」与真实更新，源行文案改「上次确认」，EPG 面板按 `checkedAt` 显示「刚刚确认 / N 小时前确认」；IPTV 未启用时两个作业返回 `skippedReason`，`summarize` 输出「跳过」，不再记成失败。
- 刷新记录与失败退避（V31）：新增 `src/core/refresh-history.js`，`noteRefresh` 只留最近 3 次（`changed/unchanged/failed` + 线路/频道/节目数），失败按 `retryDelayMs` 做 12h→24h→48h→72h 退避，`refreshSummary` 统一输出 `failCount/nextRetryAt/backoff/history`。`IptvManager` / `EpgManager` 在添加、成功、失败三条路径都写记录；`sourceSummary` / `listSources` 透传。`runIptvRefresh` / `runEpgRefresh` 过滤 `s.backoff` 并返回 `backoff` 计数，`summarize` 在摘要末尾补「退避 N」。管理台两处源行折叠「最近 3 次刷新」，并显示「连败 N 次，X 后再试」；手动「重拉 / 刷新」不受退避限制，成功即清零。
- 节目单源优先级与 tvg-id 自动绑定（V29）：`src/iptv/epg.js` 的 `candidates(name,epgId,tvgId)` 按「手工 epgId / M3U tvgId > 完全同名 > 短名前缀」返回候选并按源顺序排序；`decorate` 改为 `candidates(c.name, c.epgId, c.tvgId)`，`guide` 新增 `tvgId` 参数并返回 `sourceId/sourceName/candidates`。`resolveProgrammes` 每个频道只选「优先级最高且真有节目」的源，不在多源间拼接；源超过 `STALE_AFTER=48h` 时排到新鲜源之后，全部过期才回退旧数据。`listSources` 返回 `priority`，新增 `move(id,'up'|'down')` 持久化数组顺序；`POST /api/v1/iptv/epg/:id` 支持 `action=up/down`。管理台源行加 `↑/↓`，`loadEpg()` 在排序后立即重载频道，节目单弹层显示来源名。真实双源 7841 实测：仅 `tvgId` 命中 EPG A；B 上移后同一频道切 B；B 缺台时回退 A。
- 访问历史：`/api/v1/metrics/access?history=7` 附带近 7 天按天访问量、失败率和 top 源；公开 `/status` 显示 7 天聚合，不展示源 id。
- 源评分：`src/core/source-score.js` 四因子（可用率 0.4 / 延迟 0.25 / 稳定性 0.2 / 新鲜度 0.15）sidecar；`GET /api/v1/metrics/scores?days=7` 只读访问日志 + 最近体检，不触发探活；冷启动给中性 50 分并标 `coldStart`，默认出口排序不变。
- IPTV 订阅健康：`src/iptv/store.js` 的 `sourceHealth()` / `channelHealth()` 从线路探测派生 `healthy / degraded / dead / unknown / disabled`，刷新失败为 `degraded + refresh_failed`；阈值是可用线路 ≥60%，至少 5 条且覆盖 5% 才下结论（不足 5 条则全测），只读不自动停用，`/api/v1/iptv`、`/channels`、`/tv/` 和管理台都能看到。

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
- 源身份：`src/core/identity.js` 生成 `canonicalId`（媒体类型 + 站点路径）并记录 `aliases`；查重按同站/同名并查集聚类，合并仍走 `mergeSources`，只出候选不自动并。
- AI 分类：低置信度（<0.65）只进「待确认分类」，存 `config/ai-classify-pending.json`；`GET /api/v1/ai/classify/pending` 列表，`POST /api/v1/ai/classify/pending/:id`（`action=apply|dismiss`）采用或忽略，确认后按 `groupSource=manual` 落库，不被后续自动分类覆盖。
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

1. `v1.3.2` 已发布；后续修复走新提交 + 新版本标签，不移动已发布标签。
2. 刷新运行态体检，确认 T4 可信源，不沿用交接快照。
3. 需要继续清债时，从 KNOWN-GAPS 里按“建议处理时机”取，不要顺手扩大范围。
