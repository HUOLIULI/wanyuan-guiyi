# 万源归一（WanYuan）

把 Legado 书源 / 漫画源 / 订阅源、TVBox JSON/XML、drpy2/3、Python BaseSpider、采集规则 JSON、猫源和 IPTV 直播源装进同一个 Node 进程，对外只吐一套标准接口，供 DSPlayer、TVBox 或自研前端直接消费。

- 运行环境：Node 20+，无框架、无数据库，只用 `node:http`
- 一个端口：主服务默认 `7788`；增强模块用随机回环端口，统一经 `/m/<id>/` 反代
- 一份源池：导入、启停、分类、体检、凭证都在源池行内完成
- 一个入口制源：贴 TVBox 配置 URL、单站点 `{api}` 或裸 CMS 接口（`?ac=list` 或 `{class,list}` 回包），识别成待确认卡片；确认后才入库
- 两套出口：纯净与圣人严格分开；圣人默认关闭，必须显式打开

第一次用先看 **[使用说明](使用说明.md)**，或启动后打开 `/guide`。

## 信息架构

管理台只有三个一级入口：

| 一级 | 二级 | 负责什么 |
|---|---|---|
| **源池** | 全部源 / 维护 / 影视 / 直播 / 猫源 | 唯一源清单；导入、仓库、体检、修复、分类、查重、启停、凭证、单条详情 |
| **接入** | — | T4 / DSPlayer 主地址、TVBox / Legado 兼容导出、直播频道表、模块入口 |
| **系统** | 模块 / 自动化与更新 | 模块生命周期、定时作业、应用内更新、隔离源放行 |

阅读源、影视源、直播源不再和管理台顶层并列；它们只是源池里的板块与单条详情。

## 启动

```bash
# 源码运行
npm install
cp .env.example .env      # 配端口、token、AI Key（可选）
bash install/start.sh     # 或 npm start
```

绿色包解压即用，不需要 `npm install`：

```bash
unzip wanyuan-<version>-green.zip
cd wanyuan
bash install/install.sh
```

启动后：

- 管理台：`http://127.0.0.1:7788/`
- 音乐 / MV：`http://127.0.0.1:7788/app/`
- 内置说明：`http://127.0.0.1:7788/guide`

运行数据只有两处：`config/` 放源配置、模块状态与频道表，`data/` 放运行缓存与模块数据。升级或换包前备份这两处，绿色包覆盖安装不会动它们；源码仓库也不提交运行态文件。

管理台「自动化与更新」新增「访问配置档」：给每台设备发独立只读订阅令牌（`wy_pf_` 前缀），可限制板块、分类、媒体类型，也可以逐个勾选具体源；还能限定仅可用源和是否含直播；令牌只存 SHA-256，明文只在创建/轮换时返回一次。匿名 `/t4.json`、`/json/all.json` 使用独立的 `wy_pb_` 公共只读令牌，公开配置里不再出现主令牌。配置档令牌只能读 T4、TVBox `/json`、Legado 导出、CMS `/api.php/provide/vod`、单源 API、播放、代理、解析和直播，进不了管理 API，也不能访问成人出口；逐源集合直接按源 id 过滤，query 里的 `sources` 会被服务端删除，不能靠拼参数绕过；轮换后旧令牌立即失效。对外接口为 `GET/POST /api/v1/profiles`、`POST /api/v1/profiles/:id`（`action=update|rotate`）、`DELETE /api/v1/profiles/:id`。

`/t4.json`、`/json` 与 `/export/tvbox.json`、`/export/legado.json` 都带 ETag，壳子带 `If-None-Match` 时返回 304，省流量；导出支持 `?top=N`（1-500），按 `mediaType` 各取前 N 条，T4/TVBox/Legado 同一口径，不传不截断；T4、TVBox `/json` 和单源 `/json/<key>.json` 的 `sites[]` 在体检快照存在时都会附带非标准 `score`（0-100）与 `ms`（最近一次体检延迟），标准壳子忽略、自研壳子可直接用；`/json` 聚合与 `/export/tvbox.json`、`/export/legado.json` 失败时会回退 `config/export-last-good.json` 里的最近可用配置，响应头 `x-wanyuan-cache: hit|miss`、`x-wanyuan-stale: 1`，最多保留 8 份；配置档产物含订阅令牌，只留在内存缓存，不落盘。出口默认按来源限制 600 次/分钟（`server.rateLimitPerMin` 可调，设 0 关闭）。管理台「自动化与更新」底部可直接查看/恢复 `config/backups/` 的配置快照，恢复前会自动保存当前状态；快照覆盖源表、模块、出口开关、体检、源仓库、IPTV、订阅、配置档和自动化配置，源表/仓库/IPTV/订阅/配置档恢复后热重载，模块/出口开关/自动化配置提示重启。`/api/v1/metrics/access?history=7` 会附带近 7 天按天访问量、失败率和被请求最多的源；公开 `/status` 只显示聚合数字。`/api/v1/metrics/scores?days=7&limit=50` 按可用率、延迟、稳定性、新鲜度给出 sidecar 评分；没有体检也没有访问的冷启动源给中性 50 分并显式标记，不改变默认出口排序。

管理台「系统 → 自动化与更新 → 审计记录」把 `config/audit.jsonl` 做成只读视图：按动作、操作者、`ok/failed` 结果、目标/详情关键词筛选，按时间倒序显示操作者与详情，支持分页「再读 200 条」和按当前筛选导出 CSV（最多 5000 条）。筛选在服务端完成，动作与操作者下拉都带计数；「只看 AI」一键切到 `actor=ai`，自动刷新可选 10/30/60 秒并记住偏好，页面隐藏或离开自动化页时暂停。审计只记动作元数据，不写 Key、令牌或凭据。

IPTV 订阅带只读健康状态：`healthy / degraded / dead / unknown / disabled`，按可 HTTP 测速线路的探测结果派生，拉取失败单独标 `refresh_failed`；至少测 5 条且覆盖 5% 才下结论，否则标 `insufficient_samples`。状态只展示，不会自动停用订阅，停用仍由用户显式操作。

管理台可直接预览直播频道最快线路：频道行「预览」打开弹层，HLS 走同源 `/proxy` 代理，页面随包加载 `hls.min.js`（`/admin/hls.min.js`，免 token 静态资源），Safari 走原生 HLS；按速度挑第一条浏览器能解的线路，ffmpeg 协议线路自动跳过；整个频道只有 ffmpeg 时才提示不支持，不会静默失败。关闭弹层即销毁 hls 实例并清空 `video`，不会在后台继续拉流。

直播频道支持拖拽/键盘排序：拖动行首 `⠿` 手柄，或聚焦手柄后按 `↑`/`↓`，即写入手动顺序；置顶频道固定最前、不参与普通拖拽，「恢复自动排序」只清手动顺序，改名/分组/置顶/隐藏都保留。单条和批量编排支持改名、改分组、换台标、置顶、隐藏、恢复默认；频道表勾选后可以批量隐藏/恢复显示、批量改分组、批量置顶/取消置顶、批量恢复默认。批量先校验全部 `key` 再一次性写入，不会半成功；置顶按当前列表顺序编号，恢复默认只清选中频道的覆盖。所有覆盖存 `config/iptv.json` 的 `overrides`，只改展示层，重拉上游不覆盖；频道 `key` 由归一后的台名哈希得到，改展示名不会漂；隐藏频道不进出口 txt/m3u，也不出现在分组清单。

直播节目单（V26）：`src/iptv/epg.js` 独立管理 XMLTV 源，支持 `.xml.gz`、带时区 `YYYYMMDDHHmmss +0000`、缺 stop 补齐、按 now-24h~now+72h 裁剪、单源最多 8 万条，并拒绝 DOCTYPE/ENTITY；源地址存 `config/epg.json`、解析缓存存 `config/epg-cache.json`。频道行显示「正在播 / 下一档」，点开节目单弹层并自动滚到正在播；台名匹配先按 `epgId`，再按归一后完全相等（100 分），前缀只在较短名 ≥5 且含数字/中文时给 80 分，空节目不挂 `epg`。接口为 `GET/POST /api/v1/iptv/epg`、`POST /api/v1/iptv/epg/:id`（`refresh|enabled`）、`DELETE /api/v1/iptv/epg/:id`、`GET /api/v1/iptv/epg/guide?name=&epgId=&at=`；频道列表对当前页 `decorate`，不改写缓存。真实 epg.pw 中国源实测 695 个台 / 32,977 条节目，200 个频道装饰约 88ms。

直播回看与 EPG 绑定透传（V28）：M3U 解析保留 `tvg-id` 与 `catchup / catchup-source / catchup-days / catchup-back / timeshift`，支持 `#EXTM3U` 头写默认值、单条 `#EXTINF` 覆盖；`src/iptv/catchup.js` 只构造能算出来的回看地址（完整模板或 `catchup="append"` 追加 query，`{utc}/{utcstart}/{utcend}/{timestamp}` 等 epoch 秒占位符），遇到 `${offset}` 等播放器私有变量、超天数窗口或残留占位符一律返回空串，不猜「看起来能播」的假链接。store 与 `GET /api/v1/iptv/channels` 透传 `tvgId` 与 `catchup:{type,days,playable}`，导出 `/tv/all.m3u` 写回 `tvg-id/catchup/catchup-days/catchup-source`；新增 `POST /api/v1/iptv/channels/catchup`（`{key,start,end}`）按节目起止生成回看地址。管理台频道行显示「回看 N 天」徽标，节目单里已播节目给「回看」、正在播给「从头看」，不可构造的模板只显示说明并原样导出；从节目单打开的回看播放器压在 EPG 弹层之上，不会被挡住关闭按钮。真实 Wink 源实测 2,991 条频道 / 2,991 条带 catchup / 2,848 条带 tvg-id；7837 实例 CCTV-1 回看地址带 `utc/utcend` 且播放器实际起播（`currentTime>0`），CCTV-2 的 `${offset}` 模板按预期 400。

节目单源优先级与 tvg-id 自动绑定（V29）：频道匹配先用手工 `epgId`，没有就用 M3U 的 `tvg-id`，最后才按台名归一匹配；`tvg-id` 命中时不再要求频道名和 XMLTV 的 `display-name` 一样。多个节目单源按列表顺序定优先级，同一频道只用「排在前、且真有节目」的那一个源，不在两个源之间拼接节目表；前面的源没这个台或节目表超过 48 小时过期时，才回退到后面的新鲜源，全部过期才用旧的。管理台源行加「↑ / ↓」，排序后立即重载频道节目，节目单弹层显示「来源 EPG A」；API 为 `POST /api/v1/iptv/epg/:id {action:"up"|"down"}`，`GET /api/v1/iptv/epg/guide` 新增 `tvgId` 参数。真实双源实例 7841 实测：`测试综合` 频道名对不上、仅靠 `tvgId=545932` 匹配到 EPG A 的「A新闻」；把 EPG B 上移后同一频道立即变「B新闻」，`CCTV-2` 因 B 没有这个台稳定回退 EPG A。

订阅条件下拉与直播源自动重拉（V30）：IPTV 上游与 XMLTV 节目单都带 `If-None-Match` / `If-Modified-Since`，304 或 200 但内容 SHA-256 与上次一致时只更新 `checkedAt`，不重新解析、不覆盖频道；管理台「重拉」「刷新」会明确提示「上游没变化，已确认」。新增 `iptvrefresh` 作业：每 12 小时、默认开启、一次最多 5 个源、按最久未确认排序；上游频道数从 ≥20 条骤减到不足 20% 时拒绝覆盖并保留旧表，错误写在源行，避免错误页把几百个台冲掉。源行与 EPG 面板按 `checkedAt` 显示「刚刚确认 / N 小时前确认」，304 不再被误报成过期；IPTV 未启用时两个作业记「跳过」而不是失败。

刷新记录与失败退避（V31）：每个 IPTV / EPG 源只留最近 3 次刷新结果（更新 / 无变化 / 失败、频道数与节目数），管理台源行折叠显示「最近 3 次刷新」，点开就能看到时间线；连续失败按 12h → 24h → 48h → 72h 退避，源行显示「连败 N 次，X 后再试」，成功一次立即清零。`iptvrefresh` / `epgrefresh` 会跳过退避中的源，并在作业摘要里报「退避 N」，坏上游不再每轮都白等超时。

直播节目单生命周期（V27）：`listSources` 增 `ageHours`/`stale`，启用源无缓存、有 `error` 或超过 48 小时未确认即标 `stale`（停用源不标），`stats` 同步返回 `stale` 计数。自动化新增 `epgrefresh` 作业：每 12 小时、默认开启、一次最多 5 个源、按 `checkedAt`（旧数据回退 `updatedAt`）最旧优先，单源失败保留旧缓存并计入失败；只有无缓存、有 error、距上次刷新 ≥6 小时或已过期才进批次，避免每次重启重复下载 9MB；备份清单纳入 `epg.json`。管理台 EPG 面板从「上游源」移到「频道」子页顶部，改为可折叠 `details`：有健康源时默认收起，无源或有过期源时展开，汇总显示启用数与过期数，源行标注「异常/过期/已入库」与「N 小时前」，并新增「填入公开示例」（只填地址与名称，不自动下载）。真实触发 `POST /api/v1/automation/epgrefresh/run` 耗时 14.3s，`epg.pw 中国` 从 32,977 条刷新到 33,027 条。

## 对外契约

| 契约 | 地址 | 说明 |
|---|---|---|
| 统一 API | `/api/v1/*` | 源、搜索、详情、播放、书架、模块、自动化、AI |
| T4 纯净 | `/t4.json` | DSPlayer / T4 主配置；只出有正向体检证据的源 |
| T4 圣人 | `/t4-adult.json` | 独立频道，默认关闭；必须带 token 且已开频道 |
| TVBox 兼容 | `/api.php`、`/json/pure.json`、`/json/adult.json`、`/json/all.json` | CMS / TVBox / Legado 兼容出口 |
| 标准导出 | `/export/t4.json`、`/export/tvbox.json`、`/export/legado.json` | 裸导出，不强制 token（圣人仍受闸门） |
| 直播 | `/tv/all.txt`、`/tv/all.m3u` | DIYP / Kodi 原始格式，只合并不转码 |
| 解析 | `/parse/<规则名>?url=` | JX 解析规则，兼容 drpy-node |
| 模块 | `/m/<id>/` | 增强模块统一反代入口 |
| 弹幕 | `/danmu` | dandanplay v2 兼容 |
| 音乐 | `/app/#music`、`/m/musicbox/` | 网页入口只走 `/app/#music`；后端只作 provider |

完整字段与示例见 [API 参考](docs/05-API参考.md)、[统一数据协议](docs/03-统一数据协议.md)。

## 管理台深链

以下 hash 是兼容契约，不随导航改版删除：

| 深链 | 落点 |
|---|---|
| `#pool` | 源池 · 全部源 |
| `#sources`、`#sources/list` | 源仓库 / 兼容旧入口 |
| `#repo` | 源仓库 |
| `#ai` | 源池 · 维护 |
| `#tvbox`、`#tvbox/cms`、`#tvbox/cat` | 影视源 / 猫源 |
| `#tv` | 直播 |
| `#api` | 接入 |
| `#modules` | 系统 · 模块 |
| `#auto`、`#update` | 系统 · 自动化与更新 |

`#sources/list` 渲染为 `#sources` 同视图，旧链接不断。

## 支持的源

| engine | 输入 | 主要能力 |
|---|---|---|
| `legado` | Legado 书源 / 漫画源 / 听书源 | 搜索、详情、目录、正文；听书 `music://` |
| `legado-rss` | Legado 订阅源 | 图文 `novel://`，短剧直出 m3u8 |
| `drpy3` / `drpy2` | 影视 JS 源 | 首页、分类、搜索、详情、播放 |
| `tvbox-json` / `tvbox-xml` | TVBox 接口 | 首页、分类、搜索、详情、播放 |
| `json-rule` | 海阔 / 香雅情采集规则 | 列表、详情、直链或页面嗅探 |
| `tvbox-py` | Python / hipy BaseSpider | 首页、分类、搜索、详情、播放 |
| `iptv` | DIYP txt / m3u | 只合并、测速、排序，原样直出 |

详细字段、限制与写源形态见 [架构设计](docs/02-架构设计.md) 与 [听书源配置](docs/09-听书源配置.md)。

## 模块

内置模块都在 `src/modules/`，通用 Node 项目可丢进 `apps/local/<项目名>/`。模块只做两件事：产源进源池，或带自己的 `/m/<id>/` 前端。端口、进程、健康检查、反代、卸载清源只有 `src/kernel/*` 一份实现。

```bash
node src/index.js module ls
node src/index.js module disable <id>
node src/index.js module uninstall <id>
node src/index.js module install <id>
```

## 质量门

数字只能由 `npm run metrics:refresh` 刷新，`npm run ui` 会检查三份文档的标记段，手改即红。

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

```bash
npm test                  # 全量回归
npm run lint              # 语法 + 分片拼接
npm run arch              # 依赖方向 + 本地引用存在性 + 模块清单
npm run ui                # 页面 id / 接口调用 / 功能主表 / 文档数字
npm run smoke             # 运行态冒烟，需要已启动的实例
npm run metrics:refresh   # 重跑全部门禁，刷新 metrics.json 与三份文档数字段
```

`check-arch` 还把 `repo → ai` 的反向边锁在 2 条（`repo/manager` 诊断/归因）；新增即红。所有相对 `import` / `require`（含动态 import）的目标文件必须真实存在，缺失即红；测试夹具/注释里的字符串不算引用。裁决与理由见 [KNOWN-GAPS](KNOWN-GAPS.md)。

## 目录

| 路径 | 作用 |
|---|---|
| `src/core/` | 源模型、分类、质量判定、去重、凭证、状态模型 |
| `src/kernel/` | 模块宿主、端口分配、健康检查、反代、启停/卸载 |
| `src/server/` | HTTP 路由、管理台、`/app/`、源池读模型 |
| `src/adapters/` | legado / tvbox / drpy / python / json-rule / catvod |
| `src/modules/` | 内置模块与套件清单 |
| `apps/` | 通用 Node 项目托管声明 |
| `config/` | 配置样例与字典；运行态文件不进 Git |
| `test/` | 回归用例；绿色包不带 |
| `scripts/` | lint / ui / arch / metrics / smoke / 打包 |
| `docs/` | 深入文档 |

## 债务与交接

- 已知架构债、暂不修项、每项的证据与处理时机：[KNOWN-GAPS.md](KNOWN-GAPS.md)
- AI / 工程师接手说明：[HANDOFF.md](HANDOFF.md)
- 变更记录：[CHANGELOG.md](CHANGELOG.md)
