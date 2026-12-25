## 1.3.2（2026-12-25）

本轮是 1.3.0 之后的连续验证与修复收敛（V32–V59 四轮），能力与修复一并入库。

### 巡检与告警

- 巡检分母修正：优先复检批不再游离在进度之外，`total / ok / dead` 覆盖全部源并新增 `priorityTotal`；进度到 100% 时数字对得上。
- 失败名单不再被截断：`lastFailedIds` 去掉 `slice(-500)`，500+ 源场景下重启前后失败集合完全一致（基线可复现）。
- 批量失效比例告警：按阈值触发一条聚合告警，不再「一源一告警」刷屏；凭据类失效（401/403/429）走短退避，404/410 不退避，其余 4xx 不重试。
- 告警可观测：状态接口暴露 `lastAlertAt`，冷却窗口生效时可判断「为什么没发第二条」。
- 复检排除名单生效：`exclude` 从调用方一路传到巡检主循环，源池与源仓库的「排除后测试」行为一致。

### 源池 / 源仓库 / 接入

- 测试结论统一：源池「测一下」与源仓库共用同一套判定谓词，好源不再被报成坏源。
- 批量动作逐条回执：停用 / 启用 / 改分类返回「成功 N / 失败 M」与失败原因，不用选中数冒充成功数。
- 状态模型统一：源启停、模块启停、自动化开关统一为 `{enabled, reason, by, at}`，手动停用、按体检停用、巡检隔离、保护放行可区分。
- 单源出口归因修复：`/t4/<token>/<key>` 的访问日志能正确落 `source`，`normalizeAccessPath` 折叠该形态；聚合出口保持无归因。
- 订阅与导入修复：订阅新建不丢 `enabled`；导入器透传 `allowPrivate`；导出不再用 0 条覆盖非空 last-good。
- 质量统计修复：`stats().qualityReview` 不再恒为 0，回填指纹并计入 staging。

### 媒体链路

- HLS 代理三模式固化：`m=rewrite` 只改子清单、`m=full` 全量代理且分片缓存仅 full 生效；修掉改写清单仍透传旧 `Content-Length` 导致播放器截断的问题。
- EPG 真实 XMLTV：解析 ISO8601 时间、透传上游状态码、支持 `allowPrivate`；节目单回看（catchup）补齐。
- `allowPrivate` 正规装配：IPTV 存储层收参、仅显式 `true` 透传、EPG 继承，默认仍拦 127.0.0.1 等内网目标。
- 电台独立板块与存储；音乐开放 API 与合法音源兜底（加密容器只识别并换源，不做解密）。
- 频道名模糊去重；`/tv` 分支透传上游响应头并带 `x-wanyuan-hls-mode`。
- Python 适配器缓存目录隔离，避免解析缓存污染绿色包。

### 数据与 AI

- 新增源趋势、源预测、双阶段测速、多线路择优、抖动与指纹等数据链模块，趋势页与修源历史页接入。
- Catvod 宿主级修源、AI 修源会话历史、停用原因解释、猫源信任度与待办队列。
- 功能主表补登 `source.catvod.repair`，架构门禁锁定反向依赖不再增长。

### 体验与部署

- PWA：manifest / service worker / 安装引导；390px 移动仿真下页签补到 40×40 触控尺寸，`.rail` 适配 `safe-area-inset-top`，无横向溢出。
- 新增种子清单、跨档共享、多出口 profile、限流、状态页、备份与恢复、访问日志。
- 安装路径：首跑自动生成随机口令；依赖安装改按 `.package-lock.json` 判定，失败残留不再让后续安装被永久跳过；crontab 自启用 marker + 精确路径去重。
- 文档：API 参考补 §15/§16/§17；README / HANDOFF / 使用说明 门禁数字统一由 `scripts/collect-metrics.mjs` 刷新。

## 1.3.0（2026-12-23）

- 管理台收口为三个一级入口：**源池 / 接入 / 系统**。源池二级为 全部源 / 维护 / 影视 / 直播 / 猫源；阅读源、影视源、直播源不再和顶层并列。旧深链 `#repo`、`#sources`、`#sources/list`、`#tvbox/*`、`#tv`、`#modules`、`#auto`、`#update` 继续可用。
- 源池「测一下」不再把好源报成坏源：测试结论统一到同一套判定，源池与源仓库行为一致；单源测试响应补顶层 `ok`，旧字段保持不变。
- 批量操作不再吞失败：停用 / 启用 / 改分类等批量动作逐条返回结果，界面显示「成功 N / 失败 M」并给出失败原因，不再用选中数冒充成功数。
- 停用原因可见：源的启停记录统一带 `reason / by / at`，手动停用、按体检停用、巡检隔离、保护放行能区分；旧数据无需迁移即可读，升级不会重写现有源文件。
- 按体检启用后巡检名单同步下降；自动隔离源有独立清单，可在「系统 / 自动化与更新」放行。
- 巡检支持原生干跑：只给结论，不开源、不动名单、不清连败、不自愈、不删源。
- 模块回收站补「重装」入口：卸载后的模块可在模块页直接装回，源随模块回到源池。
- 直播零源时给出可见的新增 / 订阅入口，不再只能走指令台；影视导入会去重，候选入库有徽标，源池行内可直接删除与改频道。
- AI 造源 / 修源与源仓库诊断的依赖关系正式记档，不重构；架构门禁锁定反向依赖不再增加。
- 文档新增门禁数字单一事实源：README、HANDOFF、使用说明里的门禁数字统一由脚本刷新，手改会被门禁拦下。

## 1.2.2（2026-12-22）

- 新增「多聚三合一」模块 `duoju`：把多聚短剧、多聚阅听、MusicK 三套 Go 项目收敛为一个后端进程。MusicK 的 146 条路由严格包含另外两套的 129 条，因此只保留 MusicK 作为唯一后端，三套前端按 `/drama/`、`/read/`、`/music/` 挂载；`/` 是赛博霓虹三合一入口。前端写死的 `location.origin` 在构建期由 `scripts/patch-duoju-web.mjs` 改成带 `/m/duoju` 前缀的基址，桥接后 API 不再打回主站根路径；x64 / arm64 由 `scripts/build-duoju.sh` 一次构建。
- 新增 `duoju` CMS 适配层 `src/server/routes/duoju.js`：影院 `/api/cinema/*`、剧场 `/api/theatre/*` 翻译成 `ac=list/detail`，向总源池注入「多聚影院」「多聚剧场」两条 T4 源。列表分页使用上游 `total/pagecount`，12 秒缓存按请求基址隔离；详情没有分集时不再伪造「正片」，避免壳子点开必 404。`normalizeManifest` / `syncServiceSources` / T4 能力判定补上 `searchable` 透传，实测多聚影院 `searchable=0`、多聚剧场 `searchable=1`。
- 新增 `pikpak` 应用：把上游 Python `t4api.py` 移植成 Node 标准库服务，保留苹果 CMS/T4 的 list/detail/search、`/tvbox`、`/go` 跳转和 `/refresh`；4217 条数据随包，启动只读本地、不联网，搜索串与分类计数预计算，`byId` 用 Map 做 O(1)。播放地址是 PikPak 分享页而不是 m3u8/mp4 直链，源声明按网页/客户端处理；页面链接改为同源 `/m/pikpak/...` 前缀，HTML 转义补单引号，缓存损坏自动回退内置数据。
- 成人闸门补 P0：`host.syncChannels` 只认专门的 `adult` 模块，不再让 PikPak 这类 `channel=adult` 业务模块抢到「圣人模块」身份；闸门关闭时 `/m/pikpak/`、`/t4-adult.json` 与成人模块 WebSocket 统一 403 `ADULT_CLOSED`。`build-portable.sh` / `build-plugin.sh` 读取 `autostart:false` 与 `channel:adult`，出厂一律关闭 PikPak，不再绕过清单首启。
- 合并聚多多重叠并提取长尾接口：`jdd` 的「聚多多短剧 / 七猫 / 百度 / 西饭」4 条 T4 源全部是 duoju 剧场 13 个平台的子集，已摘除；新增一条 `聚多多·长尾` T4 源，只收多聚没有、且实测列表/详情/播放都通的橙果、星星、薏米三个平台（`/jdd/cms?multi=1`，3 个 class）。另外修复长尾平台默认分类被硬传 `all` 导致 25 个平台空列表的问题；其余平台仍保留在 `/m/jdd/` 网页，JDD 默认启动以承载该源。实测 `/t4.json` 306 条，`聚多多·长尾` 在列；橙果/星星返回 HLS、薏米返回 MP4。
- 修复首装不出源：模块源在运行时才由 `app.json` 登记，旧打包只按 `repo.json` 过滤 `health.json`，会把多聚/PikPak 的体检证据丢掉。`build-portable.sh` / `build-plugin.sh` 改为保留模块源健康行；绿色包首装 `/t4.json` 实测 306 条，多聚影院/剧场与聚多多长尾在列；开启成人后 `/t4-adult.json` 3 条，PikPak 在列。
- 回归：`npm test` 338/338；`npm run lint` 275 个文件；`npm run arch` 375 条跨层 import / 11 个模块；`npm run ui` 340 个 id / 301 处引用 / 111 条接口对 183 条路由。新增 `test/duoju-cms.test.js`（分页、无分集、searchable）与 `test/pikpak-t4.test.js`（列表/详情/搜索/302/TVBox/页面转义）。绿色包 `/t4.json` 306 条，聚多多长尾 3 类。

- 应用内更新支持同版本覆盖发布：包内新增 `build-info.json`（`version` + `builtAt`），更新器以构建时间/安装时间为本地基线，对比 Release 资产 `updated_at`；同版本但远端资产晚于本地 10 分钟以上时显示「可覆盖更新」，允许下载、校验、替换并重启，版本号不变也能更新。GitHub API 限流走公开资产页时同步解析 `relative-time` 时间。补充同版本可覆盖、宽限期、重启后基线推进等 4 条用例；`npm test` 333/333。
- 管理台「自动化」「更新」合并为「系统 / 自动化与更新」：定时作业、应用内更新、更新策略与内置音乐音源同页；旧深链 `#update` 仍落到合并页。
- 造源类型统一为 T4 出口：管理台提供 **T4 / JavaScript（drpy3）**、**T4 / JSON（采集规则）**、**T4 / Python（BaseSpider）**；新增 Python 造源器与 `site-sample` 共用站点样本采集，三种类型都真实跑 search→detail，JS / Python 再验 play 后才入库。管理台默认 `drpy3`；API 不传 `engine` 时仍保留 `legado` 兼容默认。
- 新增 `test/ai-py-maker.test.js`：用本地站点和 mock 模型真实跑 Python 源的搜索、详情、播放；`npm test` 329/329。

- 维护板块内置 `drpy-node-coder` 造源技能：把技能 `SKILL.md` 与 22 篇参考复制进 `src/ai/builtin-skills/drpy-node-coder/`，新增 `PROMPT.md` 运行提示和 `BuiltinSkills` 加载器；造源、采集规则 JSON、AI 修源三条链路都注入同一套硬约束。新增 drpy3 造源器：先抓真实首页/搜索/详情，再让模型产出 ESM，最后用真实适配器跑 search→detail→play，L3 通过才入库，最多两轮并带失败原因重试。管理台造源下拉默认 drpy3，新增「采集规则 JSON」「Legado 书源」，模型与技能区显示内置技能版本、参考篇数、体积和 sha；新增 `GET /api/v1/ai/builtin-skills` 与 `/:id`。新增 2 条用例（内置加载、本地站点 drpy3 真实 L3），`npm test` 328/328。

- 前端 UI 内容补全与命名收口：`/app/` 顶部/底部导航的「音乐」统一为「听歌」；音乐首页板块改为「精选歌单 / 曲库歌手 / 按风格听」，快捷卡改为「搜索歌曲」。「我的」页新增可用源、模块运行、最近播放三格概览，可用源取源池 `trusted`（T4 出源口径），模块启动期自动补刷；新增最近播放列表，支持单条续播与「查看全部」，操作卡改为三列。MV 页在分类与网格之间新增 `#mvMeta`，显示已加载数量、自动加载状态和当前搜索词，并用 `IntersectionObserver` 兜底 `.mv-page` 滚动触发下一页。修复上游 `R&#38;B` / `R&amp;B` 这类 HTML 实体重复转义，避免风格标签显示成源码。新增前端契约用例 1 条，`npm test` 322/322。
- 管理台继续模块化：`admin/style.css` 从 4993 行拆成 `admin/styles/*.css` 10 个分片（基础 / 源列表 / 源池 / 主题 / 玻璃 / 驾驶舱 / 控制台 / 手机 / 覆盖补丁 / 模块接口），`admin.js` 的 `readStyle()` 每次渲染按文件名排序拼接；实测管理台内联样式与拆分前 SHA256 完全一致。源池脚本 `25-pool.js` 1301 行拆成 4 片（状态筛选 / KPI 列表 / 详情登录 / 批量动作），拼接结果逐字节一致，闭包和 `poolState` 不变。模块页 `95-modules.js` 739 行再拆成 4 片（状态与聚合 / 启停、上游、导入 / 模块卡片 / 渲染与轮询），最大 274 行，启停、上游检查、导入和抖音登录逻辑保持原闭包。体检主流程 `src/server/health.js` 从 1413 行降到 1234 行，搜索证据、搜索判定和实测探针抽到 `src/server/health/search.js`（189 行），主文件保留同名再导出，路由与 T4 闸门调用方不变。单源诊断再从主流程抽到 `src/server/health/diag.js`（146 行），`withTimeout` 抽到 `src/server/health/common.js`（13 行）；`health.js` 降到 1086 行，`/diag` 路由与 `diagSource` 导出保持不变。Legado 适配器把纯规则辅助抽到 `src/adapters/legado/helpers.js`（174 行），`index.js` 从 1003 行降到 857 行，URL 模板、分页地址、链接选项和听书音频提取与适配器请求/组装解耦，公开函数仍由原文件再导出。
- 前端源码模块化：音乐前端从单个 2174 行 `web/app.js` 拆成 `web/app/*.js` 10 个板块分片（内核 / 音乐基础 / 首页 / 榜单搜索 / 播放器 / 歌词 / 播放控制 / MV / 我的 / 启动接线），样式从 2471 行 `app.css` 拆成 `web/styles/*.css` 6 个级联分片。`web.js` 启动时按文件名排序拼成原来的 `/app/app.js`、`/app/app.css`，实测服务端输出与拆分前 SHA256 完全一致，浏览器和 DSPlayer 壳子无感；`npm run lint` 新增按目录拼接后语法检查，避免分片单独合法、拼起来漏括号。
- 前端 UI 收口与冲突修复：直接打开 `#mv` / `#mine` 也会探测音乐后端，顶部不再显示「未连接」；手机 MV 播放器改为沉浸式全屏，关闭后恢复底栏与页面滚动；全屏播放器补到屏幕底部，底栏让位后不再漏出下层歌单；收起全屏时同步收起歌词，mini 播放器不会被歌词面板撑高；歌词在播放时预取，面板打开即显示，失败时提供「重试」，并改为填充剩余空间、内部滚动；源名/专辑占位「暂无」不再出现在列表与播放器；手机换源弹层与播放器留出安全间距；补上歌词/音源/收藏按钮的激活态。
- 应用内更新加入下载线路加速：内置 GitHub 直连与 `gh-proxy.com`、`gh-proxy.org`、`ghfast.top`、`ghproxy.net`、`gh.llkk.cc`，下载前用 512 KB Range 请求测真实吞吐，自动选最快线路；线路失败、截断或大小不符时自动换下一条。GitHub Token 只发给 GitHub，第三方镜像不带凭证；下载后仍强制校验 SHA256。管理台进度会显示当前线路与测速速度。GitHub API 限流时从公开 Release 资产页补回官方 SHA256，不再出现「能检查、不能安装」。

## 1.2.1（2026-12-21）

- 前端收口成三个板块：`音乐 / MV / 我的`；阅读前端已下线，书/漫/听书走 T4 / Legado。桌面保留顶部页签，手机隐藏顶部页签、显示固定底部导航，播放器浮在导航之上。新增「我的」页：音乐收藏、源池管理台、服务状态。
- 音乐 26 个公开榜单不再平铺：按「热歌 6 / 新歌 4 / 风格 9 / 地区 6 / 喜爱」收成 5 个一级入口，组内再出二级 chip。修复点一级组时二级 chip 不重建、数量停在上一组 6 个的问题；实测切组后 6/4/9/6/0 与组内榜单一致。
- 新增 MV 放映室并升级为多源完整 MV：网易云 `type=1004` + `mv/detail` 取 240/480/720/1080 完整 MP4；B站搜索 HTML 卡片 + `view` + `playurl?qn=80&fnval=1` 取完整 MP4（匿名可能 360P，登录态可到 720P/1080P）；iTunes 官方 30 秒试看只做兜底。搜索结果加相关性排序与歌手收口，过滤访谈/现场/翻唱/教学/混剪；B站标题能拆出「歌名 + 歌手」。代理按目标域名补 B站 UA/Referer、网易云 Referer，两源 Range 实测均 `206`。前端卡片标「完整/试看」，完整源先调 `/api/v1/music/mv/play` 现取播放地址。
- 修复「我的」页版本占位：`web.js` 从 `replace` 改为 `replaceAll`，`mineVer` 正常显示 `v1.2.0`；修复「我的」卡片三列 grid 把小字挤到下一行的布局问题。
- 新增 `docs/20-前端三板块与MV.md`，同步 `使用说明.md` 的三板块、榜单聚合与 MV 边界；`docs/05-API参考.md` 补 MV 接口。

- 修复短剧兜底搜索的未捕获拒绝：首选源先返回时，其余并行任务的 `empty` 不再冒成 `unhandledRejection`；兜底结果和风控提示不变。
- 磁力链接补齐出口透传：`drpy` / `TVBox` / 影视规则 / 猫源不再把 `magnet:` 当相对地址或 HTTP 播放页；T4 `playResponse` 原样返回磁力地址并带 `protocol=magnet`，详情线路不包装成自循环 play 端点。服务端能力边界明确：不下载 BT、不转码，体检标 `needs-client`，源池/T4 不再把“需要客户端”误判成坏源；播放深检也不会对磁力发 HTTP 请求。新增 `play-probe`、猫源地址和 T4 契约用例。
- 源登录入口补全：源池行对 `auth` 失败或存在源站登录页的源显示「登录」；登录弹层新增「打开源站登录页」，只接受 http(s)，Legado 的 JS `loginUrl` 不会被当链接执行。凭证接口同步返回 `loginPage`，保存 Cookie / 请求头后仍按引擎能力生效；不支持请求头凭证的引擎不伪造登录能力。
- 播放深检补齐真实证据：全量 154 条源、低并发（2）跑完，`playSummary={tested:127, ok:83, parse:7, fail:32, unprobed:5}`（探针自身 fail 37 含 5 条未取样仍保留旧证据，汇总把它们单列 unprobed，符合口径不再算坏源）；可播从上一轮 61 提升到 83，`unsupported` 14→1、`no-target` 13→9。体检样本会剔除「全部/最新/推荐榜/真人剧-推荐榜」这类导航/榜单目录，首页没有影片时按 分类第一页 → 搜索 兜底，不再拿目录当影片；猫源画质列表（`1080P,http://...`）只取第一条真实地址；DASH 清单归 `needs-parse`；播放失败优先报真实原因（缺夸克/移动云盘/站源账号），不再一律伪装成「不支持 content」。仍未通过的主要是凭证、网盘地址、上游限流/加密，已逐条标注，不冒充已修复。
- 抖音风控不再只靠短剧兜底掩盖：新增 `riskKindOf` 区分 `verify_check` 与登录态失效，`/hg/risk` 暴露 `{active,verify,kind,until,count,message,fallback}`；搜索串行化（900ms + 抖动）并做指数退避（180s 起、最多 1800s），冷却期先缓存、无缓存再走星芽→小猫→久久；退避状态落盘 `config/hongguo-risk.json`，重启后仍生效，避免第一条搜索又去撞风控；扫码登录成功会清掉冷却和缓存。
- 猫源搜索能力按真实证据出配置：深度体检首页只有分类时，先取分类第一页的片名当搜索样本，把 `search/searchTried/searchError` 落库；129 条猫源实跑：71 条能搜、21 条 0 条、35 条没有可搜样本、2 条超时；进入纯净出口的 114 条里有 60 条保留搜索、54 条收起搜索入口。T4/TVBox 对「实测 0 条 / 没有样本」的猫源只把 `searchable` 关掉，首页和分类仍保留；T4 总数 322→307 是 15 条猫源深检明确不可用后被可信闸门排除。浅检/复检不再覆盖深检搜索证据，避免点一次「测一下」又把 `searchable` 弹回 1；搜索实测也支持猫源用分类样本，不再误报「没有搜索能力」。
- 抖音搜索被 `verify_check` 风控时，短剧网关自动走「星芽 → 小猫 → 久久」多源兜底：结果 ID 带 `fb:<源key>:` 前缀，详情按 key 回到对应 T4 源（旧 `xy:` 继续兼容）；兜底并发请求并给星芽 1.2 秒优先窗口，窗口内用星芽、超时才让更快的源接管，既不打乱首选源也不被慢源拖死；风控冷却期内也先兜底、不再直接返回空列表。实测 `闪婚` 风控时返回 20 条，`fb:90201a70:927` 详情返回 31 集且播放代理可用；单测覆盖星芽空结果时自动跳到小猫。
- 修复短剧兜底调用 T4 的参数形态：`handleT4` 按 `params.wd/ids` 读取普通对象，之前传 `URLSearchParams` 会静默走到首页分支，表现为“兜底源明明能搜、兜底结果却是 0”。
- 抖音扫码登录补上「身份验证」分支：登录页会话延长到 10 分钟，扫码后若抖音要求刷脸，管理台自动把登录码换成 `verifyQr` 刷脸码，验证完成后再导入 `sessionid`；真实扫码已验证 `/v1/auth/status` 返回 `signedIn=true`，首轮搜索从 0 恢复。云主机 IP 连续搜索仍会触发抖音 `verify_check` 风控（提示「抖音触发风控验证」），这不是登录失效，后续需要代理、搜索退避或换无登录源兜底。
- 短剧网关增加「抖音登录」：管理台模块卡片直接出官方二维码，扫码后从本机 Chromium 读取 `sessionid` 并自动调用网关导入，搜索缓存同步失效；没 Chromium 的设备自动退到手动粘贴 Cookie/cURL。
- 增强模块按用途逻辑归组：聚多多/红果进「短剧增强」，LX/多平台音乐进「音乐增强」，弹幕进「播放增强」。只合并页面层级，底层进程、上游仓库和启停仍各自独立，避免为了少几张卡牺牲可更新性。
- 源池行透出来源身份：`module/moduleName/moduleStatus/moduleOnline/pack/packName/provider`，管理台可按「聚多多 / 红果 / 源包」搜索并在行内看到来源标签；子服务停了但源还在时标「未运行」，不再看起来像一条正常散源。
- 源包导入的条目也能识别 `packs-cn` 与具体包名，手动导入仍显示「手动导入」；源本身不改归属，纯净/圣人出口照旧按频道分流。
- T4/TVBox 出口按同一份模块状态过滤：子服务停了、源记录还在时，不再把 `/m/<id>/` 的死地址导给壳子；直接猜 key 请求单源也返回 503，而不是让壳子黑屏。
- `npm test` 295/295；`npm run lint` 249 个文件；`npm run arch` 338 条跨层 import / 9 模块；`npm run ui` 326 个 id / 292 处引用 / 106 条接口对 175 条路由。

- 阅读详情主按钮支持续读：本地/服务端书架有记录时显示「继续第 N 章」，不再每次都从第 1 章开始；目录增加章节名搜索，几百章的书不用一直滚。
- 书源首页不再伪造「下一页」：`/home` 没有 page 参数，首页超过 12 条后以前点下一页仍请求同一页并重复；现在只有分类页才按 `page/pageCount` 翻页。
- 音乐搜索改为追加式列表：多平台结果超过首批 50 首时显示「加载更多」，滚动到音乐列表底部也会自动追加；新结果直接接在列表末尾，不再跳到单独一页或把已加载结果藏起来，并保持当前播放曲目索引。
- 音乐「我的喜爱」增加本机收藏兜底：同步曲库离线或没有 love 歌单时，仍可从榜单入口打开本机收藏并播放。
- 阅读发现页支持自动翻页：`/api/v1/discover` 增加 `page` 参数，前端滚到接近底部自动加载下一页，合并时按书名+作者去重；首屏只请求一次，后续页复用服务端聚合缓存。
- Legado `searchUrl` 支持 `url,{"method":"POST","body":"...","headers":{...}}` 请求选项：适配器按 POST 发送并编码请求体，不再把选项当成路径、也不再把 POST 搜索误发成 GET；URL 编码的选项也兼容。
- AI 诊断/修源使用同一套请求解析：搜索体检会按源的 POST 方法、请求体和请求头发请求，POST 搜索源不再被误判成“搜索 0 条”。
- `searchUrl` 声明 `charset:gbk` 时，关键词按 GBK 百分比编码后再发 URL/请求体，不再把 UTF-8 参数发给老站点。
- 搜索入口迁移和 AI 造源探测现在也支持 POST：首页表单是 POST 时，会带 `body` 真发一次；造源验证不再只 GET。
- 搜索 0 条现在会落成 `search` 软失败：源池/体检报告/修复分组都能看到，不再因为 `ok=true` 被静默跳过；带验证码/人机验证证据的归到 `site`（站点限制），自动修复不适用。
- Legado POST 搜索遇到旧域名 301/302/307/308 时，按原请求体重发一次，不再被 HttpClient 的浏览器语义改成 GET；实测猫扑旧域名 301 到新域名后搜索从 0 条恢复到 30 条。
- 修复音乐前端歌词不显示：musicbox 曲目 id 是 `box_<平台>_<原始ID>`，歌词接口误把整串发给上游，导致查不到歌词；前端改用 `boxId` 原始 ID，后端 `/lyric` 参数实测正确。
- 再抽样 11 个 POST 搜索源：PO18/得奇/森煌/百度/福书/篱笆/顶点 7 个能搜到（20/55/138/50/10/20/1380 条）；猫扑按 301 保留请求体后 30 条，御书屋修封面 JS 变量后 77 条（「剑来」3 条），万书网换 `index.php?m=search&keyword={{key}}` 后 5 条；哔哩轻小说仍是站点图片验证码，0 条按 `site` 站点限制报出。
- 真实复测：`百度小说网` 搜索从 0 条恢复到 50 条（312 章、正文 13,314 字，状态 slow）；`福书网` 搜索 10 条（86 章、正文 4,117 字，状态 alive）。两条都不是源坏，是 POST 搜索被误发成 GET；`fixSource` 现在返回“源当前可用，无需修复”。
- 目录解析与造源结构分析过滤 `javascript:` / `#` / `void(...)` 伪链接，并优先取 `data-href` / `data-url`；导航项不再被当成章节地址，也不再让 `analyzeToc` 选中“假目录”。
- 搜索模板统一兼容 Legado 单花括号 `{key}/{wd}/{word}`、`{page}` 与双花括号；造源、体检、修源共用 `fillSearchTemplate`，不再出现「模板没替换、请求原样带 `{key}`」的假失败。
- 修源遇到原搜索地址 404/410 时，先用首页 `<form>` 与常见路径探测新入口；只有新入口真能解析出列表才改判 `source`，并把新 `searchUrl` 覆盖回规则，避免把已迁移的站点直接判死。
- 线上抽样 5 条搜索坏源（dryRun）：`88小说网`、`txt520小说网`、`万书网` 规则修复成功，搜索分别 4/2/45 条；`百度小说网`、`福书网` 复测确认源本身可用，根因是 POST 搜索被误发成 GET，修复后搜索 50/10 条。准确说 5/5 都能搜到，3 条需要改规则，2 条只需要修适配器；不把适配器问题算成源坏。
- `npm test` 291/291；`npm run lint` 247 个文件；`npm run arch` 335 条跨层 import / 9 模块；`npm run ui` 326 个 id / 292 处引用 / 106 条接口对 175 条路由。
- `json-rule` 支持海阔 `scope&&selector,索引&&Text` 选择器（如 `.module-info-content&&.module-info-item,3&&Text`），详情的主演/年代/地区不再错位。
- 详情补 `简介 / 年份 / 地区 / 演员 / 影片类型` 元数据；对切片式 `proj_*` 字段保留字符串兜底。
- `请求头` 支持裸 `MOBILE_UA` / `PC_UA`，修复英文 `Headers` 被二次拼成 `User-Agent$User-Agent$...`。
- 分类/搜索/选集统一支持链接前前缀、后缀；协议相对链接 `//host` 不再被前缀拼坏。
- 详情元数据增加「年代 / 地区 / 主演 / 类型 / 简介」标签兜底，支持「年 代 / 产 地 / 类 别 / 简 介」这类带空格、无冒号的页面写法，并补 `影片年代 / 影片地区` 与 `h1` 标题兜底；年份只认四位数字。
- 分类/搜索按页模板给出 `pageCount`，壳子可以继续翻页；没有页模板的源仍只返回当前页，避免无限翻页。
- `播放请求头` 真正应用到播放结果；中文规则补齐 `分类起始页码`、`是否开启获取首页数据`、`筛选*名称/替换词`、`POST请求数据` 映射。
- 分类/搜索返回 `rawLen` 与最终请求地址，体检能区分「空页」和「规则没解析出来」。
- 新增索引选择器、请求头、链接前后缀、详情标签、分页、注册表展开用例。
- AI 修源接入 `json-rule`：模型补丁与原规则合并后，必须用 `probeEntry` 真跑；列表恢复且原失败在详情/播放时对应能力也恢复，才写回注册表。真实调用模型验收：把 `旺旺影视` 的 `数组` 改成 `zzz&&yyy` 后，1 轮修回 `<li&&</li>`，首页从 0 条恢复到 72 条。
- AI 修源现在同时带首页、搜索页、详情页 HTML 样本，修搜索/选集不再只看首页猜选择器；详情/播放验收不通过会继续下一轮，不拿“模型说修好了”当结果。
- 修复探活把 `json-rule` 误判为“缺少详情地址”：详情同时传 `id` 和 `url`，分类同时传 `id` 和 `classId`。
- 探活增加 `searchCount`：搜索词没结果时，用首页真实标题回搜一次，区分“搜索坏了”和“这个词本来没结果”。
- 搜索接口被站点拦截/临时 5xx 时不再直接把源判死：记录 `searchError` 后继续试首页，首页可用则保留为可用源。
- 管理台「AI 造源」增加类型选择：Legado 书源 / 采集规则 JSON；选规则 JSON 时会抓真实首页、详情页和搜索页交给模型，产出的规则必须真跑出列表（影视还要求详情有线路/选集）才入库。真实调用模型实测：`旺旺影视` 1 轮生成成功，首页 12 条、搜索回搜 12 条、详情 2 条线路且 `playUrl` 非空。
- 体检归因新增「站内搜索失效」：搜索接口报错，或首页有内容但用首页真实标题回搜仍 0 条时，`classifyFailure` 归为 `search`，进入 AI 修复队列；修完必须真的搜出结果（`searchCount>0`）才算通过。
- 本地真实 E2E 验证搜索修源：把采集规则的 `搜索数组` 故意改成空选择器后，模型 1 轮改回 `<li&&</li>`，修复后搜索 2 条、详情 1 条线路。
- 管理台「批量修」增加「深检详情/播放」开关，需要更严格验收时不必再改请求体。
- 管理台「批量修」不再只统计 Legado：显式纳入 `json-rule`，后端按可修类型扫描，规则源终于能从界面进修复队列。
- 统一「可修引擎」判断：体检计划入队、持久队列消费、批量修复三处共用 `isRepairable`，规则源不再在队列里被当作“只支持 Legado”跳过。
- 播放页 `跳转播放链接` 现在先按 `播放二次截取` 缩范围，再解析相对地址；直链按媒体后缀判 `parse=0`，页面地址判 `parse=1`，避免把播放页误当直链。
- 新增 JSON 搜索模式：`搜索截取模式=0`（或响应直接是 JSON）时，按 `搜索数组/搜索标题/搜索链接/搜索图片/搜索副标题` 读取 `list`，不再把接口响应当 HTML。
- 新增播放截取/相对跳转、JSON 搜索、搜索失效归因单测；`npm test` 281/281。

## v1.2.0

这一版补齐影视源里最后一类常见方言：海阔视界 / 香雅情一脉的「采集规则 JSON」。

### 新增 `json-rule` 引擎
- 中文切片规则：`站名/主页url/数组/标题/链接/播放数组/播放列表`，支持 `A&&B` 切片、`*` 通配、`[替换:]` / `[不包含:]`、`{cateId}` / `{catePg}` / `{wd}` 等模板。
- 海阔英文 jsoup：`title/class_url/cat_arr_rule/sea_*/tab_*/epi_*`，CSS 选择器执行 `selector&&attr`，兼容 `SHeaders` 的 `#` 分组、`[firstPage=...]` 与 `Coding_format=gb2312`。
- 海阔中文 jsoup：`规则名/分类链接/首页列表数组规则/分类列表数组规则/线路列表数组规则`，首页容器与片单分开取，线路与播放列表按序号配对，支持 `Text` 取当前节点文本。
- 首页无卡片时自动退回第一个分类；首页关闭（`首页=0`）时只返回分类不抓页面。
- 播放支持规则直链、`跳转播放链接`、页面嗅探；搜索支持 GET/POST、`;post` 标记与请求体模板。

### 导入链路
- 本地文件、远程地址、源仓库、CLI 全部改用宽松 JSON：容忍 `//` / `/* */` 注释、尾逗号、BOM、字符串里的裸换行。
- 注册表识别三种规则写法并统一登记为 `engine=json-rule`、`mediaType=video`，接入点指纹覆盖 `主页url / 分类url / 分类链接 / 首页推荐链接`。
- 管理台导入提示补充「海阔采集规则 JSON」。

### 实测与质量
- `电影港`（英文 jsoup）：首页 10 条、分类 10 条、详情线路与磁力集数正常。
- `剧圈圈`（中文 jsoup）：首页 16 条、分类 40 条、详情 5 条线路 / 109 集，线路标题正常。
- `旺旺影视`（中文切片）：首页 60 条、详情 6 集、播放解析出 m3u8 直链。
- `VS影视` 首页 56 条；`韩剧在线` 首页 59 条。
- `npm test` 266/266；`npm run lint` 241 个文件；`npm run arch` 334 条跨层 import / 9 模块；`npm run ui` 324 个 id / 290 处引用 / 106 条接口对 175 条路由。

## v1.1.0

这一版把「更新」收进应用内：程序本体和音乐音源都能在管理台检查、下载、校验、替换，不用再去 GitHub 手动下包。

### 星澜聚合音源
- 随包内置星澜 v4.0.1（`stellarwave-v4.0.1.js`，73,820 B，SHA256 `d44e20b6…`），支持酷狗 / QQ / 网易 / 酷我 / 咪咕 / 汽水。
- 启动时从「只有一个源且列表为空才装」改为**按 id 逐个补齐**：老用户升级会自动多出星澜，同时保留自己源的启停状态与自定义字段。
- 音源校验只编译不执行：必须含 `globalThis.lx` + `EVENT_NAMES`，且能被 `vm.Script` 编译；兼容念心这类混淆脚本。
- `docs/19-应用内更新与星澜音源.md` 记录来源、许可、更新与回滚。

### 程序自更新
- 新增 `SelfUpdateManager`：固定仓库 `HUOLIULI/wanyuan-guiyi`，只认 `wanyuan-<version>-<形态>.zip`，必须带 GitHub `sha256` digest。
- 按安装形态选包：绿色只换绿色、无源只换无源、arm64 只换 arm64，避免一次更新把内置源清空或换错二进制。
- 新增自研 ZIP 解包器 `src/core/zip.js`：stored/deflate、CRC、路径越界、ZIP64/加密/分卷拒绝；不依赖系统 `unzip`。
- 替换由独立进程 `scripts/apply-update.mjs` 执行：等旧进程退出 → 整目录备份 → 逐项换入 → 失败逆序回滚 → 拉起新进程；pm2/systemd 托管时只退出，交给托管拉起。
- 只替换 `src / apps/builtin / vendor / node_modules / scripts / docs / examples / jx / install / package*.json / README / CHANGELOG / 使用说明 / 先看这里 / .env.example`，保留 `config / data / .env / .runtime / apps/local`。
- 管理台新增「系统 → 更新」：版本横幅、安装形态、检查/立即更新/Release 入口、任务进度、自动检查/自动更新开关、最近结果与更新日志、内置音源列表。
- 自动检查默认 6 小时、只提示；自动更新默认关；失败下个周期重试，同版本成功后不重复更新。
- 更新状态写 `config/self-update.json`，工作目录 `.runtime/updates/`，均不进 Git。

### 质量
- `npm test` 258/258（新增 ZIP 2、音源管理 2、自更新 4、替换/回滚 3）。
- `npm run lint` 237 个文件；`npm run arch` 321 条跨层 import / 9 模块；`npm run ui` 324 个 id / 290 处引用 / 106 条接口对 175 条路由。
- 实测：星澜上游 Release 4.0.1 检查成功（token）；本体 Release v1.0.0 检查成功；管理台 `/api/v1/system/update` 与 `/api/v1/music/sources` 返回正常；测试实例音乐目录为念心 1.0.1 + 星澜 4.0.1，均启用。

## v1.0.0

这是对外首发基线：版本号从 3.7.9 重置为 1.0.0，不是代码回退；3.x 的能力与修复全部保留，历史记录在下方。

- 内置 `/guide` 新手说明页：不依赖管理台 token，断网可看；管理台页脚与侧栏都有入口。
- 安装包根目录增加 `先看这里.txt`，Windows 双击、macOS/Linux 脚本、DSPlayer arm64、T4 接入一页说清。
- `docs/README.md` 给文档分好类；安装包不再携带历史截图和脑图源文件，只带能读完的说明。
- 版本口径统一到 `package.json` / `package-lock.json` / 页面 / 三包文件名。
- 增加 `/guide` 路由与回归测试，发布前骨架、接入页面和文档入口一起校验。

## v3.7.9

- AI 修复补上「结构重建完全失败」分支：站点还活着、但启发式找不到搜索/列表结构时，不再直接返回失败，而是把真实首页 HTML 交给模型从零补全首版规则，再走同一套搜索/详情/目录/正文复验；通过才写回。
- 站点网络失败不浪费模型轮次：结构重建错误包含超时、连接失败、socket 断开时跳过 AI，避免一次坏源把修复拖成几分钟。
- 修复结果继续保留 `usedAI` / `aiAttempts` / `aiError`，从零补全成功会明确标成「AI 从零补全修复成功（第 N 轮）」，不会冒充结构重建。
- 回归：`npm test` 244/244；`npm run lint` 222 文件；`npm run arch` 310 条跨层 import / 9 模块；`npm run ui` 303 个 id / 270 处引用 / 96 条接口对 165 条路由。
- 实测：真实单源正文修复入库后深检通过（健康分 95、正文 403 字）；队列 3 条中 2 条修复并复验通过，1 条为源站请求超时。真实模型补丁生成返回四个规则块。

## v3.7.8

- 模型临时 Key / 私有网关改为环境变量优先：`WANYUAN_AI_KEY`、`WANYUAN_AI_BASE`、`WANYUAN_AI_MODEL` 覆盖 `config/sources.json` 的 AI 段；临时配置只放本机 `.env`，不入库、不进安装包。
- OpenAI 兼容网关请求补 `User-Agent` / `Accept`：Cloudflare 按 UA 指纹拦截 Node 默认请求时，管理台「测试连接」和修源补丁不再被 403 误判成 Key 失效。
- AI 补丁失败不再静默：`aiPatch` 返回真实错误（未接模型、网关拒绝、非 JSON、空规则块），`fixSource` 在失败原因和 `aiError` / `aiAttempts` 中带回，修源队列能看到「模型没生效」而不是只看到「重建未通过」。
- 管理台密钥来源显示与 `aiSettings` 同口径，环境变量优先时标 `env`，不会冒充已保存配置。
- 回归：`npm test` 244/244；`npm run lint` 222 文件；`npm run arch` 310 条跨层 import / 9 模块；`npm run ui` 303 个 id / 270 处引用 / 96 条接口对 165 条路由。
- 实测：临时网关 `/api/v1/ai/test` 返回 `gpt-6.3-astra`、约 3.4–5.6 秒；真实补丁生成返回 `ruleSearch/ruleBookInfo/ruleToc/ruleContent` 四个规则块。

## v3.7.7

- 体检抗抖动：首屏请求异常或返回空时先等 600ms 再取一次，第二次拿到内容会在报告里标 `retried`，临时超时不再直接判死源。
- 新增 `healthScore` 健康分（0–100）：按首屏、搜索、翻页、详情、正文/播放加权，只用于管理台展示与排序，不改变 T4 出口闸门；影视源不把「正文」算进分母，正常影视源不再永远低分。
- 体检报告新增 `repairPlan`：按 `toc/content/detail/script/paging/auth/...` 给出数量、源 ID 和「能否自动修」，`paging` 标为专用修翻页，`auth/network/webview/empty` 只报告不烧模型。
- 新增 `POST /api/v1/health/enqueue-repairs`：按最近一份 `health.json` 把规则可修的 Legado 源加入持久修源队列，支持 `ids`/`limit`，只入队不立即调用模型。
- 体检接口新增 `concurrency` 与 `enqueue=1`：管理台可按批次体检后直接入队；体检面板新增「体检后把可修源入队」开关，修复面板新增「体检可修源入队」按钮。
- 修源队列增加 `priority`、`nextAt`、`lastError`、`evidence`：高优先级先消费，失败按 5/15/45 分钟指数退避、站点侧固定 6 小时，最多尝试 5 次；体检失败原因随源入队，管理台显示「到点 / 退避中」。
- AI 修源证据闭环：triage 保留首页真实 DOM（最多 4000 字符）供补丁参考；`fixSource` 最多两轮 LLM 补丁，第二轮携带上一轮失败原因、步骤和错误，返回 `aiAttempts`，两轮都不过不写回 registry。
- 源列表直接显示健康分与影视集数，修复计划、队列退避状态在同一屏可见。
- 回归：`npm test` 243/243；`npm run lint` 222 文件；`npm run arch` 310 条跨层 import / 9 模块；`npm run ui` 303 个 id / 270 处引用 / 96 条接口对 165 条路由。

## v3.7.6

- 聚多多（`jdd`）列表不再死等围观：`/jdd/cms` 先给原平台 5 秒，超时用七猫同页兜底，并支持旧缓存 `stale` 回退；实测首页/详情列表从 10 秒级降到 0.4–0.6 秒。
- 聚多多搜索改为单平台直查：默认七猫，失败再退西饭；不再走会被围观超时拖死的全平台聚合，也不再返回围观首页推荐伪装成搜索结果。`ac=videolist&wd=` 实测 0.5 秒返回 10 条相关结果。
- 上游 `搜索无结果` 按合法空列表处理，CMS 不再把「搜不到」报成 `fetch failed`；空搜索 0.5 秒返回 `total:0`。
- 聚多多播放体检改测详情里的 `/jdd/play` 播放页（带令牌、跟随 302），并给模块播放 25 秒冷启动预算；4 条源全部从 `readable` 升到 `playable`，T4 纯净出口恢复 4 条。
- 回归：`npm test` 238/238；`npm run lint` 222 文件；`npm run arch` 310 条跨层 import / 9 模块；`npm run ui` 301 个 id / 268 处引用 / 95 条接口对 164 条路由。

## v3.7.5

- 书架跨设备备份：新增 `GET /api/v1/shelf/export` 与 `POST /api/v1/shelf/import`，备份带 `format/version/exportedAt`；导入默认按 `at` 合并、保留本机更新的阅读进度，`mode:"replace"` 才整份替换，旧格式/过新版本直接 400。
- 书架抽屉补「备份 / 恢复」入口：导出 JSON 文件、选文件恢复，恢复后自动刷新书架；同一套接口也可给壳子或脚本用。
- 服务端书架读取返回 `stats`（书数 / 在读 / 最近更新时间），前端不再自己猜；书架写入统一走串行事务，减少并发覆盖。
- 体检报告新增顶层 `repairQueue`：按 `toc/content/detail/script/auth/network/webview/empty/paging/other` 直接给出待修源 ID（每组最多 50 条），AI 修源/批处理不用再从文本里猜下一步。
- 指标 `/api/v1/metrics` 继续保留源池与出口两套口径：`sources.pure/adult` 是库存，`sources.outlet` 是壳子实际拿到的 T4 数。
- 回归：`npm test` 238/238；`npm run lint` 222 文件；书架写入/导出/合并恢复/替换/坏格式拒绝均有单测。

## v3.7.4

- 深度体检把「硬失败」和「站点只给一页」拆开：`paging` 记为软失败，不再把能搜索、能详情、能读正文的源整条踢出 T4；严格结论另存 `deepOk/deepFail`，报告里两者都能看到。
- 修复失败归因被翻页盖掉的问题：一条源同时翻页和详情/正文失败时，优先报详情/正文/目录，不再只显示 `paging_site`。
- 脚本类源补 `deepOk/deepFail/hardFail` 落盘，深度报告不再只统计 legado 源；知识库/影视 drpy 源的严格可用数不再被低估。
- 脚本探活加「空结果换词重试」：影视源「庆余年」搜 0 条时改用「斗罗」再试，优酷从分类空、被 T4 排除恢复为搜索 19 条、详情 260 集、重新进入纯净出口。
- 详情/正文深检超时从 20s 放宽到 35s，慢书源不再被截断成 `detailFail`；重跑后硬失败从 26 条降到 17 条（站点抖动仍有 1–3 条浮动）。
- 总览指标新增 `sources.outlet.{pure,adult}`：区分「源池条数」和「壳子实际能用的 T4 条数」，不再出现总览 207、`/t4.json` 188 的口径打架。
- 本轮全量深度体检：224 条注册源全部有体检行，`ok` 207、严格 `deepOk` 170；硬失败 17 条（正文 8、目录 6、详情 3），站点翻页软失败 37 条；纯净 T4 188 条，成人出口仍关闭，纯净出口成人泄漏 0。
- 回归：`npm test` 235/235；`npm run lint` 221 文件；`npm run arch` 309 条跨层 import / 9 模块；`npm run ui` 301 个 id / 268 处引用 / 95 条接口对 162 条路由；T4 阅读链路实测搜索 20 条、详情 2893 章、正文可取。

## v3.7.3

- 修复 drpy3 模块钩子签名：`homeVod/category/search/detail/play` 不再把沙箱 `ctx` 当成业务参数传给源，解决夸克影院搜索变成 `[object Object]`、分类/详情参数错位等一批 ESM 源问题；drpy2 仍保留 `ctx` 约定。
- 夸克影院：搜索改走站点 `ajax/suggest` 接口，详情播放页改用多级选择器兜底，标题/封面/简介恢复；播放页仍是网盘外链，不做假直链。
- 优酷/酷酷：过滤搜索结果里的腾讯、爱奇艺等外站条目，避免详情页被解析成别家线路；优酷 `play_url is not defined` 已修复并复测详情/选集。
- 播放深检：对 61 条影视/听书源重跑，31 条真实可播；随后按「修不了就删」物理删除 25 条死源/外站空壳（275听书、戏曲大全、红果短剧最终版、6v、豆瓣、灯泡网盘、JKUN/小鸡/老色逼/越南 CMS、无尽/非凡 API 等），源池 253 → 228，T4 视频 57 → 33。
- 删除后复检：影视/听书 37 条样本中 29 条可播、6 条 `needs-parse`、仅夸克影院 1 条无 http 直链（保留为检索/网盘源）；T4 203 条，成人出口仍关闭。
- 回归：`npm test` 235/235；`npm run lint` 221 文件；全量体检与播放深检均落盘，删除项已从 runtime 与源包清单同步移除。

## v3.7.2

- 播放深检不再把「首页空」直接判死：首页 → 重试 → 前两个分类 → 搜索四级取样；取不到样本记 `unprobed` 并保留上一次证据，不再写成 `empty` 把已验证源踢出 T4。
- 修复自托管模块源的播放链路：`/jdd/play`、`/hg/play` 的详情地址与 302 跳转都带 token；体检允许本机回环播放地址，聚多多 4 条 + 红果 1 条从「拒绝内网 / 401」变为真实 `playable`。
- CMS 搜索修正：先判断 `wd` 再判断 `ac=list/videolist`，TVBox 标准 `ac=videolist&wd=` 不再返回目录；CMS 搜索只取 video，目录改为可配置 20 源 × 20 条、8 并发，实测 512 分类 / 220 条约 5 秒。
- 聚合搜索支持 `fast=1` / `budget=<ms>` 快首包，前端 9 秒超时内返回并标 `partial`；默认第三方接口仍用全量预算。
- drpy 沙箱补 `stringify/jsonify`，酷酷源不再 `stringify is not defined`，播放从 error 变为 `needs-parse`。
- CatVOD 详情三级兜底与标题回搜；实测失效猫源所有详情/搜索均返回空，按「修复不了就删」删除 `cat-niuer-gengxin`，T4 从 238 降到 237。
- 体检孤儿记录自动剪枝（490 → 253）；`needs-parse` 单独计数，不再算播放失败。
- 成人频道覆盖优先于源内旧 channel，PO18 归入圣人出口；`normalize-sources.mjs` 修正 Node 20 的 `import.meta.dirname` 和 taxonomy 路径。
- 双实例修复：同目录第二个实例不再把第一个实例的模块子进程当残留杀死。
- 回归：`npm test` 234/234；`npm run lint` 220 文件；`npm run arch` 309 条 import / 9 模块；`npm run ui` 301 id / 268 引用 / 95 接口对 162 路由；Node 20.20.2 可启动并输出 T4。

## v3.7.1

- 聚合搜索真正按请求量出结果：默认 20 条，`limit=0` 返回全部；新增 `total/count/hasMore`，不再一次把 200+ 条塞给前端；每个源先取至少 20 条再合并，保证 `total` 和“加载更多”准确。
- 搜索换源补 `sources[].itemId`：同作品合并后，前端可直接用各源自己的条目 ID 打开详情；详情页新增“换源打开”下拉，不再只能看主源。
- 修正同源内重复标题导致 `sourceCount` 虚高；同一部作品只按不同源计数。
- 搜索超时统一标 `partial`：单个源在全局时限内被切断也会返回 `partial=true`，不再出现“结果缺了但显示完整”。
- 审计覆盖补齐：同步、回滚、暂存入库/丢弃、源池批量启停、源删除、AI 配置保存都落审计；AI 配置只记模型和地址，不记 Key。
- 回归：`npm test` 234/234；`npm run lint` 220 文件；`npm run arch` 309 条 import / 9 模块；`npm run ui` 301 id / 268 引用 / 95 接口对 162 路由。

## v3.7.0

- 播放证据闭环：`playbackTrusted()` 把「播放深检通过」接到 T4 默认出口；`/t4.json?play=1` 强制播放闸门、`?play=0` 关闭；管理台质量闸门新增「播放闸门」开关，策略写 `config/sources.json` 的 `quality`。修复 `limit=0` 被 `|| 40` 吃掉、无法一次跑全量的问题。
- 同步暂存：`POST /repo/sync {staging:true}` 先落 `config/repo-staging.json`，不直接入库；新增 `GET /repo/staging`、`POST /repo/staging/apply {fps}`、`POST /repo/staging/discard`。管理台候选表逐条显示「待入库」，支持勾选「入库勾选」或单条入库。
- 多版本回滚：同步快照落到 `config/repo-snapshots/`，保留最近 8 份；`POST /repo/sync/rollback {at}` 可回滚到指定版本，并摘掉目标之后新增的源；管理台回滚按钮可列版本选择。
- 聚合搜索升级：按标题相关度 + 源健康度排序；同一作品跨源合并为一条，保留 `sources[]` 供前端换源；新增 18 秒全局时限，超时返回 `partial:true`，不再被慢源拖死。
- AI 修源持久队列：`config/ai-queue.json` 记录 `queued/diagnosed/repairing/repaired/verified/failed/site`；`GET /ai/queue`、`POST /ai/queue/process`；修完再深探，通过才标 `verified`；新增 `airepair` 定时作业（默认关）。
- 源合并/别名：`POST /pool/merge {keep,ids}` 保留主源、其余停用并记 `aliasOf`，旧 id 仍解析到主源；`POST /pool/unmerge {id}` 可撤销；管理台查重结果可按组选主源合并。
- 运维面：新增 `GET /metrics/history` 时序指标（保留最近 2000 行）、`GET /audit` 审计日志（合并/策略/回滚等动作）、`GET /alerts` 与 `POST /alerts/test`；播放失败率超过阈值时向配置的 webhook 告警。
- 契约回归：新增 `test/t4-contract.test.js` 钉住 T4 顶层字段、site 字段、`/t4/token/key` 路径、播放闸门与成人 403；新增搜索合并、修源队列测试。
- 回归：`npm test` 232/232；`npm run lint` 219 文件；`npm run arch` 309 条 import / 9 模块；`npm run ui` 301 id / 268 引用 / 95 接口对 162 路由。

## v3.6.17

- 新增语义查重预览：`GET /api/v1/pool/duplicates` 剥掉「高清 / 完结 / TXT精校版」等噪声后按源名分组，保留季号避免误合并；管理台源池新增「查重」按钮，只提示不自动删源。
- 新增跨源播放兜底：`POST /api/v1/play/fallback` 在当前源取不到直链时，按标题到其他纯净源搜索并取播放地址；`verify=1` 会再探一次字节，返回尝试记录，便于前端提示「已换源」。
- 新增只读运维指标：`GET /api/v1/metrics` 汇总版本、运行时长、内存、源数、体检与播放通过率、同步状态、模块状态，不含 Key / Token / 源规则；体检只统计当前注册源，避免历史行把分母撑大。
- 回归：`npm test` 225/225；`npm run lint` 210 文件；`npm run arch` 307 条跨层 import / 9 模块；`npm run ui` 295 id / 262 引用 / 89 接口对 149 路由。

## v3.6.16

- 新增播放级深检：`POST /api/v1/health/play-probe` 对基础体检通过的音视频源真的取一次流，m3u8 解析 master/media 并取首段，mp4/音频直链读前缀字节；HTML 播放页单独标为「播放需解析」，不冒充可播。
- 影视/听书源优先走 `gateway.play()` 取直链，只有适配器不支持 play 时才退回 content，修掉 CMS 源被误判「不支持 content」。
- 请求头统一清理非 ByteString 字符，中文 Referer/Cookie 不再触发 `Cannot convert argument to a ByteString`；直播流探测前缀降到 16KB，避免慢速电台流被 8 秒超时误杀。
- 源池增加 `playTested / playOk / playFail` 与播放徽标，管理台新增「播放深检」、播放通过与失败筛选。
- 上游同步增加变更留痕：同步前落快照，记录本次新增源；新增 `POST /api/v1/repo/sync/diff` 只预览不入库、`POST /api/v1/repo/sync/rollback` 恢复候选并摘掉新增源；管理台「同步预览 / 回滚上次」已接线。
- 三条真实源复测：光速资源站、豪华资源站、MP3 流媒体电台合集全部 `playable`。
- 回归：`npm test` 220/220；`npm run lint` 206 文件；`npm run arch` 302 条跨层 import / 9 模块；`npm run ui` 294 id / 261 引用 / 88 接口对 146 路由。

## v3.6.15

- `GET /api/v1/ai` 新增 `llm.keySource`（`config` / `env` / `none`）：环境变量提供的 Key 不再被说成“已保存”，管理台明确显示来源。
- 有 Key 但 `ai.enabled=false` 时，状态改为「造源/修源已停用」，不再误报“需配 Key”。
- 「测试连接」的失败原因会留在状态行（`连接失败 · HTTP 401...` / `连接失败 · 请求失败：ECONNREFUSED`），鼠标悬停可看完整错误，不再只闪一下 toast。
- 回归：新增 Key 来源、停用态两条测试；当前 213/213。

## v3.6.14

- AI 请求拆成 `chatJsonResult()` + `chatJson()`：业务仍失败降级，管理台「测试连接」能拿到 HTTP 状态、响应片段、非 JSON、空内容、超时等具体原因，不再只显示“未拿到 JSON”。
- 文档基线统一到当前实测：207→211 用例、202→203 个文件、300 条 import、291 id / 258 引用 / 85 接口 / 142 路由；补齐绿色包 234 条与运行态 264 条的口径。
- 新增 `test/ai-provider.test.js`，覆盖 401、非 JSON、空 content、网络错误码和正常 JSON 五条路径。
- 验证：`npm test` 211/211；`npm run lint` 203 文件；管理台点「测试连接」能看到 `连接失败：请求失败：ECONNREFUSED`，不再只有一句泛化提示。

## v3.6.13

- 模型配置继续收口：`baseUrl` 必须有主机名，误填到 `/chat/completions` 直接返回 400 并提示只填到 `/v1`；粘贴 `Bearer sk-...` 会自动去掉前缀。
- 管理台 Key 状态从密码框占位符移到输入框下方的小字，避免把「已保存 ****1234」误看成已填值；短 Key 只显示 `****`，不暴露完整内容。
- 保存/测试状态分色（成功绿、失败红），输入框按 Enter 可直接保存；保存后自动回填规范化后的地址与模型。
- `config/sources.json` 落盘权限收紧为 `0600`；`apiKey` 留空仍保留旧值。
- 验证：`npm test` 207/207；`npm run ui` 291 id / 258 引用；管理台 390px / 1280px 实测保存与错误提示，无 pageerror。

## v3.6.12

- 管理台「技能与大模型」升级为可编辑表单：`baseUrl` / `model` / `apiKey` 直接保存，保存即生效；`apiKey` 留空保留原值，页面只回显末四位。
- 新增 `PUT /api/v1/ai/config` 与 `POST /api/v1/ai/test`：前者原子写 `config/sources.json` 的 `ai` 段，后者发一条最小 JSON 请求验证地址、Key、模型，测试不落盘。
- 模型配置不再要求手工改文件或重启；仍保留 `config/sources.json` 与环境变量两种方式，管理台与文档文案统一。
- 清理文档里 hghubx 的过期模块表、115 源说明和旧测试/模块数字；音乐入口统一写 `/app/#music`，不再把 LX / musicbox 原版网页当入口。
- 口径修正：模块启动完成后源池为 264 条（254 注册表 + 4 直播 + 6 猫源），v3.6.11 的 260 是模块仍在启动时的快照；当前 0 bad、1 warn、7 未测。
- 验证：`npm test` 206/206；`npm run lint` 202 文件；`npm run arch` 300 条跨层 import / 9 模块；`npm run ui` 290 id / 257 引用 / 85 接口对 142 路由；管理台 390px 与 1280px 截图无溢出。

## v3.6.11

- 彻底移除 hghubx 模块：115 条死源此前已归档删除，卸载时又清掉 4 条挂在模块下的残留源；`apps/builtin/hghubx`、`vendor/projects/hghubx` 已移入备份，`config/modules.json` 不再登记，重启后模块列表与源池都不再出现。
- 清理管理台里 hghubx 的硬编码名称与分类分支，避免模块卸载后还留一个空壳入口。
- 管理台「技能与大模型」补上模型配置位置：`config/sources.json` 的 `ai.baseUrl` / `ai.apiKey` / `ai.model`，并说明对应环境变量；使用说明同步补示例。
- 源池复检：260 条总量（250 注册表 + 4 直播 + 6 猫源），0 条 bad，1 条直播待观察，7 条未测；hghubx 源与模块均为 0。

## v3.6.10

修复 Android arm64 包里 `music-dl` 明明有 0755 却报「可执行体没有执行权限」的问题。

- 根因不是 zip 权限：DSPlayer 把服务包解到 `/sdcard`，该挂载点常带 `noexec`，`chmod 0755` 能成功但 `access(X_OK)` / `spawn` 仍然 EACCES。
- 新增 `src/kernel/exec-bin.js`：桌面端优先原地执行，执行位丢了就补；Android 或原地不可执行时，把可执行体复制到 `TMPDIR`、模块数据目录、HOME 缓存或 node 目录下的可执行位置，再用副本启动。
- 模块层预检不再只做 `chmod`，失败时自动落位副本；Supervisor 新增 `binPath`，cwd 仍保持项目目录，`music-dl` 的内嵌模板与相对资源不受影响。
- 副本按源文件大小/mtime 复用，不会每次启动都复制 33MB；升级模块后源文件变化会自动刷新。
- 新增 `test/exec-bin.test.js`：覆盖原地补执行位与强制复制到可执行目录两条路径。

## v3.6.9

源池去死源、drpy 函数规则修复与产物收口。

- 物理删除 217 条停用源：`sources.runtime.json` 216 条 + `iptv.json` 1 条；删除前全量备份到 `config/backups/v370-delete-disabled-2026-12-19T1030/`，逐条归档到 `data/backup/deleted-disabled-2026-12-19T1030.jsonl`。
- 修掉 hghubx 启动回灌：移除其 `sourceExport`，115 条长期 401/503 的死源不再在每次启动时重新写回源池；模块只保留状态页与人工检查入口。
- 修复 drpy 函数型规则的根因：`ruleKind()` 以前把 `一级/搜索/二级` 函数 `String()` 成 CSS，导致番茄 API、聚多多等一批函数源永远返回空列表。函数规则现在走沙箱钩子，番茄 API 分类 6 条、搜索 10 条、详情与正文均能返回。
- 媒体清单转 T4：6 个 CMS 接口中保留可用的无尽、电影天堂、非凡三家；电影天堂切到 `dyttzy.tv`，非凡切到可通的 `http://api.ffzyapi.com` 并把超时放宽到 30s；量子、如意、1080 三家 DNS/连接全断，已从源池与 `media-t4.json` 删除。
- 全量复检收口：264 条源中 256 条可用、0 条 bad、1 条直播待观察、7 条未测（6 个猫源包未运行 + 1 条直播源未探测）；再删 5 条确认死源（51吃瓜、山楂影视、最大资源站、AppGet、APPV2），香书小说放宽到 60s 后恢复 23 条搜索结果。
- UI 复核：管理台 500×900、阅读/音乐前端截图检查，入口、T4 可信出源、类型分布、底部导航与移动端卡片均未溢出；源池首屏保留阅读/音乐成品入口，音乐只展示自有前端并支持手动换源。
- R18 清单：nhentai v2、e-hentai、javdb、javbus、hanime、xbookcn、asmr.one、pixiv 在本机网络全部 503/连接失败，未把死源伪装成可用 T4；清单保留为待网络恢复后转换，不进入源池。
- DSPlayer 书架链路按既定决策不碰壳子：Web 源仍通过 `/api/v1/sources/:id/web` 生成 `type=3` 的 `/app/?source=` 地址；前端书架继续走 `/api/v1/shelf`，不实现壳子原生 `shelf.add` 桥。
- 验证：`npm test` 203/203；`npm run lint` 199 文件；`npm run arch` 299 条跨层 import；`npm run ui` 284 个 id / 251 处引用 / 83 条接口调用对 140 条路由；音乐搜索与 10.7MB 流式播放实测 200。

## v3.6.8

手机端阅读 / 音乐可用性收口，修掉“控件在但用不了”的几处断点，不新增顶部入口。

- 阅读发现页把书源下拉移进顶栏 `#readSourceBar`，不再被 `.read-view[data-mode="discover"] .side{display:none}` 连坐隐藏；手机端隐藏“书源”竖排标签，下拉占满剩余宽度，换源后直接进该源首页。
- 发现页补上真正的浏览链路：`/api/v1/home` 出首页书目与分类，点分类走 `/api/v1/category?page=N`，带上一页/下一页/刷新/全部，不再只是“输入关键词”占位。
- 阅读搜索改成服务端分页：`/api/v1/search?limit=24&page=N`，跨页结果按标题+作者去重，补页码、上一页/下一页、加载更多、重新搜。
- 详情页改为移动优先：封面 104px 与标题/作者/章数并排，简介独占整行不再限高，目录改成编号双列（桌面三列），手机不再挤出横向滚动。
- 管理台手机源卡把勾选框放回左侧 34px 操作槽：覆盖旧 `position:absolute;right:10px` 规则，`td.l-sw` 居中、20px 复选框，`td.l-name` 取消右侧 46px 让位。
- 音乐榜单每页 30 首，299 首热歌榜分 10 页，第 1 页保留前三领奖台；搜索每页 24 首，LX 取 80 + 多平台取 50 后合并去重，搜索翻页不重搜。
- 新增 `GET /api/v1/music/recommend` 与 `GET /api/v1/music/playlist`：解析 musicbox `/recommend` 的歌单卡片并缓存 10 分钟，前端在榜单上方横排展示 12 个推荐歌单，点开即载入该歌单歌曲。
- 播放器补 12 根频谱、播放态霓虹描边/呼吸光/网格扫描；全屏后保留封面、进度、上一首/播放/下一首/收藏和接下来播放队列。
- `go` 模块缺文件修复：`app.json` 的 `bin` 自动并入 `requireBins`，预检先 `chmod 0o755` 再检查 `X_OK`；手机包内 `music-dl`、`hongguo-multi-tv-openapi` 均带执行位，dev 环境两模块 running、0 error。
- DSPlayer 书架联动按壳子真实能力落地：检测 `window.ds` 后优先 `ds.tab('shelf')`，普通浏览器回退本机 `/api/v1/shelf` 抽屉；本机书架改用原生 `<dialog>` 进 top layer，修掉 fixed 遮罩被长页面合成层压住、只露出顶栏上方一条的问题。DSPlayer 未暴露 `shelf.add`，一键入架仍以壳子详情页收藏为准，不做假写入。
- 核验：`npm test` 202/202；`npm run lint` 199 文件；`npm run arch` 298 条 import；`npm run ui` 284 个 id / 82 条接口调用；手机 390×844 实测发现页、详情页、分类翻页、阅读搜索、音乐榜单、搜索分页、推荐歌单、播放器、管理台勾选均可用。

## v3.6.7

源兼容、T4 出口与阅读书架收口，不新增顶部入口。

- 修掉猫源“全部进程退出 code 3”的根因：`bundle.path` 是相对路径，子进程又把 cwd 切到 bundle 目录，`require` 被当成包名解析。启动前统一转绝对路径，`runner` 也做同样保护；牛二猫源已能启动并吐出 95 个站点。
- 猫源接入 T4：`日期:20261217` 首页 7 个分类、20 条内容，已进入 `/t4.json`；玩偶 4K、豆儿豆瓣仍是上游 DNS / 站点自身错误，不做假绿。
- 自动 JX 落地：新增 `src/jx/auto.js`，详情或播放页没有用户规则时，自动识别 m3u8/mp4、JSON `url`、`?url=`、iframe 一跳；T4 的 `parses` 常驻“自动嗅探”，用户规则优先、自动嗅探兜底。实测《斗罗大陆 II》第 01 集由播放页解析为 `index.m3u8`。
- 阅读书架同步：新增 `GET/POST /api/v1/shelf`，阅读前端的最近阅读、进度、清空会同步到服务端 `config/shelf.json`；T4 书源继续带 `[书]` / `书架` 标识，DSPlayer 书架按 T4 key 归类。
- 修掉“测一下”和源池口径打架：单源诊断结果现在同步写进 `health.json`，刚测出 alive 的猫源不会再在源池里显示 failed；实测 `日期:20261217` 测完立即变为 `searchable`。
- TVBox 与 T4 不再各建一套站点：TVBox 配置改为复用 `buildT4Config()`，只把 `api` 路径从 `/t4/` 映射成 `/api/`；两边源清单、key、分类、过滤条件保持一致。
- 核验：`npm test` 202/202；`npm run lint` 199 文件；`npm run arch` 298 条 import；`npm run ui` 284 个 id / 82 条接口调用；发布闸门 11 项通过。
- 源池实测：449 条条目中 ok 200（Legado 140/173，81%；tvbox-json 31/187；drpy2 12/34；猫源修复后 1/3）；`/t4.json` 出 190 个站点。剩余失败主要是缺 token（118）、站点/网络异常（72）、首屏为空（42）。

## v3.6.6

源兼容性回归修复，不新增入口。

- 修复同步请求的根因 bug：`curlSync()` 组装参数时漏传 URL，所有走 `fetch()` / `request()` 的 drpy2 源都会报 `curl: no URL specified`。这是本轮 `电影港` 等分类页一直为 0 的真正原因。
- `fetch()` 改回 drpy2 的同步语义：脚本里 `let html = fetch(input)` 现在直接拿到文本，不再拿到 Promise；同时保留相对地址按源 `HOST` 补全，`fetch('/dy/xxx.html')` 不再报 bad URL。
- `一级` / `搜索` / `二级` 的脚本入参改成 drpy 约定：列表脚本拿请求 URL，详情脚本拿列表里的 `id@名称@图片@备注`，不再误传已经抓到的 HTML。
- `filter_url` 支持不带引号的默认值（`{{fl.sort or 75}}`），页码算术结果去掉多余括号（`offset=((fypage-1)*21)` → `offset=0`）。
- 新增 `curlSync` / 相对地址 `fetch` 的回归测试；测试总数 199/199。
- 复检结果：drpy2 从 8/34 提升到 12/34，T4 出源从 146 提升到 150；`电影港` 分类 30 条、详情 6 线路正常。剩余失败仍以站点 503、加密包、缺少 `ext.host` 为主。

## v3.6.5

源兼容修复与手机包模块恢复，不新增入口。

- drpy 适配器修掉 6 类真实解析缺口：钩子返回 JSON 字符串被当空结果、只看 `home` 不看 `homeVod`、脚本内 `host` 推断、TVBox `__jsEvalReturn` 从未执行、源 `init(cfg)` 从未执行、`pdfa` 无属性时只回文本。
- 沙箱补齐 `muban` / `local` / `Crypto` / `lodash` 全局；夸克影院、灯泡网盘、爱看机器人、去看吧等不再在初始化阶段直接报 `ReferenceError`。
- 源池统计新增 `byEngine`：每个引擎的 total/ok/bad/纯出口成功率，区分“解析器退化”和“站点 503 / 缺 token”。
- 前端顶栏显示当前版本，管理台与 `/app/` 都可直接确认装的是哪一版。
- `hongguo`、`musicbox` 的 `requireArch` 补齐 `arm64`，手机包不会再因为架构声明把已经打进去的 arm64 二进制判成“本机不支持”。

验证：`npm test` 196/196；drpy2 复检 8/34，drpy3 1/2；具体剩余失败以源池体检原因为准（站点 503、缺 ext.host、加密包不计入解析器问题）。

## v3.6.4

- 修复手机 arm64 包“开源模块变少”：打包不再删除 `jdd`（聚多多）、`hongguo`（短剧网关）、`musicbox`（多平台音乐）。
- 新增 `hongguo-multi-tv-openapi-arm64` 与 `music-dl-arm64` 两个 Linux arm64 二进制；`pack:plugin:arm64` 会用它们替换 x64 版本。
- 聚多多补齐 `koffi-linux-arm64` / `nice-linux-arm64` 原生依赖，手机打包只保留 arm64，不再夹带 x64 / Windows / macOS 包。
- 打包脚本缺少 arm64 产物时直接失败，避免再产出“模块静默消失”的残包。
- 手机模块页保持紧凑行布局，阅读 / 音乐入口保留在源池第一屏。
- `/app/` 支持 `hashchange`：已打开阅读页时再跳 `#music` 会立即切到音乐，不用整页重载。

## v3.6.3

- `/t4.json` 与 `/export/t4.json` 共用 `buildT4ForRequest()`：只保留一套参数映射（`cat`、`quality`、`only_working`、出口频道），底层仍由 `buildExportPayload()` 和 `buildT4Config()` 出配置。
- 分类归一收进 `core/taxonomy.js` 的 `categoryIdOf()`，写错分类仍当没写，不会返回空配置。
- 新增 T4 请求适配层测试，锁住 `cat → group` 映射与书架标签。

- 源池第一屏恢复**阅读 / 音乐**成品前端入口；系统页快捷入口列全所有已就绪子服务（含 LX 原版、多平台音乐、短剧网关、弹幕接口），不再只在模块树里可见。
- 手机端模块行收成「标题 + 状态」一行、动作一行；移除会压住卡片的悬浮指令键。
- `withToken()` 支持 `#hash`，`/app/#music` 的令牌会拼在 hash 前。

验证：`npm test` 193/193、`lint` 196 文件、`arch` 295 条跨层 import、`ui` 284 个 id / 251 处引用 / 137 条路由。

## v3.6.2

- `/api/v1/export` 恢复为兼容别名：旧外部脚本仍能取到地址与条数，但数据直接复用 `buildShells()`，不再单独算一套。
- 兼容接口标记 `deprecated: true`，新代码与页面统一走 `/api/v1/shells`。

## v3.6.1

主线再收口：源池统计只算一次，接入页只认一份地址与条数。

- 源池快照抽成 `buildPool()`：`/api/v1/pool` 和 `/api/v1/shells` 共用同一份 total / registry / trusted / failed / untested 统计。
- 接入页计数改成「纯净出口口径」：`trusted + untrusted = pure`，圣人源不再混进纯净未可信数；成人出口单独用 `adult / adultT4` 表示。
- 修正源池快照函数缩进，保持可读性。

验证：`npm test` 191/191、`lint` 195 文件、`arch` 294 条跨层 import、`ui` 137 条路由；主服务 `/api/v1/pool` 与 `/api/v1/shells` 实测 total=445、registry=434、trusted=144、pure=341、untrusted=197 完全对齐（条数随源池体检/启停变化，以接口实时值为准）。

## v3.6.0

主线收口：把「源」当成唯一入口，把「接入」和「系统」从源管理里彻底拆开。

- 顶层从「源池 / 媒体 / 系统」再收为 **源 / 接入 / 系统**：
  - 源：源池是唯一源清单，导入、仓库、体检、分类、凭证都在这一页；
  - 接入：DSPlayer 只主推一条 T4 地址；TVBox / Legado 降为兼容导出；
  - 系统：只保留模块生命周期与自动化。
- 阅读源、影视源、直播不再作为并列入口，降为源池行「管理」打开的单条源详情；旧 `#sources`、`#tvbox`、`#tv` 深链继续可用。
- 源池工具栏增加「导入源」「源仓库」，导入面板和仓库不再需要先切到另一张表。
- 阅读源不再单独列第二张表：`#sources` 收成「源仓库」页，书源/漫画/听书/订阅的清单只在源池看；旧深链仍可回源池。
- 纯净出口不再强制 token：`/t4.json`、`/json/all.json`、`/export/{t4,tvbox,legado}.json` 直接给壳子填；圣人出口仍需 token 且频道已开（403），不再出现“地址对了但返回空配置”。
- LX 网页与根 API 直开：`/m/music/`、`/api/custom-source/*` 交给 LX 自身登录；桥接层重写 PWA manifest 的 `start_url/scope/icons`，修掉 `/assets/logo.svg` 401 和安装到桌面跳到根路径。
- 接入页兜底只保留主 T4，删掉前端硬编码的 8 张壳子卡；T4 地址和条数仍由 `/api/v1/shells` 唯一计算。
- 手机端指标卡改为两列并收起序号，详情页无指标时整块 `#cardHost` 隐藏，去掉顶部空洞。
- LX 仍是主音乐入口；musicbox 保留在模块树作兜底，不再占用启动台。
- `/app/` 合并前端保留为备用直链，不再占启动台，避免和 Legado + LX 抢入口。
- LX 页面内写死的 `/api/custom-source/*` 不再被 drpy 的 `/api/<token>/<key>` 路由误判成 401：根 API 转给 music 子服务，模块 Cookie 的 Path 放到 `/`。
- 本次不改导入、T4、导出的数据结构；只收口入口与鉴权边界。

## v3.5.3

- 导航聚合：底部/侧栏从 6 个顶层入口收为 3 个——**源池 / 媒体 / 系统**。
- 源池：原「源库」「AI 工坊」收进源池子页，统一为「总览 / 阅读源 / AI 工具」；旧 `#sources`、`#ai` 深链继续可用。
- 媒体：影视源与直播合并到「媒体」子页，统一为「影视源 / 直播」；旧 `#tvbox`、`#tv` 深链继续可用。
- 系统：模块 / 接口 / 自动化仍共用「系统」入口，行为不变。
- 只改信息架构，不改接口、数据与业务逻辑；源池、阅读源、AI 工具仍操作同一份源。
- 验证：`npm test`、`lint`、`arch`、`ui` 与手机宽度 390px 导航实测通过。

## v3.5.2

- 导出：补齐 `/export/t4.json`、`/export/tvbox.json`、`/export/legado.json` 三条裸 JSON 路由；不再套 `{code,msg,data}`，管理台公告与实际下载一一对应。
- 导出：T4 写 `/t4/<token>/<key>`，TVBox 写 `/api/<token>/<key>`，两种格式不再共用同一份内容；Legado 只导出有原始书源 JSON 的源。
- 导出：默认纯净 + 可信；`?channel=adult|all` 与 `-adult.json` 走同一道闸门，圣人出口关闭时统一 403，纯净导出不含圣人源。
- 统计：公告条数改用 `buildExportPayload()` 的真实输出；页面统一显示「已发 / 全池」，悬停拆出注册表、直播、猫源与未测/失败/停用明细。
- 壳子：新增 `GET /api/v1/shells`，服务端计算 base、端口、自动带 token 的地址与真实条数；管理台不再自己拼地址。
- 端口：管理台所有可见端口改为动态锚点，换端口后按当前地址回填，不再写死 7788。
- 启动：服务启动前探测端口，第二个实例直接提示「端口已被占用」并 exit 1；`EADDRINUSE` 同样给两条出路。
- 发布：新增 `scripts/check-release.mjs`，对暂存包跑 11 项发布断言；`build-portable.sh` 闸门失败即停止打包并清理工作目录。
- LX：LX 数据目录迁到 `data/modules/music/lx`（可写目录），首次启动从包内旧数据迁移；手机包保留 `music-tag-native` Android 回退补丁。
- LX：模块前端首次带 token 打开时种 `Path=/m/` 的 HttpOnly Cookie，解决页面 CSS/JS 绝对路径子请求 401 导致“裸 HTML”；补齐缺失图标字体；默认关闭 LX 遥测外联。
- 验证：`npm test` 190/190、`lint` 194 文件、`arch` 295 条 import、`ui` 275 id / 245 处引用 / 137 路由、发布闸门全部通过。

## v3.5.1

- DSPlayer 手机服务包（arm64）补齐 LX 兼容：`music-tag-native` 的 Linux arm64 绑定时回退到 Android arm64；原生绑定仍不可用时，LX 只停用标签写入，不再导致整个子服务退出。
- `npm run pack:plugin:arm64` 自动应用 LX 手机补丁。

## v3.5.0

- 解析：新增 drpy-node 兼容的 JX 规则层，支持 `const jx + lazy()` 形态的 `config/jx/*.js`、CommonJS `.cjs` 和声明式 `*.json`
- 解析：沙箱补 `getHtml` / `axios` / `qs` / `randomUa` 等 drpy 规则常用能力，原生 `web1.js`、`爱奇艺.cjs`、`虾米.js` 可直接加载
- 解析：新增 `/parse/<规则名>?url=` 与 `/parse/<token>/<规则名>`，`redirect://` 走 302，其余返回 `{code,url,msg,cost}`
- T4：`/t4.json`、`/json/all.json`、导出配置下发 `parses`；播放页嗅探失败后按 URL 平台与 `ext.flag` 尝试 JX 规则，只接受直链
- 管理：新增 `/api/v1/jx` 列表、保存、删除、重载、测试接口；JSON 规则可不开编辑器写入
- 安全：JX 网络默认拒绝内网/回环目标，脚本按本机可信配置处理；默认不带任何第三方解析站，附停用示例
- 文档：`docs/17-JX解析接口.md`、`jx/README.md`
- 验证：`npm test` 173/173、`lint`、`arch`、`ui` 全绿

## v3.4.0

- 短剧：新增内置 `hongguo` 模块（Apache-2.0，Go 单文件），接入 `mariotong/hongguo-multi-tv-openapi`，出口 `/m/hongguo/`
- 短剧：新增 `/hg/cms` 与 `/hg/play`，把上游 `/v1/modes|feed|detail|play` 翻成 CMS/T4；默认只登记实测可播的抖音模式
- 模块：`app.json` 支持 `service.headers`，桥接层按声明注入固定 Bearer（hongguo 的 `MULTI_TV_API_KEY`），不向前端泄露
- 模块：本机适配层源地址自动补主服务 token，修复 `jdd` 等模块源在 T4 里“缺少访问令牌”的旧问题
- 媒体：`/m/hongguo/v1/media/...` 走模块桥保留 Range/206，302 播放地址不再被 T4 误判为需嗅探
- 上游：`hongguo` 绑定 GitHub，默认只检查不自动覆盖；源码、许可见 `vendor/projects/hongguo-multi-tv-openapi`
- 文档：新增 `docs/16-短剧网关与drpy对比.md`，记录五个短剧项目处置与 drpy-node 功能差距
- 验证：`npm test` 166/166、`lint`、`arch`、`ui` 全绿

## v3.3.1

- 音乐：内置 go-music-dl（musicbox）多平台服务，QQ / 酷我 / 咪咕 / 酷狗 / 网易搜索与直链，出口 `/m/musicbox/`
- 音乐：新增 `/api/v1/music/status|search|resolve`，前端搜索合并 LX 与多平台，播放失败自动换源
- 内核：模块声明支持 `bin` 与 `keepPrefix`，桥转发保留项目自带前缀；修复 gzip 响应被当文本解码导致模块页卡死
- 模块：`musicbox` 使用独立数据目录，`npm test` / `lint` / `arch` / `ui` 全绿

## v3.3.0

模块接上真实上游仓库，并补一条不会冲掉本地补丁的更新链路。

### 上游绑定
- `danmu` → `huangxd-/danmu_api`，`music` → `XCQ0607/lxserver`，写在 `apps/builtin/*/app.json` 的 `repo` 段。
- `jdd`、`hghubx` 未找到公开同构仓库，保持未绑定；`adult` 只镜像 HentaiPark 的源库与 runtime，不拿 Flutter/Rust 客户端整包覆盖 Node 服务。
- 模块卡显示上游 owner/repo、当前提交、是否有新提交；支持「检查上游 / 更新」。

### 安全更新
- 新增 `src/kernel/upstream.js`：用 baseline/local/incoming 三方哈希对比，只替换本地没改过的文件。
- 本地改过的文件、用户新增文件、`data/`、`cache/`、`logs/`、`.env`、`node_modules` 不参与覆盖。
- 更新前停模块，完成后按原状态拉起；写入失败按临时备份回滚。
- `package.json` 变化只提示 `needsInstall`，不静默跑 `npm install`。
- 后台每 6 小时检查一次；`danmu` / `music` 默认打开自动落盘，且只在无冲突时更新。
- 私有仓库支持 `WANYUAN_GITHUB_TOKEN` / `GITHUB_TOKEN`。

### 模块页聚合
- 顶部把「模块 / 启用 / 运行 / 异常」、纯净/圣人双出口、已就绪快捷入口合并成一块，去掉与「接口」页重复的 T4 路由清单。
- 模块行主操作只保留「启用/停用」「打开」「更新」；检查上游、导入源包、重并入、日志、卸载收进行内「更多」。
- 快捷入口改短名（统一前端 / 聚多多 / 影视源 / LX 音乐），手机端 2 列；工具栏在平板压成一行，手机搜索独占一行、动作与刷新提示同一行。
- 修复玻璃工具栏自建层叠上下文导致「更多」下拉被聚合卡盖住的问题；菜单只在展开时渲染。

### HentaiPark 源库绑定
- `adult` 绑定 `https://github.com/twobirdsfly/Hentai-Park`，只同步 `assets/sources` 与 `assets/runtime/park_runtime.js`，不把 Flutter/Rust 客户端整包覆盖到 Node 服务。
- 上游配置新增 `paths`（仓库路径 → 模块路径）和 `mirror`（源库镜像）：镜像更新以上游为准，仍会停服务、整份备份、失败按文件回滚；本地新增但上游没有的源文件保留。
- 首次绑定会把旧快照对齐到当前 HEAD；之后远程有新提交时，模块卡显示「更新」，也可以打开「自动更新（源库覆盖）」。
- 管理台新增「同步源库」，本地手动改过源文件后可用上游覆盖；普通模块仍沿用「本地改过不覆盖」的三方对比。
- 实测同步 102 个源插件 + runtime，子服务 102/102 加载成功，`/sub` 出 68 个可浏览站源；启用 `adult` 后 `/t4-adult.json` 返回 200，停用后恢复 403。

### 接口页重做
- 删掉「对壳子 / 播放器」「对脚本 / 自研前端」两段静态路由清单，也删掉每个模块卡里重复的 `/t4.json` 行。
- 壳子地址按用途收成 6 条：`T4 主配置` 合并 DSPlayer / TVBox / 影视仓 / 猫影视；`圣人配置`、`CMS`、`直播频道表`、`统一前端`、`DSPlayer 电视源包` 各一条。
- 模块入口只保留模块自己的前端/接口（聚多多、影视源、弹幕、LX 音乐），源数量用标签显示；产出的源统一进主 T4，不再逐条贴地址。
- 顶部改成单端口网关 Hero：`GATEWAY // 7788`、源总数、模块入口数、唯一端口和一个 CSS 端口环；不再是文字堆叠。
- 手机、平板、桌面分别 1 / 2 / 3 列，1920 宽不会出现 5+1 断行；复制和打开按钮在手机上抬到 36px。

### 接口与命令
- `POST /api/v1/modules/:id/upstream/check|update|auto`
- `node src/index.js module upstream <id> check|update|auto on|off`
- 文档：`docs/15-模块上游更新.md`

### 验证
- `npm test` 163 / 163；`lint` 178 文件；`check-ui` 264 id / 240 refs / 81 calls / 133 routes；`check-arch` 273 imports / 8 modules。
- 模块页在 320 / 390 / 768 / 1024 / 1440 宽无横向溢出；工具栏与行内「更多」均可展开。
- 接口页在 320 / 360 / 390 / 768 / 1024 / 1440 / 1920 宽无横向溢出；壳子 6 卡、模块 4 卡；复制按钮点击后提示「已复制」。
- 实测检查 `danmu`、`music` 上游均能完成绑定；本地旧快照/补丁被标记为 `modified`，没有被覆盖。

## v3.2.2

修复 Android arm64 / DSPlayer 上音乐子服务因原生绑定缺失反复重启的问题。

### 问题
- `lx-music-sync-server` 顶部直接 `require('music-tag-native')`；Android arm64 包内没有 `music-tag-native.android-arm64.node`，也没有 `music-tag-native-android-arm64` 可选包，子进程启动即抛 `MODULE_NOT_FOUND`，supervisor 连续重启。

### 修复
- 发布包补入 `music-tag-native-android-arm64@0.2.5`（1.5MB，aarch64 ELF），DSPlayer 的 Node 24 arm64 可直接加载。
- `fileCache.js` 的标签库改为可选加载：真缺原生绑定时只打印一次降级提示，歌词/封面落外置文件，播放与同步不受影响，不再让整个音乐子服务崩掉。
- 子项目 `package.json` 声明 Android 可选依赖，重新安装依赖时不会丢。

### 验证
- `node --check` 通过；模拟移除 Linux 原生包时 `fileCache.js` 能加载并打印降级提示。
- 重新构建 v3.2.2 双包后实测绿色包启动、代理鉴权与无源包 0 源。

## v3.2.1

这一版只改手机端可读性与状态语义，不扩功能。

### 手机源卡
- 失败原因标签从青色改为红色警示，和“异常”状态不再互相打架。
- 源卡操作按钮抬到 34px 高，间距 6px；复选框 18px，拇指更容易点中。
- 源名 14px、状态小字 9px，长文案允许换行，不再挤成一条细线。
- 只作用于 `max-width:900px`，桌面表格密度不变。

### 视觉验证
- 用 headless Chromium 在 390×844 真实视口截图检查源池首屏与源卡列表，确认无横向溢出；1440×1100 检查桌面首屏。
- 截图只用于本地验收，没有改布局结构。

### 验证
- `npm test` 152 / 152；`lint` 175 文件；`check-ui` 256 id / 233 refs / 78 calls / 130 routes；`check-arch` 269 imports / 8 modules。

## v3.2.0

这一版收掉最后一个公开面缺口：配置口令后，媒体代理也要求鉴权，同时解决播放器丢 query 导致 HLS 分片全裂的问题。

### 代理鉴权
- `/proxy` 不再从鉴权中豁免；配置 `server.token` / `WANYUAN_TOKEN` 后，图片、视频、播放列表都必须带口令。
- 新增 `src/core/proxy-path.js`：支持 `/proxy/<token>/...` 路径式口令。
- HLS 相对地址改写成 `/proxy/<token>/<URL 编码后的绝对地址>`：口令和真实地址都在路径里，播放器按 base 拼相对路径或丢掉 query 都不会裂，也不依赖全局 `recentBases`，多路同时播放不会串片。
- `GET /proxy/<token>/x.m3u8` 这类旧兜底仍保留；`/proxy?url=...&token=...` 继续可用。
- 阅读器对旧缓存里没有口令的 `/proxy` 地址自动补 token。

### 文档
- 修正 API 文档默认监听为 `127.0.0.1`；补充 `/proxy/<token>/...` 口令形态。
- 架构文档同步代理鉴权与 HLS 路径改写说明。

### 验证
- `npm test` 152 / 152；`lint` 175 文件；`check-ui` 256 id / 233 refs / 78 calls / 130 routes；`check-arch` 269 imports / 8 modules。
- 真机服务实测：无口令 `/proxy` 返回 401；错误口令 401；`/proxy/<token>/https%3A%2F%2Fexample.com` 返回 200。

## v3.1.0

这一版不扩功能，做“把边界收紧、把代码拆顺、把手机操作补齐”的维护性升级。

### 代码结构
- 代理地址与凭证策略从 `src/core/gateway.js`（892 行）拆到 `src/core/proxy-policy.js`；网关保留同名再导出，旧调用方不需要改。
- 新增 `src/core/module-env.js`：模块子进程不再默认继承 `WANYUAN_TOKEN`、AI Key、`WANYUAN_PROXY`、`HTTP(S)_PROXY`、常见 `*_TOKEN/*_API_KEY`；manifest 显式声明的变量仍可覆盖。
- `config/repairs/` 加入忽略规则，修复归档不再出现在 `git status`。

### 安全边界
- API 的本地文件导入（`POST /api/v1/sources` 的 `file` 字段）只允许应用目录或 `WANYUAN_IMPORT_DIRS` 显式追加的目录，并在读取前做 `realpath` 校验；CLI 导入仍可直接读任意用户指定文件。
- 新增 `test/local-file.test.js`、`test/module-env.test.js`，分别证明目录外文件被拒、子进程环境已脱敏。

### UI
- 导入预览在表头之外增加常驻“全选/取消全选”按钮，手机上表头被卡片布局隐藏时仍能一次勾选；按钮带 `aria-pressed` 状态。

### 验证
- `npm test` 148 / 148；`lint` 173 文件；`check-ui` 256 id / 233 refs / 78 calls / 130 routes；`check-arch` 267 imports / 8 modules。
- 尚未做浏览器视觉验收；UI 结论来自源码、接线检查和已有移动端样式。

## v3.0.0

这一版不扩源，按审查问题收口“能安全地长期自用”：本地启动默认不暴露、代理不再把凭证带到任意站点、远程拉取有边界、体检判定统一、T4 key 不再碰撞、导入预览与入库绑定同一份快照。

### 安全启动与凭证边界
- 默认监听改为 `127.0.0.1`；非回环地址 + 空 token 直接拒绝启动，`src/index.js` 与 `src/server/app.js` 两处入口都校验，避免只防 CLI。
- `README` 的手机/局域网启动命令改为显式 `WANYUAN_HOST=0.0.0.0 WANYUAN_TOKEN=...`；`install/start.sh` 生成的 `.env` 仍走局域网 + 口令。
- 代理解析后的上游请求按源站域名过滤请求头：同源/子域/显式 `mediaHosts` 保留 Cookie、Authorization 和自定义密钥；跨域只保留 `User-Agent`、`Accept`、`Accept-Language`、`Referer`，不再复用内置源的 `HttpClient`。
- 模块 WebSocket 接入主鉴权；`proxyUpgrade` 支持函数端口并清理客户端断开后的上游连接。

### 交付与文档
- 发布包 `config/sources.json` 的默认监听改为 `127.0.0.1`，避免首启因 `0.0.0.0` + 空口令被安全启动检查拒绝；`install/install.sh` 仍会生成 `0.0.0.0` + 随机口令的 `.env`，手机/局域网访问不受影响。
- 移除 README 与部署文档中“仓库自带 Dockerfile / docker compose 可直接起”的表述；当前发布包不含这些文件，避免用户照着命令撞空。

### 远程拉取与导入
- 新增 `src/core/safe-fetch.js`：手动处理 30x，每一跳校验公网地址，最多 5 跳，响应体默认 16MB 上限，跨 origin 重定向剥离凭证头。
- 预览、URL 导入、TVBox JS 站点、注册表 URL 水合、入库可达性检查统一走受控拉取。
- `/api/v1/sources/preview` 返回 `planId` 与 15 分钟快照；`/batch` 优先按 `planId` 取快照，支持 `selectedIds`，过期返回 410，避免预览后输入被改却静默入库。
- 管理台预览表支持逐条勾选、全选、选中计数；修改输入立即作废旧计划；过期提示重新预览。

### 体检与 T4
- 新增统一 `probeVerdict`：`alive`/`slow` 可用（`slow` 降级），`empty`/`timeout` 不可用；只有 `dead` 进入删除队列，避免把“暂空/超时”误删。
- 批量复检分开统计明确不通、慢/降级、暂空、超时待重试。
- T4 `api` 使用最终加长后的 key，修复 8 位短 key 碰撞导致反查串源。

### 验证
- `npm test` 143 / 143；`lint` 169 文件；`check-ui` 255 id / 232 refs / 78 calls / 130 routes；`check-arch` 264 imports / 8 modules。

## v2.9.9

这一版不再扩源，而是把交付收敛成两个明确的包：**绿色包**（带出厂源，开箱能出 T4）和**无源包**（干净壳子，0 源、0 体检、0 仓库，源自己导）。DSPlayer 插件包不再作为常规发布物。

### 构建体系
- `scripts/build-portable.sh` 增加 `--no-sources`：不复制 `examples/`、`vendor/collections/`，不复制猫源 / 直播 / 订阅配置，`repo.json` 与 `sources.runtime.json` 都写成空数组。
- 无源包把 `packs-cn`、`adult`、`music` 以及所有 `sourceExport` 模块默认设为 `enabled:false`；`ensureMusicSource()` 也会尊重 `music` 模块开关，不再偷偷补内置音源。
- `package.json` 增加 `pack:nosource` 与 `pack:release`；以后一次发布固定产出：
  - `dist/wanyuan-<version>-green.zip`
  - `dist/wanyuan-<version>-nosource.zip`
- README、`使用说明.md`、`docs/08-部署与运维.md` 的安装路线同步改为「绿色包 / 无源包 / Docker」，移除 DSPlayer 插件包作为常规安装路线的说明。

### 无源包实测
- 解压启动：`/t4.json` 的 `sites:0`、`lives:0`；`/api/v1/sources` 返回 0 条；启动日志不再出现“已装载内置音乐音源”。
- 包内不再带 `config/iptv.json`、`config/catvod*.json`、`config/subscriptions.json`、`examples/`、`vendor/collections/`；`repo.json` 与 `sources.runtime.json` 均为 0 条。

### 验证
- `npm test` 124 / 124；`lint` 163 文件；`check-ui` 254 id / 231 refs / 78 calls / 130 routes；`check-arch` 257 imports / 8 modules。
- 绿色包 303 条源 / 303 条体检，启动后 `/t4.json` 142 个 sites；无源包 0 条源 / 0 条体检，`/t4.json` 0 个 sites、0 个 lives。

## v2.9.8

这一版继续压“假可修”：Python 源请求失败不再被包装成 `'str' object has no attribute 'json'`，而是保留 HTTP 状态、URL 和响应开头；源池行也优先展示真实错误，而不是只显示阶段名。

### 诊断透传
- `TextResponse.json()` 区分请求失败（status=0）和响应非 JSON 两种情况；错误里带 URL、状态码、响应字节数和开头片段。
- `fetch()` 失败返回可继续当空字符串用的占位 Response，源站代码不会被 `None` 打断，但 `.json()` 会给出真实上游原因。
- 归因层把「上游请求失败 / 上游返回非 JSON」归入网络类，不再送进可修规则队列。

### 源池可解释性
- 源池条目的 `detail` 优先显示 `row.error`，其次才回退到阶段名；`ppx`、`mifun动漫` 不再只显示“未过：search”。
- Python 复测结果：`ppx` 显示 `MissingSchema`，`mifun动漫` 显示 `HTTP 500 + 响应开头`；两条从可修规则改判到待重试。
- `木兮` 从脚本异常改判为搜索超时，`youtube` 保持代理失败；`哔哩` 的 HTML 反爬响应也被还原为“上游返回非 JSON”，从可修规则改判到待重试；`星芽短剧` 仍保留在可修规则队列，等待源侧修复。

### 队列变化
- 可修规则 24 → 20；待重试 39 → 43；可信出源仍为 143，异常 290 不变。
- 处置分布：可修规则 20、补凭证 123、待重试 43、站点侧 68、待复核 36。

### 验证
- `npm test` 124 / 124；`lint` 163 文件；`check-ui` 254 id / 231 refs / 78 calls / 130 routes；`check-arch` 257 imports / 8 modules。
- 绿色包 303 条源 / 303 条体检；DS 包 318 条源 / 318 条体检。

## v2.9.7

这一版不再只加按钮，而是把“修得动”落到真实源样本和运行时兼容层：4 条源真正恢复，Python/drpy2 的报错不再被兼容层吞掉。

### 真实源修复
- 目录修复：`legado-思兔小说-台湾小说网-twkan-cc-22e9b9`（1677 章）、`legado-速读谷-08c767`（151 章）、`legado-追书网-aee998`（60 章）写入选择器后通过真实目录复核。
- 正文修复：`legado-txt520小说网-fc3c49` 写回 `.content`，正文 4166 字；失败自动回滚并保留快照。
- `repairToc` 从“只验第一条正文”改为最多验证 4 条样本，避开目录首条广告/最新章节造成的误判。
- 新增确定性 `repairContent` / `probeContentSelectors` 与 `POST /api/v1/sources/:id/repair-content`，只对 Legado 生效，写回后用真实 `gateway.content` 复核。

### Python 运行时
- `host.py` 的 `call()` 改用 `inspect.signature` 判断参数个数，只有签名不匹配才裁剪参数；源方法体内部抛出的 `TypeError` 原样上报，不再被误判成“参数太多”后吞掉。
- 保留 `TextResponse` 的字符串/Response 双兼容；fetch 失败仍返回可诊断错误，不把空串伪装成成功。

### drpy2 兼容
- 沙箱补 `setResult()` 回传，`home/category/search/detail` 都能读取 `ctx.__result`，不再把老源的结果丢掉。
- 补 `MY_PAGE / MY_CATE / MY_FL / KEY / HOST / MY_URL` 与同步 `get/post` 别名；缺少这些全局时的 `ReferenceError` 改为按真实阶段报错。
- 分类页把 `classId` 同步进 `MY_CATE`，避免筛选页拿到空分类。

### 当前运行态
- 全池 448、注册源 437、体检 437/437；默认可信出源 143；异常 290。
- 处置分布：可修规则 24、补凭证 123、待重试 39、站点侧 68、待复核 36。
- `/t4.json` 默认出源 143 条。

### 验证
- `npm test` 124 / 124；`lint` 163 文件；`check-ui` 254 id / 231 refs / 78 calls / 130 routes；`check-arch` 257 imports / 8 modules。
- 复测 Python 脚本异常源：`mifun/ppx` 的 `'str' object has no attribute 'json'` 已能定位到源侧 host/extend 缺失；`星芽` 的 `NoneType` 不再被误报成参数错误。
- 复测 drpy2 老源：`腾腾/腾讯视频/电影港` 的 `setResult`、`MY_CATE`、`HOST` 未定义错误已消除，剩余 0 条目归入待复核，不再伪装成脚本崩溃。

## v2.9.6

这一版把 v2.9.5 的“处置队列”接到真正能执行的按钮：补凭证能批量注入请求头，待重试能一键重跑。

### 通用请求头凭证
- 新增 `HEADER_CREDENTIAL_ENGINES` 与 `canUseHeaderCredentials()`：Legado / Legado RSS / TVBox JSON/XML/PY / Drpy2/3 / Spider / builtin-cms 都可以保存 Cookie、Authorization 或站点自定义 token。
- `GET/PUT/DELETE /api/v1/sources/:id/credentials` 对上述引擎开放请求头凭证；邮箱密码登录仍只保留 Legado，避免把 login_api 流程套到没有统一登录协议的源上。
- 非 Legado 源保存请求头时只补运行时 `headers`，不篡改用户原始规则；首次保存保留 `baseHeader`，清除时能回到原来的 UA / Referer，而不是把整组头清空。
- 源池条目新增 `headerCredential`；每条源行内出现「凭证 / 已注入」按钮，不再要求源必须有 `loginUrl` 才能操作。
- 多选源后出现「批量凭证」：弹层只保留 Cookie / 请求头输入，逐条串行写入，避免一次把上百条源的 gateway 缓存同时打爆。
- 当前 121 条补凭证源中，430 条注册源具备请求头注入能力；121 条 auth 源可以批量粘贴同一组令牌，不再只能一条条点。

### 网络异常一键重试
- 质量闸门选中「待重试」后，主按钮从「处理 N 条异常」切换为「重试 N 条」。
- 复用 `/health-report?refresh=1&ids=...`，按 8 条分批串行提交；服务端快检并发仍为 4，不新增后端端点。
- 每批写回体检结果，失败批次继续跑，不因单个 502 中断整轮；完成后刷新源池并提示恢复 / 仍异常数量。
- 实测把网络队列从 45 压到 39：1 条恢复为可用，5 条改判到可修规则 / 补凭证 / 待复核，剩余 39 条继续留在重试队列。

### 当前运行态
- 全池 448、注册源 437、体检 437/437；默认可信出源 139；异常 294。
- 处置分布：可修规则 34、补凭证 122、待重试 39、站点侧 68、待复核 31，合计 294。
- `/t4.json` 默认出源 139 条。
- 绿色出厂包 303 条源 / 303 条体检 / 默认 T4 138 条；DS 包 318 条源 / 318 条体检（包内只覆盖出厂源，启动后模块补源会重新进入未测）。

### 验证
- `npm test` 120 / 120；`lint` 161 文件；`check-ui` 254 id / 231 refs / 78 calls / 129 routes；`check-arch` 257 imports / 8 modules。
- `.verify/v296-bulk-credential.mjs`：补凭证筛选 121 条；选中 2 条后出现「批量凭证」，弹层只留 Cookie 输入、隐藏邮箱密码与删除按钮；待重试筛选 44 条并显示「重试 44 条」；390 宽度无横向溢出，无 pageerror / console error。
- `.verify/v296-retry-run2.mjs`：实际重跑 43 条，进度 0/43 → 32/43 → 完成；无 pageerror / console error。

## v2.9.5

这一版不再把 295 条异常当成一种红，而是分成五条工作队列；补凭证的 121 条再拆成可登录 / 需手填 / 已失效。

### 处置分流
- 新增 `DISPOSITION` 与 `dispositionOf()`：`fix_rule`（可修规则）、`credential`（补凭证）、`retry`（待重试）、`site`（站点侧）、`review`（待复核）、`capability`（壳子不支持）。
- 失败原因到处置动作一一映射；`auth` 无论是否同时有正文空，都先进补凭证队列，不污染 32 条规则修复队列。
- `/health-report` 新增 `dispositionSummary`；`/api/v1/pool` 每个失败源新增 `disposition / dispositionLabel`，`stats.byDisposition` 返回处置分布。
- 管理台质量闸门改为先展示处置 chips：可修规则 32 / 补凭证 121 / 待重试 45 / 站点侧 68 / 待复核 29；点一下直接筛到对应队列。
- 选中「补凭证」后再展开凭证子类：`可登录 / 需手填令牌 / 凭证失效`；API 同步返回 `remedy / remedyLabel` 与 `stats.byRemedy`。
- 源清单行内失败标签追加凭证子类，例如「需令牌/登录 · 需手填令牌」，不用点进详情才知道下一步。

### 当前运行态
- 全池 448、注册源 437、体检 437/437；默认可信出源 138；异常 295。
- 处置分布：可修规则 32、补凭证 121、待重试 45、站点侧 68、待复核 29，合计 295。
- 凭证子类当前为需手填令牌 121：这批源没有 `loginUrl`，也没有已保存凭证；下一轮才做批量令牌入口，不伪造“可登录”数量。
- `/t4.json` 默认出源仍为 138 条。

### 验证
- `npm test` 119 / 119；`lint` 161 文件；`check-ui` 254 id / 230 refs / 78 calls / 129 routes；`check-arch` 257 imports / 8 modules。
- `.verify/v295-disposition.mjs` 实测：首屏 5 个处置 chips；补凭证筛选匹配 121 条；需手填令牌子筛选仍匹配 121 条；可修规则筛选匹配 32 条；390 宽度无横向溢出，无 pageerror / console error；24 组尺寸回归 24/24。

## v2.9.4

这一版把「295 条异常」从一团红字拆成能解释、能筛选、能行动的原因。

### 失败归因
- 新增 `classifyFailure()`：`auth / webview / network / script / toc / paging_param / paging_site / content / empty / detail / unknown`。
- 体检报告新增 `failureSummary`，按数量倒序返回原因、标签和下一步动作。
- 源池 API 每个失败源新增 `failure / failureLabel`，`stats.byFailure` 返回原因分布。
- 管理台质量闸门新增原因 chips（需令牌 / 翻页 / 网络 / 首屏空等），点击直接筛到对应异常；源清单新增「异常原因」筛选组和行内原因标签。
- 修掉旧报告里 153 条「红了但没 fail」：现在即使首屏为空也会补 `home`，不再出现没有归因的红源。

### 说明
- 归因只解释失败，不会把失败源放回默认 T4；`auth` 类需要补凭证，`paging_site` 多数只能换源，`script/toc/content` 才是可修规则。
- 当前运行态：注册源 437 条，体检覆盖 437/437；默认可信出源 138 条；异常 295 条，其中需令牌/登录 121、站点翻页不可用 68、站点/网络异常 45、首屏无内容 24。
- `npm test` 116 / 116；`lint` 161 文件；`check-ui` 253 id / 229 refs；`check-arch` 257 imports / 8 modules。

## v2.9.3

这一版把上一版留下的两个硬缺口补上了：**体检覆盖不再是 44%**，管理页也有了真正的脚本 CSP。

### 质量闭环：全量深检
- 对 246 条未测源跑深度体检（首屏 / 搜索 / 翻页 / 详情 / 正文），注册源覆盖从 191/437 提到 **437/437（100%）**。
- 本轮结果：可信出源 **107 → 138**，异常 295，注册源未测 **0**；`/t4.json` 默认出源同步为 138 条。
- 深度体检会把“首屏能开、第二页重复、正文空”的源判为失败，所以异常数明显上升；这不是新坏源，是旧报告没测到。
- 源池新增 `registryUntested`：质量闸门只补测注册源，直播 / 猫源的“未体检”不再变成「补测 0 条」死按钮。

### 安全基线
- 管理页改为 **nonce CSP**：`script-src 'nonce-…'`，不再给脚本开 `unsafe-inline`；样式因大量内联 `style` 属性暂留 `style-src 'unsafe-inline'`。
- 新增 `X-Content-Type-Options: nosniff`、`Referrer-Policy`、`Permissions-Policy`、`X-Frame-Options: SAMEORIGIN`。
- 清掉页面里两个 `javascript:void 0` 伪链接，改成 `href="#"` + 原事件里的 `preventDefault()`；CSP 下页面无控制台报错。
- 新增两条安全回归测试，锁住“脚本 nonce”和“页面不再出现 javascript:”。
- 修复打包脚本仍读旧 `.runtime/health.json` 的问题：现在优先读 `config/health.json`，绿色包 303/303、DS 包 318/318 都带上最新体检。

### 基线
- `npm test` 113 / 113；`lint` 161 文件；`check-ui` 250 id / 226 refs / 78 calls / 129 routes；`check-arch` 257 imports / 8 modules。
- 24 组尺寸审计 24/24；CSP 下 1440 / 390 首屏加载无 pageerror、无 console error。

### 说明
- 全量体检是运行态结果，随包带上当前 `health.json`；新装仍然先体检再出源，不会因为包里带了旧报告就放行未知源。
- 295 条异常里包含大量需要登录 / 需要 WebView / 站点已经失效的源；下一步是把它们按「可修 / 站点侧 / 架构跑不了」分流，而不是继续堆数量。

## v2.9.2

这一版只做一件事：把“玻璃液态感”从叠特效，收成一套能解释的材质系统；同时把首屏的可信率变成一眼能读的质量环。

### 首屏：质量环
- 主卡新增 `#poolQualityRing`：绿=可信、红=异常、灰=未测，三段直接对应 T4 闸门口径，不再只靠一根细进度条。
- 环内显示可信率，环外副文案改成 `107 / 448` 的绝对量，避免同一个 24% 出现两次。
- `aria-label` 同步完整口径：可信多少条、异常多少条、未测多少条。

### 玻璃：从雾光堆叠到 Glass Engine
- 新增 `--glass-blur / --glass-sat / --glass-bright / --glass-fill / --glass-edge` 等 token，三套皮肤共用一套材质参数。
- 首屏 Bento 收掉之前相互打架的紫色多层渐变，改成：冷色折射底 + 局部高光 + 细亮边；背景雾光只保留一层环境光。
- 用 `conic-gradient` + `mask-composite` 做 1px 折射边，替代普通边框；`::after` 镜面高光跟随指针位置。
- 指针倾斜只作用于首屏 Bento，最大 1.4°，表格 / 筛选 / 按钮不倾斜；触摸设备、`prefers-reduced-motion` 下自动关闭。
- 390 / 320 宽重新压过：质量环缩到 72 / 64，数字与环不互相挤占；24 组尺寸审计 0 横向溢出、0 控制台报错。

### 基线
- `npm test` 111 / 111；`lint` 161 文件；`check-ui` 250 id / 226 refs / 78 calls / 129 routes；`check-arch` 257 imports / 8 modules。
- 体检覆盖仍是 191/437（44%），253 条未测没有在这一版被“跑完”；质量条仍保留「补测 N 条未测」入口。

## v2.9.1

这一版修的是 v2.9.0 里最容易“说得好听”的一处：**未测源被算进了可信出源**。默认出口现在只认有正向体检证据的源，不再拿“没被判失败”冒充“可用”。

### 质量口径收紧
- 新增 `isTrustedQuality()`：`playable / readable / searchable / degraded` 才算可信；`untested / failed / disabled` 一律不进默认 T4 / DS 配置。
- `/t4.json` 与 `/json/all|config|index|pure|adult.json` 的默认排除集合从 `failingSourceIds()` 换成 `untrustedSourceIds()`，未测源也排除；`?quality=all` 仍可看全量。
- 没有任何体检记录时同样全部排除，避免“新装即全量”把未知源直接推给壳子；首次使用先体检，或显式 `?quality=all` 排障。
- 源池 `trusted` 统计与 T4 闸门共用同一口径，管理台不再出现“可信数字”和实际出源数量对不上。
- 质量条新增「补测 N 条未测」：直接切到智能页的未测范围，按 20 条一批深检；异常源仍保留「处理 N 条异常」。
- `npm test` 111 / 111；新增可信质量断言，防止 `untested` 回潮。

### 说明
- 默认 T4 站点数会从 267 降到约 107（开发态 448 条源里，真正有正向体检证据的纯净注册源只有这些）。这不是砍源，是把“入库”和“能出”分开。
- 体检覆盖仍只有 191/437（44%），所以“补测未测”是这一版最重要的行动入口。

## v2.9.0

这一版把「能出源」推进成「默认出可信源」，同时把源池从「类型大杂烩」拆成内容类型 + 独立频道两层。没有用大改版掩盖问题：质量闸门、体检覆盖、SSRF 防线和 Git 基线先落地，视觉继续沿用 v2.8 的玻璃语言，只把行动入口提到该在的位置。

### 可信出源
- 新增 `src/core/quality.js`：把体检行翻译成 `可用 / 可读 / 仅检索 / 降级 / 未测 / 失败 / 已停用`，没有体检记录不再默认当成可用。
- `/t4.json` 与 `/json/all|config|index|pure|adult.json` **默认排除体检明确失败的源**；排障用 `?quality=all` 看全量，`only_working=1` 保留兼容。
- 单源 `/json/<key>.json` 不套闸门，避免用户点名单条却拿到空配置。
- 源池统计新增 `byQuality`、`byChannel` 与 `health` 覆盖信息；管理台显示「体检 191/437（44%）· 结果已过期」，不再把不完整样本当全量结论。
- 质量闸门从 KPI 小数字提升为源清单顶部的行动条：显示拦截数量、体检覆盖，并提供「处理 N 条异常」直达筛选。
- 源池主指标改为「可信出源」：首屏大数字只显示实际能进入默认出口的注册源，全池总量、纯净/圣人拆分和体检覆盖退到副文案；「448 条」不再抢主视觉。
- `/api/v1/pool`、`/api/v1/sources` 同步返回 `quality / qualityLabel`。

### 信息架构
- 圣人从内容类型里拆成独立「频道」筛选：`纯净 / 圣人` 与 `阅读 / 影视 / 直播`、`书籍 / 漫画 / 听书 / 影视 / 猫源…` 正交。
- 圣人源不再强行标成「圣人类型」，真实类型仍按 mediaType 归到书籍 / 漫画 / 影视；表格增加「圣人」频道标签，类型与频道不再互相抢数字。
- 手机端筛选甲板保留三组筛选，但默认收起；质量条在手机上按钮独占一行。
- 手机源池行改成名称 → 状态 → 操作的块级卡片流，状态不再被挤进固定宽度的表格列，`paging / detail` 失败项可以完整换行。

### 安全 / 工程
- 新增 DNS 级 SSRF 校验 `assertPublicUrl()`：`/proxy` 和媒体流每一跳都解析域名并拒绝回环、内网、链路本地、CGNAT、保留段；`localtest.me`、`metadata.google.internal` 这类别名不再只靠字符串绕过。
- 初始化 Git 基线，新增 `.gitignore`：`dist / .verify / vendor / node_modules / 运行态 config / 凭证 / 日志 / Python 缓存` 不进入版本库。
- 测试新增质量、频道、配置闸门、SSRF 四组护栏；`npm test` 111 / 111。

### 仍未完成
- 体检只覆盖 191/437，且结果已过期；这一版只把真相显示出来，没有伪造「全量已测」。
- 管理台 CSS 仍是追加式覆盖，当前液态玻璃是「动态光斑 + 镜面扫光 + 高光边缘」的近似实现，真正基于背景折射的光学层和 token 化留到下一阶段。
- 已完成 6 页 × 4 尺寸（1440 / 1024 / 390 / 320）共 24 组截图审计：横向溢出 0、控制台报错 0；移动端仍有信息密度偏高的问题，但已不再出现状态文字被列宽截断。
- README 的旧「已验证」数字保留为历史记录，新的基线以本版测试输出为准。

## v2.8.1

这一版不继续堆视觉，做的是「术语统一 + 字体换代 + 代码收口」：先把管理台里外不一致的称呼统一，再把字体换成可长期自托管的 MiSans / JetBrains Mono，最后把重复的时间格式实现收进核心工具。

### 术语统一
- 管理台、分类字典、模块清单、使用说明中的「成人源 / 成人出口 / 成人专区」统一显示为「**圣人源 / 圣人出口 / 圣人专区**」。
- 内部 `adult` 模块 id、`channel=adult`、`/t4-adult.json`、`/json/adult.json` 全部保留，老配置与老壳子地址不用改；内容判定词也保留真实语义，避免误判源。
- README 增加术语说明：圣人源只是显示名，技术层仍是 adult 通道。

### 字体
- 自托管 **MiSans VF 5.0.0**（中文正文/标题，Apache-2.0）与 **JetBrains Mono**（编号/地址/指标，SIL OFL 1.1），不依赖 Google Fonts 或 jsDelivr。
- 新增 `/admin/fonts/<name>` 静态路由：只放行字体目录的 `.css` / `.woff2` / `.txt`，拒绝 `..` 目录穿越；woff2 长缓存，CSS 每次回源。
- 管理台标题减重、数字改用 JetBrains Mono + tabular-nums，表头字距收紧；手机端字号不放大，保持原有断点。

### 代码质量
- 新增共享 `fmtClock()` / `fmtShortTime()`，删掉巡检与侧栏时钟各自重复的 `pad()` 实现。
- 字体资源从内联 CSS 中拆出，管理台 HTML 不再因字体 base64 膨胀；构建包直接带字体目录。
- 补 `readAdminFont()` 单测，覆盖正常字体、CSS、目录穿越与不存在文件。
- `npm test` 102 / 102；lint 161 文件、check-ui 242 id / 218 引用、check-arch 254 条跨层 import 继续全绿。

## v2.8.0

把 v2.7.19 的「只有顶部换材质」推进为一轮完整的控制台重构：先聚合信息架构，再把全后台统一成科技暗色、玻璃材质与可切换皮肤，最后修掉手机端状态徽标、直播表、影视工具条等具体拥挤点。

### 信息架构聚合
- 导航改名：`阅读` → `源库`，`智能` → `AI`；页头统一 `01 / SOURCE POOL`、`02 / LIBRARY INDEX`、`03 / CINEMA`、`04 / LIVE GRID`、`05 / NEURAL`、`06 / SYSTEM`。
- 源池：新增工作区头（kicker + 源清单 + 计数）与右侧集中动作（体检 / AI 分类 / 刷新）；搜索、状态、筛选收紧为一行；板块与类型收进可折叠筛选甲板；表格压成「选 / 源 / 元信息 / 状态 / 操作」，引擎、板块、分类合进源信息。
- 源库：同样加工作区头与刷新 / 导入源；质量筛选、搜索、批量动作分层；表格压成「启用 / 源 / 元信息 / 状态 / 操作」，行内不再重复展示引擎徽标。
- 直播：工作区头集中全部测速 / 重拉 / 添加源；搜索与排序单独一行；表格列改为「上游 / 频道 / 线路 / 可用·已测 / 启用·操作」，状态列不再被开关挤掉。
- 影视：新增默认收起的「外部接口」折叠，猫源卡片与站点表提前；站点表从 6 列压到「站点 / 猫源·KEY / 状态·耗时」，去掉全为「—」的分类列；手机改卡片流。
- AI：四个面板加 `01 / 02 / 03 / 04` 步骤号，修复与技能并排，桌面不再出现两块整宽面板下半屏空白；手机仍纵向排列。
- 系统：保留模块树，模块、接口、自动化三个二级页不变。

### 主题与全局指令
- 三套皮肤：`aurora` 极光（冷青 #57e0ff + 电紫 #9b8cff）、`obsidian` 黑金（#e3bd7b + #ff8f5a）、`neon` 霓虹（#b8ff3d + #00e5ff）。
- 右上角三点即时切换，`Alt+1 / 2 / 3` 同样可用；主题写入 `localStorage["wy.skin"]`，刷新不丢。
- 新增全局指令台：`⌘K / Ctrl+K`、顶栏「指令」或非输入态 `/` 打开；支持搜索、↑↓、Enter、Esc，覆盖导入源、同步上游、全量探活、源池体检/AI 分类、AI 造源/修源、直播测速、猫源探活、模块启动与三套主题。
- 移动端筛选从常驻改为抽屉：默认收起，点「筛选」展开，按钮变「收起筛选」；指令入口从右下 FAB 收到顶栏，避免压住表格。

### 视觉层
- 全后台统一暗色玻璃：顶栏、侧轨、工作区、表格、卡片共用 `--sk-*` 变量；背景加极淡工程网格与暗角，主卡保留冷光 / 金 / 霓虹三套高光。
- Bento 断点重排：>1280 三列；901–1280 主区 + 类型 + 侧卡；≤900 侧卡隐藏、主区纵向；手机指标 3 列，≤360 再缩一档。
- 表格行高 54、等宽大写的表头、状态左缘色线、首个行操作描边其余文字；手机全部转卡片流，避免横滑找列。

### 修复
- 手机源库状态徽标不再绝对定位叠字：可用 / 翻页 / 搜到 / 字数改成可换行的右对齐小组。
- 直播最后测速在手机上用 14px 保住完整日期时间；320 源池五个 KPI 允许换行。
- 影视手机工具条三动作一行、排序占满整行；1024 直播上游改卡片流，频道列不再竖排。
- 桌面不再出现重复「筛选」按钮；源池 / 源库搜索占位文案缩短，窄屏不截断。

### 验证
- `npm test` 100/100；`lint` 157 文件；`check-ui` 242 id / 218 引用 / 78 对 129 路由；`check-arch` 253 条跨层 import / 8 模块。
- Playwright 回归 1440 / 1024 / 390 / 320 × 6 页：页面横向溢出 0、控制台报错 0；320 仅源池 KPI 容器内部横滑，不是页面溢出。
- 绿色包 `wanyuan-2.8.0-green.zip` 与 DSPlayer 包 `wanyuan-2.8.0.zip` 重新构建，7799 冒烟通过。

## v2.7.19

把 v2.7.18 的 Bento 概览从「深色平面卡 + 冷光线」推到真正的液态玻璃材质，结构、数据与交互全部不动。

### 材质
- 卡片改为多层半透明紫蓝玻璃：顶部斜向高光、左上冷白光斑、右下青紫折射、底部紫色雾光。
- 增加 `backdrop-filter: blur(38px) saturate(1.75)`，外层紫色柔光与亮白 1px 边缘同时存在，形成玻璃厚度。
- 主卡、类型卡、三张小卡统一材质；类型条加粗到 6px，颜色改为参考图的紫 / 琥珀 / 薄荷 / 靛蓝，带自身辉光。
- 筛选胶囊同步做成浅玻璃，不再像纯色深底按钮。

### 兼容
- 只改 `style.css`，`page.html`、`25-pool.js`、接口与全部 id 未动。
- 320 / 390 / 768 / 1024 / 1440 截图回归；320 筛选项仍单行横滑，无页面横向溢出。
- 移动端底栏仍不受影响：玻璃模糊只加在 `main` 内的 Bento 卡，不给 `.rail` 或 `.topbar` 加 `backdrop-filter`。

## v2.7.18

参考三张 Bento 仪表盘的方向，重做总源池的「概览层」：不是把整页换成卡片墙，而是把首屏从六格数字改成「主数字 + 类型分布 + 状态小卡 + 筛选条」，表格与全部操作往下保留。

### 概览
- 主卡：源总数 + 启用/停用 + 启用率条，点主卡等价于重置筛选。
- 类型分布：书籍 / 漫画 / 听书 / 影视四根比例条，数值来自 `stats.byKind`，点条直接落到对应类型筛选。
- 状态小卡：直播上游、注册源、AI 分类三张，数据取 `/api/v1/pool` 的 `live` / `registry` / `ai` 字段。
- 筛选条：可用 / 异常 / 未测 / 停用 / 猫源五枚胶囊，保留原来的 `poolApplyKpi` 行为；手机端单行横滑，不再出现一枚孤零零掉行。
- 桌面三栏、1280 以下主卡+类型两栏、900 以下单栏；类型条与筛选仍可点，全部走原有筛选状态。

### 材质
- 主结构按第一张参考的青色线框落地：1px 冷光线、低亮玻璃、主数字冷光；类型条保留紫 / 粉 / 薄荷 / 青四色，只承担分类语义。
- 没有大面积铺金色：控制台长时间看表格，重金或重磨砂会压低对比；黑金、紫液态玻璃保留为后续可切换皮肤，不混进主界面。
- 手机端指标甲板此前已收成 3×2 紧凑块；这次概览单栏后仍保持 320 / 390 无横向溢出。

### 兼容
- 保留 `poolKpis`、`poolKinds`、`poolStatus` 等全部原 id；新增 `poolTotalCard`、`poolTypes`、`poolLive`、`poolRegistry`、`poolAiLabel` 等只做展示与快捷筛选。
- `check-ui` 230 个 id / 208 处引用 / 78 条接口调用对 129 条路由；源池类型点击、主卡重置、状态胶囊均回归通过。
- `npm test` 100/100，架构 253 条 import / 8 模块，lint 157 文件，绿色包与 DSPlayer 包重新构建。

## v2.7.17

在 v2.7.16 的侧轨控制台上继续做**布局层级**：把「页头 / 态势 / 操作 / 数据」从散装玻璃卡收成一套有顺序的工作台，不改接口与业务逻辑。

### 页头
- 顶部态势条升级为页面 masthead：`01 / SOURCE POOL` 索引眉标 + 页面标题 + 一句目的说明 + `LIVE INDEX` 状态灯，切换页签时同步更新。
- 阅读、影视、直播、智能、系统不再直接从指标甲板开始；移动端新增非吸顶的紧凑页头（英文索引 + 中文标题 + 一句话说明），源池页继续由 hero 承担，避免重复。
- 桌面页头高度 92px，标题 24px；1280 以下收至 21px，说明单行省略，不挤占表格。

### 工作台
- 源池与阅读源的操作区改成统一 `.data-shell`：工具栏、板块/类型筛选、计数行、表格共享一层外框和一条 1px 分隔线，不再是一串独立玻璃块。
- 表格在 shell 内改为低对比内嵌面板，表头背景压深；桌面保留筛选与计数的呼吸感，移动端 shell 自动退化，工具栏和表格各自成块，避免小屏出现双层边框。
- 源池 hero 增加健康分布带：可用 / 异常 / 未体检 / 已停用按真实数量分色，宽度来自接口统计，不写死。
- 手机指标甲板从 2 列 3 行收成 3 列 2 行的紧凑仪表块（≤360 回 2 列），把首屏高度还给筛选与表格。
- 修复全选、重置等 ghost 按钮被后写玻璃按钮规则盖成实心白块的问题，恢复透明底与弱化文字。

### 兼容
- 保留全部 `id`、`data-tab` / `data-sys` / `data-sub`、`__CARDS__` / `__VERSION__` 与按钮事件；`check-ui` 通过。
- 继续不移动 `#cardHost`：指标卡仍由服务端注入，不破坏各板块结构。
- 320 / 390 / 768 / 1024 / 1440 五档无页面级横向溢出，控制台无 JS error；移动端底部 dock 仍固定，`.rail` / `header.topbar` 不启用 `backdrop-filter`。

## v2.7.16

管理台从「顶部页签 + 卡片堆」重做为侧轨式赛博控制台，保留全部接口、页签和操作，不改业务逻辑。

### 结构
- 桌面端新增 248px 固定控制轨：品牌、6 个一级入口、实时时钟、运行状态与 T4 网关信号；窄桌面自动收至 226px。
- 主区新增态势条：当前页签面包屑、`LOCAL NODE` / `T4 / JSON` / `STABLE` 状态胶囊。
- 指标区改成带 `LIVE TELEMETRY` 标头的 6 列数据甲板，每格带两位序号；1280 以下自动落 3 列。
- 移动端（≤900）控制轨折叠成顶部品牌条，一级导航回到底部悬浮玻璃 dock；保持 320 / 390 / 768 三档可用。

### 视觉
- 统一黑紫深空底 + 青/紫/粉霓虹边缘 + 酸性绿状态点；大面积网格只铺上半屏，避免干扰表格读数。
- 玻璃材质统一为 18–22px 圆角、顶部高光、内描边和磨砂折射；主按钮改为青→紫→粉液态渐变，深色字提升对比度。
- 表格头改为等宽小字距、固定列宽、行悬停青色扫光；长状态文案在单元格内截断，不再把表格撑出横向滚动条。
- 收口源池、阅读源、直播三张表的列宽：桌面名称列吃剩余宽度，≤1280 隐藏次要「来源/站点」列，操作列始终完整可见。

### 兼容
- 保留全部 `id`、`data-tab` / `data-sys` / `data-sub` 约定、`__CARDS__` / `__VERSION__` / 导航占位符与按钮事件；`check-ui` 通过。
- 移动端 `header.topbar` 与 `.rail` 均不启用 `backdrop-filter`，避免 fixed 底栏被祖先包含块钉到页顶。
- 新增侧栏时钟只读本地时间，不改任何业务状态；`prefers-reduced-motion` 下停掉状态点脉冲。
- `npm test`、`node scripts/check-arch.mjs`、`node scripts/check-ui.mjs`、`node scripts/lint.mjs` 全过；320 / 390 / 768 / 1024 / 1440 五档截图验收。

## v2.7.15

移除两个 ARM64 安卓插件，两个发布包都不再携带设备专属模块。

- 删除 `app-tangqie`（番茄）与 `app-hongguo`（红果），模块总数从 10 个收回 8 个（1 套件 + 7 子模块）。
- 删除 `optional/arm64-modules/` 与 `vendor/projects/android/`（两个 ELF，24MB）；绿色包与 DSPlayer 插件包不再有这两个模块，也不再有安卓二进制。
- 构建脚本去掉「打 ARM64 包时注入可选插件」的分支；插件包只做 Node 服务打包，不再夹带设备可执行体。
- 管理台、模块文档、接入文档同步移除设备插件分组与专属说明；保留通用 `binary` 模块类型，但当前版本不内置任何设备插件。
- 回归测试移除可选插件清单用例，改为校验当前固定 8 个内置模块；`npm test` 100/100。

### 直播源
- 启用 IPTV，并接入 3 个上游：花石街直播（1050 条线路）、Newbox 直播（2548 条）、Yang IPTV。
- 花石街、Newbox 已解析入库；Yang IPTV 在云主机上被 Cloudflare 403 拦截，已登记地址并保留错误提示，换到可访问网络点「刷新」即可拉取。
- 当前直播池共 5 个上游、3719 条线路、3537 个频道；管理台「直播」页与总源池可直接看到。

## v2.7.14

在赛博霓虹之上做「液态玻璃」材质，只改视觉层，不动接口、布局和触控尺寸。

### 玻璃材质
- 顶栏、页签、精选卡、续读卡、LX 榜单、播放器、阅读器顶栏与目录统一改为磨砂玻璃：半透明底色 + `backdrop-filter` 模糊/增饱和 + 白色高光边缘。
- 精选卡、榜单台、管理台总源池增加顶部高光、斜向反光与青粉折射，深色背景上不再像普通暗卡。
- 书封、封面、主按钮、开关增加玻璃釉面高光；主按钮保留青→紫→粉液态渐变。
- 背景叠加紫、粉、青三组大面积柔光，透过玻璃面板产生液态折射感。
- 管理台指标条、源池驾驶舱、表格、模块卡、启动卡、出口卡全部换成黑紫玻璃；表格正文不发光，优先保证读数。
- 移动端底栏改为悬浮玻璃条，顶部保留高光边和当前项辉光。

### 兼容与修复
- 修复移动端顶栏 `backdrop-filter` 会把 fixed 底栏当成包含块、导致底栏钉到顶部的问题。
- 不支持 `backdrop-filter` 的旧 WebView 自动提高面板底色，避免文字对比度下降。
- 保留 `prefers-reduced-motion` 下关闭扫描光带的行为；玻璃层不引入新的持续动画。

### 验证
- `npm test` 101/101；`arch` / `ui` / `lint` 全过。
- 320 / 390 / 768 / 1024 实测无横向溢出；发现页、阅读器、音乐榜单、管理台源池与系统模块页均已重新截图验收。

## v2.7.13

前端与管理台统一换成「赛博霓虹」主题，只改视觉层，不动接口与业务逻辑。

### 配色与氛围
- 全局背景改为黑紫 `#04020d` 过渡到深蓝黑，叠加紫 / 粉 / 青三组径向光与 34px 科技网格。
- 固定扫描线覆盖层，另加一条 12–13 秒循环的极淡扫描光带；系统开启「减少动态效果」时自动关闭。
- 主强调色改为青 `#2ef2ff`、紫 `#8a5cff`、粉 `#ff4fd8`，成功状态统一薄荷绿 `#3df5b5`。

### 用户前端
- 顶栏、页签、源数胶囊、搜索与按钮统一霓虹描边；主按钮改为青→紫→粉渐变。
- 发现页精选卡改为深紫玻璃底、青色发光边框与四角霓虹括号，粉色径向光收在右上角。
- 书封悬浮、续读卡、详情海报、章节按钮、阅读器顶栏 / 进度条 / 目录选中态全部换成青粉光。
- LX 榜单：tabs、podium、前三名、榜单行选中态去掉旧金色，podium 增加透视网格底；播放器封面与收藏态同步换色。
- 标题渐变文字增加 `@supports` 回退，旧 WebView 不裁剪文字时仍是高对比冷白，不会整行透明。

### 管理台
- 指标条、工具条、源池驾驶舱、表格、徽章、开关、模块卡、启动卡统一黑紫玻璃底与青色发光边框。
- 总源池 hero 从钢蓝改为紫黑渐变 + 青粉角标 + 青色网格；选中指标改为紫粉渐变。
- 指标数字按总源 / 可用 / 异常 / 未体检分别使用青、薄荷、粉、琥珀辉光；表格正文保持不发光，避免影响读数。
- 模块卡顶部加一条青到粉的光条；表格 hover 左侧改为青色霓虹边线。

### 验证
- `npm test` 101/101；`arch` 253 条跨层 import / 8 个模块；`ui` 210 个 id / 189 处引用 / 78 条接口调用 / 129 条路由；`lint` 157 文件。
- 320 / 390 / 768 / 1024 实测无横向溢出；发现页、书籍详情、阅读器、影视、音乐榜单、管理台源池与模块页均已截图验收。

## v2.7.12

继续打磨窄屏下的排版，不动接口。

### 发现页与影视
- 320 宽发现页分区标题改为上下两行：书名/漫画标题一行，来源说明另起一行，不再挤成一条贴边的长句。
- 影视空态标题按屏宽缩放，320 宽不再把「开始」折成单独一个字。

### 管理台
- 「源管理出口」的纯净 / 成人地址改为分组两行，窄屏下不再把「成人」从中间拆开，也不会让第二个地址独自跑到最左边。
- 成人出口说明缩短为「默认关闭」，具体原因放进 `title`，窄屏出口卡不再被一行长说明撑乱。
- 模块工具条在窄屏下「全部启动」独占一行，不再在半格按钮右边留空。

### 验证
- `npm test` 101/101；`arch` / `ui` / `lint` 全过。
- 320 / 390 实测：发现页、影视空态、模块页、源池均无横向溢出，出口地址不再拆字。

## v2.7.11

这一版只打磨看得见的细节，不改接口。

### 手机端不再有「像坏了」的地方
- 听书没有封面时不再留一块黑板：统一显示带书脊边框的「听 / 暂无封面」占位，小说、漫画同样适用。
- 320 宽顶栏的源数从「一个没有含义的绿点」改为「绿点 + 344」，仍保留完整 `title`，不再和连接状态混淆。
- 模块页窄屏汇总独占一行，不再被按钮挤成「运行 / 4」两行。
- 成人出口的「成人」标签固定单行，说明文字该换行就换行，不再把两个字拆开。

### 文案
- 套件描述去掉已经删除的番茄 / 红果，只保留当前 x64 真实包含的模块。

### 验证
- `npm test` 101/101；`lint` 157 文件。
- 320 / 390 实测发现页封面占位、源数胶囊、模块页汇总均正常，无横向溢出。

## v2.7.10

x64 不再只是「隐藏」ARM64 插件，而是发布物里直接没有。

### x64 直接删，不再占位
- `app-tangqie` / `app-hongguo` 从 `src/modules/builtin` 移出，改放 `optional/arm64-modules/`；x64 源码树里不再有这两个目录。
- x64 绿色包不拷贝 `optional/arm64-modules`，并整目录删除 `vendor/projects/android`（两个 ARM64 ELF，24MB），包内不再出现番茄 / 红果。
- ARM64 绿色包与 DSPlayer 插件包仍会把两个插件装回模块树，手机端能力不丢。
- 出厂 `config/modules.json` 按打包后的实际模块树生成，不再写入 x64 根本不存在的模块 id。
- x64 模块数固定为 8（套件 + 7 个子模块），不再依赖 `supported:false` 过滤；过滤逻辑保留，兼容旧安装包和装进数据目录的模块。

### 验证
- `npm test` 101/101；新增 ARM64 可选插件清单回归。
- 绿色包文件清单核对：无 `app-tangqie`、`app-hongguo`、`vendor/projects/android`；插件包三者齐全。

## v2.7.9

这一版收紧边界、修好 LX 真正出声的链路，并把手机播放条补成能一直操作的样子。

### 模块树：不兼容项不再占位
- `host.list()` / `summary()` 默认过滤 `supported:false` 的模块：x64 云主机上不再出现只能跑 ARM64 的番茄阅读、红果短剧，模块总数从 10 变 8。
- 不删清单、不删二进制：换到 arm64 手机或 DSPlayer Android 端，两个插件会自动回到模块树。
- 直接按 id 查状态、启停仍可用，排障入口没被砍。

### LX：能搜也能放
- 修桥接：子服务返回的**外站 302**（音乐 CDN、图床、第三方登录）保留绝对地址；以前一律加 `/m/<id>/` 前缀，会把音频地址改成本地路径，播放器直接 401/404。
- `maxBitRate` 统一成 Subsonic 的 `maxBitrate`，服务器同时兼容两种写法，音质参数不再被静默忽略。
- 网页客户端请求不超过 320k 时，把自定义源硬塞的 `level=lossless` 降到 `level=320`；音乐软件 / 车机等其它 Subsonic 客户端仍拿原音质。
- 随包带公开音源「念心音源」，首次启动且用户一个源都没有时自动装进 LX 用户源目录并启用；已有源不覆盖。
- 榜单 tabs 最前面加「我的喜爱」；播放卡片加「收藏 / 已收藏」，走 Subsonic `star` / `unstar`，收藏后能在「我的喜爱」里看到。
- 搜索结果从 40 首提到 60 首，显示结果数；空结果、播放失败都有明确提示，不再只留黑屏。
- 手机（≤800px）播放器改成固定底部 mini 条：封面 + 歌名 + 上一首 / 收藏 / 下一首 + 原生进度条，列表再长也不用滑到底；320 宽搜索框和按钮不再折行。
- 原生音频控件加 `color-scheme: dark`，暗黑护眼主题下不再突然出现一条白色控件。

### 源登录只留给 Legado
- 收回 v2.7.8 的「通用源凭证」：`GET/PUT /api/v1/sources/:id/credentials` 对 TVBox / Drpy / Python 一律 400，提示写到源文件或宿主里。
- 源池不再返回 `headersReady`，管理台行内只按 `loginReady` 显示「登录 / 已登录」，非 Legado 不再出现「凭证 / 已配置」。
- 删除凭证只恢复 Legado 的 `baseHeader` / `raw.header`；其它引擎不再被源池代管 Cookie。
- 内部请求头合并工具保留，供适配器合并源文件自带的 `header`，不影响源站自身的鉴权写法。

### 验证
- `npm test` 100/100；`arch` 253 条跨层 import / 10 模块；`ui` 210 个 id / 189 处引用 / 78 条接口调用 / 129 条路由；`lint` 157 文件。
- 320 / 390 实测：榜单 26 个、热榜 300 首、搜索 60 首；`晴天` 实际播放到 13.8 秒无报错；底部播放条 320/390 均无横向溢出。
- 非 Legado 凭证接口实测 400；Legado 源 GET 200。

## v2.7.8

这一版把「凭证」从书源扩到全源池，并把阅读器的目录、续读补成能真正连续读的闭环。

### 通用源凭证（TVBox / Drpy / Python）
- `Cookie`、`Authorization`、`Referer` 等请求头不再只对 Legado 生效：TVBox JSON/XML、TVBox Python、Drpy2/3 源也能在源池里保存凭证。
- 行内按钮按引擎区分：登录源仍是「登录 / 已登录」，其他 HTTP 源显示「凭证 / 已配置」，已配置状态一眼可见。
- 首次保存会把源文件原始请求头快照加密存进 `baseHeader`；清除凭证时按快照恢复，不会把源自带的 UA、Referer 一起删掉。
- 适配器基类统一合并「源文件 header」与「凭证 header」，后写的 Cookie 覆盖先写的；大小写不同的 `Cookie` / `cookie` 归一。
- 独立进程托管的 `catvod` 源明确拒绝保存，提示改在宿主里配置，避免出现「存了但不生效」。
- 实测 TVBox 源 `tvbox-cms_360zycom-11dd9e`：保存 `sid=test-278; auth=abc` 后运行时 `headers.Cookie` 立即生效，清除后回到 `{}`。

### 阅读器目录与续读
- 阅读器顶栏新增「目录」，底部抽屉列出全部章节，当前章高亮，点一条直接跳章；Esc / 遮罩 / 关闭按钮都能收起。
- 目录抽屉适配 320 / 768 / 1440：手机上占 72dvh 可滚动，桌面上限 620px 居中，不挤压正文栏宽。
- 发现页新增「接着上次读」：记录最近 12 本书的书名、作者、封面、读到第几章，点卡片直接回到原章，不用重新搜。
- 续读卡带「清空」，只清本机记录，不动书源与阅读进度。
- 实测《落穗》5 章：目录点第 3 章跳到「第 3 / 5 章 · 2,438 字」，返回发现页出现续读卡，清空后记录归零。

### 验证
- `npm test` 99/99；`arch` 254 条跨层 import / 10 模块；`ui` 210 个 id / 189 处引用 / 78 条接口调用 / 129 条路由；`lint` 155 文件。
- 三尺寸 320 / 390 / 768 实测目录抽屉、续读卡、源池凭证弹层均无横向溢出、无 console 报错。

## v2.7.7

这一版把「需要登录的源」做成源池里的常规能力：凭证只存一次，之后自动登录、自动续上，不再每次手动换 token。

### 源登录凭证
- 源池每条 Legado 登录源多一个「登录 / 已登录」按钮，弹层里填源站邮箱、密码，保存即登录。
- 不是邮箱密码登录的源，可直接粘贴浏览器里的 `Cookie`、`Authorization` 或整段请求头；不依赖源站登录接口，扫码 / 验证码 / 私有 token 源也能用。
- 单条源没有行内「登录」按钮时，勾选这条源后点操作条的「凭证」也能打开同一个弹层。
- 凭证不写进书源 JSON：单独落在 `config/credentials.json`，邮箱、密码、token、Cookie/请求头、deviceId 全部 AES-256-GCM 加密，密钥文件 `config/.credentials.key` 权限 0600。
- 接口只回 `te***@example.com` 这类掩码和「有没有密码 / 有没有 token」，不回明文密码，也不回 qttoken。
- `GET/PUT/DELETE /api/v1/sources/:id/credentials` 三个接口；邮箱密码模式保存后立即调源站 `/login_api`，成功后把 `qttoken` 写回源头的 `Cookie`；Cookie 模式直接把自定义头合并进源头，再热更新运行时。
- 账号错误（用户未注册、密码错误）直接返回，不再把 8 条备用线路挨个试到超时；v4/v2/v5 三线并行，失败提示保留原始原因。
- 登录成功后写回 `lastLoginAt`；失败写 `lastError`，下次打开弹层能看到上次为什么没登上。

### 自动登录与续期
- 适配器初始化时检查源头 Cookie：没有 `qttoken` 且有凭证，就自动用保存的 token 或邮箱密码登录，登录成功后重建客户端请求头。
- 正文命中登录墙（`登录信息已失效`、`免登录访问次数已达上限` 等）时，强制重登一次并重取本章；只重试一次，避免死循环。
- 大灰狼源已导入运行态：`🍅大灰狼聚合5.9.30(vip完全版)`，搜索 / 详情 / 目录可用，正文登录后走同一套 Cookie。

### 验证
- `npm test` 95/95；`arch` 250 条跨层 import / 10 模块；`ui` 210 个 id / 189 处引用 / 78 条接口调用 / 129 条路由；`lint` 154 文件。
- 真实接口验证：邮箱密码错误返回「用户未注册」；凭证文件确认无明文密码；三尺寸 390 / 320 / 768 登录弹层无横向溢出，失败态按钮可恢复。
- 包：绿色包 `https://aka.doubaocdn.com/s/vVF9VoqoZJ`（SHA `09b828ad396dee615a205bab079c0b7ac7b700d6812539f0e98ad3ab75e74571`）；插件包 `https://aka.doubaocdn.com/s/6zShH03RKW`（SHA `036e780447ba2535e0d5d3a59b62d025073ff0649c5f928986695ffc6a62f814`）。

## v2.7.6

这一版补的是 Legado 聚合源的兼容断点：`{{$.field}}`、`data:;base64` 状态地址、`</js>$.data` 收尾和登录墙假正文。

### Legado 规则引擎
- `{{$.status}}` 这类模板按 JSONPath 取值，不再丢给脚本执行报 `$ is not defined`；纯模板结果直接返回，不再当选择器二次解析。
- JSON 记录进 JS 规则时保持对象：`let { book_id } = result`、`result.book_id` 都能拿到字段，不再变成 `undefined`。
- `<js>…</js>$.data` 的尾部选择器生效；列表用 `getElements` 取回，30 章不会只剩 1 章，章节名也不会变成整包 JSON。
- `java.hexDecodeToString` 先按 hex、失败再按 base64 解码，兼容大灰狼这类用 base64 传状态的源。
- `book.setUseReplaceRule` 补为空实现，详情脚本不再因缺方法中断。
- 规则里的 `baseUrl` 指向当前页（详情/目录/正文），不再固定成 `bookSourceUrl`。

### 聚合源
- 新增 `data:;base64,<state>` 状态地址支持：详情/目录/正文不再去 GET 一个不可请求的 data URL，而是把 payload 交给规则脚本。
- 大灰狼书源实测：搜索「测试」59 条，详情可取书名/作者/分类/最新章节，目录 30 章；正文接口返回源站登录/免登录次数上限时，明确报「源站要求登录」，不再把登录提示当正文。
- 登录墙识别：`登录信息已失效`、`免登录访问次数已达上限` 等短文案统一按 502 处理，阅读器不会显示成章节内容。

### 验证
- `npm test` 89/89；`arch` 244 条跨层 import / 10 模块；`ui` 196 个 id / 177 处引用 / 77 条接口调用 / 126 条路由；`lint` 151 文件。
- 回归真实链路：山海文学《落穗》5 章、第 1 章 2,056 字；松子漫画《海贼王》1,095 章。
- 大灰狼：搜索 59 条、详情 1 本、目录 30 章；正文在 v5 线路返回登录墙，v4 线路可返回真实正文，需源站登录态或换线。
- 包：绿色包 `https://aka.doubaocdn.com/s/U6BUmqkwfa`（SHA `39f971721b1ff3ed685d273d7efe56d9add1457cbb0bfcd9b25fbb7d011a6958`）；插件包 `https://aka.doubaocdn.com/s/4Z8GvqfpPQ`（SHA `c1c6f1d636326179366a46ff7eded692d161e6d27948fa7e4fc13a4b130fc209`）。

## v2.7.5

这一版补的是「能跑起来」的功能，不是配色：猫源重启、dex 配置的可用出口、源池定位。

### 猫源
- 修复 `catDartServerPort` 宿主桩：同一个全局在不同 bundle 里既被当数字读、又被当函数调，只给数字会让豆儿 / 沐辰抛 `catDartServerPort is not a function`，源能启动但 `/config` 取不到。
- 现在桩函数同时支持 `catDartServerPort()`、`Number(...)` 和模板字符串；实测 6 个猫源全部拉起，原始 325 条、去重后 185 个站点。
- 单条「重启 / 重下」不再走 `reload()` 把另外 5 个猫源一起停掉；只停当前实例再拉起，端口变化仍由 `/m/<id>/` 代理消化。
- 启动期的非致命错误不再写进卡片；`/config` 真失败时只留一行「配置接口异常（HTTP 500），已用静态扫描兜底」，不再把十行 JS 栈摊在手机上。进程异常退出会记 `code`。

### 外部接口
- 新增 `GET /api/v1/endpoints/:id/tvbox`：把嗷呜配置导出成标准 TVBox / 影视仓 JSON（远程 `spider` + 88 站点 + 7 直播），dex 交给壳子自己的 Android 运行时执行，不再是「只能看不能用的 88 条」。
- 影视页外部接口行增加「导出」按钮，手机直接下载 `<接口>-tvbox.json`；统计条显示「可执行 0 · 可导出 4」，不再只报一个让人误解的 0。
- 修了导出时 `searchable: false` 被二次归一化成 `true` 的问题；导出结果再导入不会翻布尔值。

### 源池
- 源池点「管理」不再只是跳到阅读 / 影视页：清掉旧分类/来源包筛选，把搜索框填成该源 ID 并滚到表头，149 条里直接落到这一条；影视站同理。
- 顶部「可用」改成「已测可用」，并且只统计 `ok:true` 的体检记录；以前把已测未通过的也算进「可用」。
- 猫源「导入可用」在没探活时不再静默导入 0 条，改为提示先「全部探活」。

### 阅读 / 影视
- TVBox 适配器识别「HTTP 200 + code:1 + msg 写搜索失败」的假成功：聚多多红果超时不再被当成空结果，会明确报上游错误，源池体检也不会误判可用。
- 修发现页 / 详情 / 影视封面的加载：直连图床 + 单张失败才回退本机代理，代理按图床限 2 并发并重试一次；首屏不再因为 6 张封面占满本机连接把 `/api/v1/content` 堵在队列里，也不会成片空白。
- 漫画阅读页 103 张图改懒加载，只为视口附近的页发请求；实测松子漫画《海贼王》第 1 卷 103 页可翻。
- 网页前端右上角「340 源在线」改成「340 个源」；这个数是纯净源总数，不是在线探活数。
- 智能页把「没配模型就不分类」改成「本地规则兜底」；AI 技能卡的第二项由「大模型 未接」改为「分类模式 · 本地规则」。
- 发现页首屏冷启动从 9 秒级压到 5 秒级：单源首页/分类超时 9s→5s，6 路并发→8 路，服务起来 1.5s 就预热（原来 4s）。
- 封面直连和代理都失败时不再留黑块：第二层失败落「书/漫/影」文字占位，不再无限重试。

### 验证
- `npm test` 84/84；`arch` 244 条跨层 import / 10 模块；`ui` 196 个 id / 177 处引用 / 77 条接口调用 / 126 条路由；`lint` 150 文件。
- 真实启动 6 个猫源：原始 325 条、去重 185 条；单独重启 douer 后其余 5 个仍在运行，端口不变。
- `GET /api/v1/endpoints/aowu-main/tvbox` 返回 88 站点 / 7 直播，spider 为远程 dex；`searchable:false` 导出再导入仍为 false。
- 漫画《海贼王》第 1 话：103 张图，首图懒加载后 900×900，正文先返回，不再一次打满 103 个请求。
- 包：绿色包 `https://aka.doubaocdn.com/s/JVkXnK6c4N`（SHA `a80de16a6faf8310baa345b5d682868c2923e746db32e2708560ae866c111f91`）；插件包 `https://aka.doubaocdn.com/s/63SuiVX8JR`（SHA `f4e623923c62031be33ca3e413d49b92227afbf7c3ff986343c9b07a3bf6b9e2`）。

## v2.7.4


这一版只改管理台观感：从亮场工作台切到固定的暗黑护眼主题，信息密度和操作位置不动。

### 暗黑护眼
- 全局色板改为深墨灰底（`#0F1419`）+ 暖灰白正文（`#D7DEE6`），不是纯黑反白；面板、输入框、表格、弹层、底部导航同步换色。
- 强调色收成低饱和蓝，主按钮和选中态不再用高亮荧光色；成功 / 警告 / 异常改成深底浅字，红色和绿色不再刺眼。
- 顶栏、手机底部导航、`meta theme-color`、`color-scheme` 一起改，打开页面和切页不会闪白，原生下拉、复选框也走暗色。
- 直播源页 `/tv` 的内联样式同步暗黑护眼，避免从管理台点进去突然变白。
- 原生 `file` 控件和复选框重新画过：不再出现「Choose File」浅灰底白字、未选中像禁用态；手机表格复选框扩了 10px 可点区。
- 次要文字从 `#647180` 提到 `#758392`，11px 的源 ID / URL 在暗底上仍能读；Toast 抬到手机底部导航上方，不再盖住 tab。
- 猫源外部接口、源池 hero、模块卡、确认弹层、Toast、兼容性折叠逐项复验，390 / 320 / 768 / 1440 无横向溢出、无控制台报错。

## v2.7.3

这一版把「猫源」彻底并回影视，并把影视壳子的外部接口当成一等对象管理；顺手把源池里“看着有、跑不起来”的脚本源做了一次真初始化审计。

### 猫源归影视
- 源池板块从 4 个收成 3 个：全部 / 阅读 / 影视 / 直播；猫源不再与影视并列，改为影视下的 `猫源` 类型 chip。
- KPI「猫源包」点击直接落到「影视 + 猫源」，计数仍是 6 个猫源包，不再单开一块。
- 影视板块类型行保留猫源；只有直播这种单类型板块才隐藏类型行。源行副标题显示「影视 / 猫源」。
- 类型 chip 顺序把 `猫源` 提到 `影视` 后面，390 宽首屏就能看到；`成人` 放到最后，长 URL 单行省略，不再顶出源卡。

### 外部接口（嗷呜）
- 新增 `src/endpoints/`：识别 `png-config`（PNG 尾部 `**base64`）、`json-config`、`homepage`，并归一 88 个站点 / 7 个直播。
- 新增 `GET /api/v1/endpoints`、`GET /api/v1/endpoints/:id`、`POST /api/v1/endpoints/check`、`GET /api/v1/compat`。
- 内置 5 条：嗷呜主接口、备用 1、备用 2、凯速、防失联；主/备是同一份配置的镜像，统计按 `key|api` 取并集，显示「88 站点 / 7 直播」而不是 352。
- 影视 / 猫源页新增「外部接口」面板：格式、站点数、直播数、spider 类型、耗时、兼容状态；支持单条检测与全部检测，4 路并发 2。
- 嗷呜配置的 spider 是 `classes.dex`，不是 `index.js.md5`；Node 猫源宿主不能执行。界面明确标「需 Dex」，不把站点表伪装成可播放源。
- 绿色包 / 插件包只带 5 条接口的地址与角色，不把开发机的 88×4 站点和耗时打进安装包；装好后点「全部检测」再落盘。

### 兼容审计
- 新增 `GET /api/v1/compat`：按引擎计数、猫源入口格式、外部接口格式、历史 csp 假源、脚本源初始化结果统一出 issues。
- 旧导入器把 `csp_Xxx` 当 JS 注册成 `drpy2` 的 27 条假源已摘除并归档到 `config/legacy-csp.json`，不再进入可执行清单。
- 4 个 `base64(gzip(js))` 脚本源（优酷 / 爱奇艺 / 腾讯视频 / 芒果视频）现在先解包再进沙箱；1 个 base64 二进制加密包（酷我听书）明确报「无法执行」，不再只报语法错。
- 标成 drpy2、实际是 ESM 的源按顶层 `import/export` 识别为 drpy3，并补上命名导出到 `module.exports` 的转换；`__jsEvalReturn` 的 TVBox JS spider 单独归为「需要初始化参数」，不再混进普通空钩子。
- Python 宿主 `init` 推迟到第一次业务调用，`__meta__` 不再被源里的域名探测拖到 15 秒超时；`fetch()` 返回值同时兼容字符串和 `requests.Response` 的 `.text/.json()` 写法。
- 兼容性面板默认收起，只留「N 类待处理 · 共 M 类」；点开才铺明细，单条再展开原因和源名，手机首屏不被 6 类说明占满。

### 验证
- `npm test` 74/74；`arch` 243 条跨层 import / 10 模块；`ui` 196 个 id / 176 处引用 / 76 条接口调用 / 125 条路由；`lint` 144 文件。
- 真实探测：主接口 / 备用 1 / 备用 2 返回 `png-config` 88/7、spider dex，约 1.0–2.7s；凯速 `json-config` 88/7；防失联为发布页，0 站点。
- 兼容审计：脚本源 36 个，23 个正常、4 个已解包、2 个初始化失败（酷我听书、去看吧）、9 个 TVBox JS spider 待接 `ext`、2 个无 drpy 钩子（央视频、改全球更新）。
- 390 / 320 / 768 实测外部接口面板无横向溢出；390 面板高 631px，兼容性收起态 68px，展开后 370px；猫源计数改为「6 个猫源 · 185 站点 · 已测 325 · 可用 208」，原始 325 条 / 140 条镜像收进 title。
- 绿色包独立启动复验：428 源（阅读 163 / 影视 265，含猫源 6），5 条接口初始未检测，单条凯速检测返回 `json-config` 88/7、dex 不可执行；包内 390 宽无控制台报错。

## v2.7.2

这一版继续收拢源池的信息层级：先分板块，再看类型；批量体检和 AI 分类都优先处理“已经选中”的源，不再只认当前筛选。

### 源池分层
- 新增「全部 / 阅读 / 影视 / 猫源」板块条，计数来自同一份源池读模型；点板块会清掉类型，避免出现「影视 + 书籍 = 0」这种空组合。
- 类型 chips 跟随板块重算：阅读只列书籍 / 漫画 / 听书 / 网页 / 成人，影视只列影视 / 漫画 / 听书 / 成人；猫源、直播只有一种类型时不再显示重复的类型行。
- 去掉类型行里的第二个「全部」；当前类型再点一次即取消，回到本板块全部。顶部 KPI「总源」仍负责一键清空所有筛选。
- 计数文案区分「全池」与「板块」：例如阅读里筛书籍显示「匹配 149 条 · 板块 174」，不再拿 466 条全池数字解释 174 条板块结果。
- 源池接口 `stats` 增加 `byBoard`（`read / video / live / cat`），前端筛选不靠猜板块。
- v2.7.1 的「清除筛选」更名为「重置筛选」，避免和「清空选择」看混。

### 批量动作
- 「体检筛选」改为选择优先：有勾选时按钮变成「体检选中（N）」，只跑选中的普通源；没勾选才跑当前筛选。
- 「AI 分类」同样按全部选中项计算，不再因为选中项跨了搜索/板块而被 `poolVisible()` 悄悄丢掉。
- 新增「清空选择」，跨筛选保留的选择可以一次放下；批量启停、改分类、体检、AI 分类共用同一份选择。
- 从源池直接点体检时，如果阅读页的源清单还没加载，会先补一次 `/api/v1/sources` 再跑，避免「体检筛选」空转。

### 空态与异常
- 空结果不再只给一行灰字：说明是“源池为空”还是“筛选没命中”，并提供「重置筛选」直接回到全池。
- 首次加载失败时表格显示失败原因和重试提示，不再一直停在「加载中…」；已有数据时保留旧表，只弹错误提示。

### 验证
- `npm test` 65/65；`arch` 237 条跨层 import / 10 模块；`ui` 191 个 id / 172 处引用 / 73 条接口调用 / 121 条路由；`lint` 138 文件。
- 390 实测（绿色包）：板块计数「阅读 163 / 影视 286 / 猫源 6」，阅读下类型为书籍 149 / 漫画 10 / 听书 2 / 网页 2；切影视、猫源后类型行按板块收敛或隐藏。
- 320 / 390 / 768 / 1440 无横向溢出；320 空态、重置筛选、选中 1 条后的操作条均可用。
- 选中 2 条后点体检，确认框显示「源体检：2 条」；取消不发起体检。清空选择后按钮恢复「体检筛选」。

## v2.7.1

这一版不再扩大功能面，专门打磨「总源池」的操作闭环：让总量、筛选、单条启停、批量动作和 AI 状态在同一页闭环，不靠来回跳板块。

### 源池可用性
- KPI 从「已启用」改成更有决策价值的「已停用」，六个指标都能点：总源清除筛选，可用/异常/未体检/已停用按状态切，猫源包直接切类型；当前筛选会在 KPI 上高亮。
- 源池默认只渲染 60 条，底部「再显示 60 条」继续加载；搜索、状态、类型切换自动回到第一页，避免 400+ 行一次性压进手机 DOM。
- 类型 chips 的计数跟随当前搜索与状态变化，当前条件下为 0 的类型置灰不可点；新增「清除筛选」，不用再逐个恢复。
- 每行新增单条「停用/启用」，总表不只剩批量操作；停用后按钮立即变「启用」，无需回原板块。
- 批量停用、批量改分类改成站内确认框：显示条数、影响范围和可恢复说明，手机从底部弹出，不再用原生 confirm 盖住操作条。
- 源池接口的 `stats.ai` 返回 `ready / model`，未接模型时源池顶部直接给出配置提示；AI 徽章显示置信度百分比，手机不靠 hover 也能看出可信程度。

### 细节打磨
- 手机源池 hero 从 244px 压到约 186px，说明文案在小屏收起，第一屏能多看到一条源。
- 768 平板源池改成双列卡片，744px 宽不再一行只放一条；320/390/768 仍无横向溢出。
- 确认框统一锁定背景滚动，打开/取消/点击遮罩三种路径都能恢复。
- 打包脚本继续清空 `ai.apiKey`，不把开发机模型 Key 带进安装包。

### 验证
- `npm test` 65/65；`arch` 237 条跨层 import / 10 模块；`ui` 189 个 id / 170 处引用 / 73 条接口调用 / 121 条路由；`lint` 138 文件。
- 390 实测：60 条首屏、KPI 切异常、类型筛选、全选 149、清除筛选、再加载到 120 条均正常；单条「无限小说网」停用→启用回滚成功；批量停用确认框取消不落库。
- 320 / 390 / 768 确认框宽度分别为 300 / 370 / 370，未溢出；关闭后 `body overflow` 恢复。
- 768 平板源池双列卡片实测无横向滚动，320/390 仍为单列。

## v2.7.0

这一版做的是“信息归位”：不再让源散在阅读、影视、猫源、直播四张表里，也不再把同一件事的按钮复制到每个板块。文件仍按模块拆，界面按“源池 / 阅读 / 影视 / 直播 / 智能 / 系统”六块聚合。

### 总源池
- 新增 `GET /api/v1/pool`：把注册源（Legado / TVBox）、直播源、猫源包统一成一份清单，带 `stats.byKind`、可用/异常/未体检/停用计数和跨板块筛选。
- 新增 `POST /api/v1/pool/bulk`：按 `reg:` / `live:` / `cat:` 前缀统一启停；分类只改普通源，直播与猫源包保持类型固定并单独计数，不再让批量操作误伤别的 store。
- 新增管理台首屏「源池」：总量/可用/异常/未体检/猫源包 KPI、类型 chips、状态筛选、搜索、全选当前、批量启停/改分类、体检筛选、AI 分类；每行可跳回原板块管理或单源实测。
- 源池是读模型，不复制注册表数据；导入、仓库、订阅仍归阅读，猫源包仍归影视，避免同一功能长两张表。

### 体检 · 自动 AI 分类
- 体检抓首屏时同时留下 8 个标题和 10 个分类名，作为分类证据；`/health-report?refresh=1&deep=1&aiClassify=1` 在每批 20 条体检后调用模型。
- 新增 `POST /api/v1/ai/classify` 与 `src/ai/classify.js`：按站名、引擎、媒体类型、站内分组、首屏样本判断 `book / comic / audio / film / web / music`；低置信度不写，失败不影响体检。
- 保护手动分类：`groupSource=manual` 永不覆盖；旧数据没有标记时，只有“当前分类 = 媒体类型兜底”才视为未手改；成人频道不参与。
- 写入 `groupSource=ai` 与 `aiClass{confidence,reason,model}`，源池用 AI 徽章标出来；模型没配时明确提示去 `config/sources.json` 填 `ai.apiKey`，不伪装成功。
- 单测覆盖：手改/成人跳过、低置信度不落库、dryRun、字典外分类拒收、旧数据保护。

### 界面聚合
- 顶部 7 项收成 6 项：**源池 / 阅读 / 影视 / 直播 / 智能 / 系统**；模块、接口、自动化收进「系统」二级条，`#api`、`#auto`、`#modules` 老地址仍能直接打开。
- 阅读页删掉重复的「全部」和「源体检/维护」工具条：书源 / 漫画 / 听书 / 订阅源 / 源仓库五个页签；体检、分流、修翻页、批量修、分类体检、题材判定、清理失效源统一进「智能 → 修复与整理」。
- 订阅面板从全站浮层收进「源仓库」，和上游索引、候选池放在一起；巡检条也移到智能页，阅读页只留搜索/质量筛选/刷新/导入。
- 分类 chip 跟随子页签计数，单分类页签不再重复显示一排“书籍 149”；切换页签会清掉上一个分类筛选，避免列表空。
- 320 / 390 / 768 实测无横向溢出；手机源池行压到 155px，阅读工具条从四行收到三行，768 hero 改双列不再压扁。

### 验证
- `npm test` 65/65；`arch` 237 条跨层 import / 10 模块；`ui` 181 个 id / 162 处引用 / 73 条接口调用 / 121 条路由；`lint` 138 文件。
- 源池实测：351 条（345 注册 + 6 猫源包），`byKind` 为书籍 149 / 漫画 13 / 听书 9 / 影视 157 / 网页 2 / 猫源 6 / 成人 15；响应约 170KB、14ms。
- 体检链路实测：山海文学深度体检 `ok=true`、首屏 10 条、样本 8 标题 / 10 分类；未配模型时返回 `enabled:false` 并保留体检结果。
- 管理台 390 实测：`bodyW=viewW`，顶部 5 个入口（直播模块关闭时不显示），源池/阅读/智能/系统切换无控制台错误。

## v2.6.0

这一版把「阅读」补成能直接逛、直接看的两件事，并把 LX 的公开榜单做成真正能点的音乐首页。

### 阅读 · 发现页
- 新增 `GET /api/v1/discover`：从已启用的纯净小说 / 漫画 / 听书源里并发取首屏，按「小说热读 / 漫画上新 / 听书精选」三排放；结果缓存 10 分钟，`refresh=1` 强制换一批。
- 选源固定优先觅涯、山海、笔趣阁、红袖招、九怀、爱书、盐选，以及动漫屋、豆包漫画、松子漫画、免耽、爱奇艺漫画和哔哩哔哩听书、275、随身评书、第一故事、蜻蜓；某个源首页为空但有分类时，自动退回第一个分类取第一页（听书源常用）。
- 首屏卡片按封面、连载更新、标题长度打分，散文/评论/读后感类标题降权并沉到书架后排；实测首屏由《不为妾》占 C 位，小说书架前三本都有封面，不再是一排「小」字黑块。
- 前端阅读页顶部加「发现 / 搜索」切换；发现页包含精选大卡、换一本、三排横向书架、换一批和直接搜索，所有卡片都能进详情再开章节。

### 阅读 · 在线阅读器
- 小说 / 漫画 / 听书分型渲染：文字按段落排版并显示「第 x / y 章 · N 字」；漫画识别 `type=image` 图集，整页铺满、隐藏字号按钮，底部显示页码；听书保留音频播放。
- 顶部加阅读进度条，底部「上一章 / 页码 / 下一章」；手机左右轻点正文翻章，键盘 ← → 翻章、Esc 返回，边缘章节自动禁用。
- 文字章节位置按「源 + 书 + 章」写入 `localStorage`，再打开同一章回到上次百分比；翻章后自动记录。
- 漫画图片改成逐页占位 + 加载完成后重算页码，修掉「刚打开就显示第 4 / 4 页」和未加载图片把章节高度压成 0、无法继续下滑的问题。
- 小说正文优先取 HTML 的 `<p>` / `<div>` / `<br>` 边界分段，山海这类单行 `text` 也能拆成 99 段，不再挤成一整块。

### 音乐 · LX 榜单
- LX 同步服务默认打开 `subsonic.publicLeaderboards`，前端直接读 `getPlaylists` / `getPlaylist`，把 25 个 `lb_tx_*` 榜单做成横向切换。
- 榜单页：`LX CHARTS / 音乐榜单`、当前榜单与曲目数、Top3 领奖台按 `02 / 01 / 03` 排列、第 4–50 名带封面/歌手/专辑/时长；点领奖台或列表直接播放，音频走 LX `stream.view`。
- 音乐页顶部保留「榜单 / 搜索」切换；榜单模式收起搜索框，把首屏让给榜单，点「搜索」再展开输入。
- 平板与 320 窄屏补了精选卡、榜单头部、横向榜单渐隐和阅读器底栏的排版，无横向溢出。

### 验证
- `npm test` 60/60；`arch` 230 条 import / 10 模块；`ui` 164 id / 146 引用 / 71 调用 / 118 路由；`lint` 135 文件。
- 390 / 320 / 768 三档实测：发现页 `bodyW=viewW`，精选卡与三排书架正常出封面；榜单 25 个 tab、50 行、Top3 为「一眼万年 / 尘埃 / 연애의 조건」，点第一名播放《尘埃》，无控制台错误。
- 阅读器实测：小说《睡醒竟成星际最强剑修》99 段、3,166 字，右方向键翻到第 2 章并写入阅读位置；漫画《和乌塔一起看TV海贼王》4 页，滚动页码从 1/4 走到 3/4，无横向溢出。

## v2.5.2

这一版补的是「用起来顺手」：单源搜不到时不再只剩一句“没搜到”，长表单不用一路滑到底找按钮。

### 阅读
- 单源搜索无结果时，空状态直接给「换 5 个源再搜」；优先挑觅涯、山海、笔趣阁、红袖招、九怀、爱书这类实测能出结果的源，名字对不上就按源列表顺位补足。
- 搜索进行中也可以点「换 5 个源并行搜」，不用等当前源超时；5 个源并发，单源 6 秒超时，谁先回谁先展示，失败源静默跳过。
- 换源结果按「书名 + 作者」去重，卡片上补来源名，点开详情仍走对应 `sourceId`，不会串源。
- 首次单源搜索 7 秒超时，避免慢源把整页卡在“搜索中”；所有前端接口统一 20 秒兜底，超时提示改成“请求超时，源可能暂时不可用”。

### 管理台
- 导入源的「先预览 / 入库 / 入库前探活」在手机端改成滚动吸底，长 JSON、批量地址填完不用再滑到底；吸底条带安全区，不压 Home 指示条。

### 验证
- `npm test` 60/60；`arch` 230 条 import / 10 模块；`ui` 164 id / 146 引用 / 71 调用 / 117 路由；`lint` 135 文件。
- 390 宽实测：红叶书斋搜「剑」无结果 → 点换源 → 觅涯、山海、笔趣阁、红袖招返回 39 条，点开《七绝·越王勾践剑》能出正文。
- 320 宽实测：导入源滚到底部，「先预览 / 入库」吸底可见，面板无横向溢出。

## v2.5.1

这一版只做「全页面手机适配 + 代码/交互收口」，不新增源格式。目标是 320 / 360 / 390 / 768 四档宽度下都能正常用，不再靠横向拖或缩小字号硬塞。

### 手机适配

- **管理台**：320 宽顶栏不再换行；底部导航继续吃 `safe-area-inset-bottom`；768/900 宽 KPI 固定三列两行（四列会空两格）；源卡操作按钮从 26px 提到 34px；「维护」、巡检恢复、筛选 chip、二级页签统一到 32–36px 拇指高度；输入框统一 16px，iOS 聚焦不再放大整页。
- **导入源**：手机端改成整屏工作表，标题吸顶；原来点「导入源」只滚到源列表尾部、面板还在屏幕外的问题消失。禁用态的「入库」按钮不再白底白字。
- **网页前端 `/app/`**：书源/影视源在手机上从 170 个横向 chip 改为原生下拉，选中即切源；音乐搜索提示独占一行，搜索框不再被挤成「搜歌名、歌手、回」；320 宽顶栏把在线状态收成一个点。
- **LX 音乐模块**：底部播放器原来在 390 宽按 422 排版，右侧倍速和按钮被裁；手机/平板下强制 `100vw` + 12px 内边距，播放器、进度条、上一首/下一首/倍速全部回到屏内。
- **模块页**：641–900 宽平板保留表格，但表格内链接/按钮统一 32px 高，不再出现 20px 小字链接；桥接层给所有第三方 HTML 注入手机兜底（`src/kernel/mobile-shell.js`）：补 viewport、图片不超宽、输入框 16px；有表头的普通表格自动转卡片（`名称 / 标识 / 分类数 / 操作` 带字段标签），没有表头的才回退为可横滑表格并加「左右滑动」提示；115 源服务因此从竖排「操/作」变成正常卡片，并补了「← 返回控制台」。
- **深色模块**：卡片用半透明边框/底色，不强行改第三方配色；亮色模块也不会出现白底白字。

### 代码与可靠性

- **桥接端口动态化**：`createBridge` / `proxyUpgrade` 支持端口 getter，模块 supervisor 自动重启换端口后，`/m/<id>/` 立刻跟着新端口，不再出现「模块状态 running、页面 502」。这是本轮实测出的真实故障。
- **桥接分层**：手机兜底从 `bridge.js` 抽到 `kernel/mobile-shell.js`，桥只负责转发/路径改写；`rewriteUrls` 不再截走 HTML，HTML 才会走手机注入。
- **管理台样式**：清理重复的移动端查询，禁用主按钮补可见文字色，维护菜单支持点外部/Esc 收起。

### 验证

- `npm test` 59/59
- `npm run arch` 230 条跨层 import / 10 个模块清单
- `npm run ui` 164 个 id / 146 处引用 / 71 条接口调用对 117 条路由
- `npm run lint` 135 个文件语法正常
- 390/768 全页审计：管理台、`/app/`、弹幕、115 源服务、聚多多均无横向页面溢出；管理台小点击区从 469 降到 47（剩余均为「搜不到?」这类行内标注）
- 实测 115 源服务：115 行表格在手机上转卡片，`/config`、`/selftest`、列表/CMS 链接可点

## v2.5.0

合并 `wanyuan-0.17.0-green` 的「源维护闭环」，保留 v2.4 的模块化内核，不整目录覆盖。0.17 的 `model.js` 与当前完全同哈希，`http.js` 基本一致；`server/v1.js` 的单体路由没有回退，继续用当前的 `server/routes/*`。

### 合并进来的能力

- **分类体检 `classescan`**：逐分类拉第一页，去掉「分类表里有、点开是空白」的空壳类；结果存 14 天，扫描失败或没扫过一律原样下发。`gateway.home` 已接入过滤，实测红叶书斋 8 个分类滤到 4 个。
- **巡检 `patrol`**：分板块定时体检，连续失败才停用，可恢复；默认只报告不动源（`autoDisable` / `autoRemove` / `autoHeal` 全关），要自动清理必须在 `config/sources.json` 的 `patrol` 里显式打开。
- **清理失效源 `prune`**：两步走，`scan` 只真探分档，`apply` 才落盘；删除前归档到 `data/backup/`，超时不算坏源。
- **按体检唤醒 `revive`**、**题材分类 `taxonomy`**（规则 + 内容判定 + AI 兜底）、**T4 / Legado 导出 `export`**。
- **复检结果落盘**：`runRecheck` 把 `at` 和结果写回 `config/health.json`，清理预检可以复用 30 分钟内「刚测过且正常」的结论，不再每次全量重打上游。

### 界面

- 源工具栏新增 **维护** 菜单：分类体检、快速分类、内容判定、清理失效源。桌面悬浮、手机底部弹出，点外部或 Esc 收起。
- 源列表上方新增 **巡检条**：显示节奏、上次结果、连续失败计数和「立即巡检 / 按体检恢复」；预检和扫描都有确认，不会误点就全库真探。
- 新增 `prune-panel`、`revive-dead`、`advmenu`、`patrolbar` 亮色样式，沿用现有设计令牌，移动端按钮和清单单独重排。

### 兼容与边界

- 0.17 的 `health.js` 没有整文件覆盖，保留当前「体检文件跟随 `configDir`」的修复，只补复检落盘。
- 0.17 的 LX 音源 / JSON 规则引擎需要改注册表、适配器工厂和模块边界，本轮没有硬并入；音乐仍走现有 `/m/music/`，避免把未验证的远程脚本执行链带进主服务。
- 新增 `GET /api/v1/classes`、`/api/v1/patrol`、`/api/v1/taxonomy`、`/api/v1/revive`、`POST /api/v1/prune/scan|apply`、`/api/v1/classes/scan`、`/api/v1/taxonomy/*`、`/export/*`；`/t4/pure.json`、`/t4/adult.json`、`/t4/all.json` 已补别名。

### 验证

- `npm test` 59/59（新增 4 条分类体检过滤用例）
- `npm run arch` 228 条跨层 import / 10 个模块清单
- `npm run ui` 163 个 id / 144 处引用 / 71 条接口调用对 117 条路由
- `npm run lint` 134 个文件语法正常
- 运行态：`/api/v1/classes`、`/api/v1/patrol`、`/api/v1/taxonomy`、`/t4/pure.json`、`/export/tvbox.preview.json` 均 200；单源分类体检 12.5s 完成并落盘。

## v2.4.0

这一版只做「所有模块梳理 + 前端与界面优化」，不新增源格式；目标是每个模块都有能打开的入口，管理台、网页前端和模块说明页看起来是一套东西。

### 界面

- **管理台统一亮色设计令牌**：合并 `--accent` / `--acc` 两套蓝，补齐卡片、文字、边框、阴影别名；品牌标记换成蓝渐变方块 + `stack` 图标；页签补 `aria-current`。
- **指标条建立层级**：首个 KPI 用主色和更大字号，状态色改为按 `data-k` 后缀匹配，`legado-ok` / `tvbox-ok` 终于会变绿；移动端 KPI 改 3 列两行，≤560px 时「导入源」独占整行。
- **模块页清理深色遗留样式**：CatVod 段落、`pill`、`danger`、`autorow` 全部换回亮场 token；源行的「纯净」标签改为浅灰、悬停才浮出底色。
- **订阅面板只在 Legado 页显示**：切到模块 / 接口 / AI 页时不再挂着一条订阅条。
- **网页前端 `/app/` 换掉紫罗兰强调色**：统一蓝青 `#4f8cff`；阅读、影视、音乐首页空状态加居中图标、标题和说明，不再是干巴巴一行字。
- **模块说明页重做**：`/m/danmu/`、`/m/adult/` 这类没有浏览前端的模块，说明页改成与管理台一致的亮色卡片、状态胶囊、接口表和「返回控制台」；手机宽度自动单列。

### 模块前端

- **聚多多恢复原项目前端**：`jdd` 的 `webEntry` 改为 `/m/jdd/`，`infoRoot` 关闭，不再用接口索引页盖住原前端；旧 `/__jdd/shell` 仍可访问。
- **桥接根路径改写加白名单**：新增 `bridgeRoots`，只改写声明的站点根段（`web`、`__jdd`、`media`、`api`），不再把 `"/feed"`、`"/?t="` 这类拼接片段改写成 `/m/jdd/...`；`rewriteUrls` 同时覆盖接口 JSON 里的封面 `/media` 地址。修复后聚多多首屏、封面、iframe 均正常，无 404。
- **模块进程重启竞态修复**：健康检查等待绑定本次 child，自动重启替换后不再把新进程误杀，避免「重启一次就永久 error」。

### 验证

- `npm test` 55/55（新增桥接片段与根段白名单用例）
- `npm run arch` 201 条跨层 import / 10 个模块清单
- `npm run ui` 157 个 id / 138 处引用 / 60 条接口调用对 97 条路由
- 实测模块：`jdd`、`hghubx`、`danmu`、`music` 四个子服务全部 running、0 error；`/m/jdd/` 原前端可进入，`/m/danmu/` 接口页、`/m/adult/` 停用说明页正常。

## v2.3.1

补一份能直接交给普通用户照做的完整说明，并修掉一个会让「看日志」变成「重启子服务」的坑。

### 新增

- **根目录 `使用说明.md`**：安装（绿色包 / DSPlayer）、首次打开与口令、管理台 7 个页签、接壳子、内置模块、LX、番茄/红果限制、源管理、CLI、配置备份、常见问题、安全建议、目录速查。
- 绿色包与 DSPlayer 包都会带上这份说明；README 顶部也加了入口。

### 修复

- **`module logs` 不再启动整套服务**：原实现走 `cliBoot`，会在服务运行时再激活一遍模块，可能把正在跑的子服务杀掉重启。现在只读 `data/modules/<id>/logs/<id>.log`，不 boot、不碰进程；没有日志文件时给出明确路径。

## v2.3.0

把「以后再加 Node 项目」变成一条能走通的流程，并把 LX / 番茄 / 红果的实际状态说清楚。

### 新增

- **扫描新项目**：模块页新增按钮，运行中扫描 `apps/builtin`、`apps/local`、`data/modules`，只登记新目录、默认停用，不重启主服务。新 Node 项目丢进 `apps/local/<id>/` → 扫描 → 启用即可。
- **平台预判**：模块状态新增 `supported` / `requireArch` / `supportReason`。只声明 `requireArch: ["arm64"]` 的模块（番茄、红果）在 x64 上直接显示「仅 arm64」，不再给必然失败的「启用」按钮；「全部启动」也会跳过。
- **接入文档**：新增 [添加 Node 项目](docs/14-添加Node项目.md)，`apps/local/README.md` 补全字段表、占位符、前端改写、平台边界与排障。

### 核查结论

- **LX**：`/m/music/` 的 56 个前端资源全部 200（唯一 404 是 `javascript:void(0)` 占位）；`POST /m/music/api/user/login` 实测 200 返回 token；Subsonic `/rest/ping.view`、`/rest/search3.view` 实测可用。`app.json` 的接口索引原先写了不存在的 `/api/sync/*`，已改为真实接口。
- **番茄 / 红果**：上传包里只有 `fq-android`、`hg-android` 两个 ARM64 Android ELF，不是 Node 项目；x64 云主机不可执行，只能在 arm64 手机 / DSPlayer 端跑。现在界面明确标注，不再表现为「点了没反应」。
- 测试：`npm test` 54/54；`npm run arch`、`npm run ui` 通过。

## v2.2.2

把「界面上的按钮，点了要真的有事发生」这件事收尾。

### 修复

- **成人源不再从影视站列表漏出来**：成人出口关闭时，源管理页会挡住成人源，影视站页签却还列着 82 条（hghubx 78 条 + 原有 4 条）。现在两处同一口径，列表直接隐藏，并在计数旁写明「成人 82 条已隐藏（开成人出口后可见）」。
- **未运行的模块不再给「打开」**：之前点开是 503 JSON；现在只保留「启用」，跑起来后才出现「打开 / 接口」，避免误以为页面坏了。
- **管理台前端改为按请求现读**：以前启动时把 `admin/app/*.js` 拼成常量，改一行前端也要重启总服务才生效；现在冷路径每次现读，改完刷新即可。
- **网页前端只取纯净出口**：`/app/` 之前请求 `/api/v1/sources`（默认全部），成人出口关着也会列出 460 条，含成人站名；现在固定 `channel=pure`，只显示 367 条纯净源。
- **「全部启动」不再误开成人/插件**：一键启动只拉起常规子服务，跳过成人模块（它同时是出口闸门，必须单独确认）和安卓二进制插件（桌面/云主机不适用）。
- **模块声明源改成幂等登记**：`syncServiceSources` 被 activate / start 各调一次时，按 `module + name` 找回原条目热更新地址，不再因主端口变化生成带哈希的第二份（聚多多重启后 8 条变回 4 条）。
- **出厂包不再预置模块托管源**：jdd / hghubx 的源由模块启动时自己导入；绿色包与 DSPlayer 包都把这部分从 `sources.runtime.json` 剔掉，避免首次启动出现同名重复源。

### 验证

- 影视站页签：204 个影视站 + 「成人 82 条已隐藏」；开成人出口后恢复 286。
- 网页前端 `/app/`：367 源在线，源码表里不再出现成人站名。
- hghubx 停用 → T4 367 降到 330（摘掉纯净 37 / 成人 78），启用 → 回到 367，源表 `hghubx` 仍 115 条，没有重复。
- 停用/启用后 `/t4-adult.json` 未开仍 403；`/t4.json` 367 条。
- `npm test` 54 例全过；lint 121 文件、架构 201 条 import / 10 模块、界面 156 个 id / 96 条路由全部通过。

## v2.2.1

把「并入」变成看得见、可重复执行的动作，不用再靠停启模块。

### 改进

- **模块页直接显示分流**：hghubx 卡片显示「源 115 条（纯净 37 · 成人 78）」，一眼知道并进来了多少、各出口多少。
- **新增「重并入」**：上游源清单改了（加源/删源）时点一下即可重拉，不必停用再启用；重拉会按本次清单摘掉上游已删除的旧源，避免源表越并越多。
- **并入日志降噪**：115 条批量注册改走 debug，不再把启动日志刷满；手动「重并入」仍会在完成 toast 里给总数。

### 验证

- `POST /api/v1/modules/hghubx/actions/resync-sources` 实测返回 `before 115 / total 115 / pure 37 / adult 78`。
- 停用 hghubx 摘源后 T4 365 → 328，启用恢复 365；`/t4-adult.json` 未开仍 403。
- `npm test` 54 例、lint 121 文件、架构 10 模块、界面 156 个 id / 96 条路由全部通过。

## v2.2.0

hghubx 的 115 个源不再只躺在它自己的状态页里，启动即并入 T4；成人站按频道拦在成人出口。

### 结论：它没有可看的前端

`/m/hghubx/` 只有一张源清单（名称 / 标识 / 分类数 / 列表与 CMS 链接），没有浏览、搜索、详情或播放页面。按「没前端就并入」的规则，这 115 条进源表。

### 并入方式

- **自动拉取**：`app.json` 新增 `sourceExport: { path: "/config" }`；子服务起来后内核自己去拉它的 TVBox 配置，把 `api` 换成本机稳定的 `/m/hghubx/cms/<id>`，不写死随机端口。
- **按频道分流**：hghubx 的 `/config` 现在给每条源标 `channel`（按源自带的频道名判断，成人/有码/无码/91/自拍/偷拍/AV 等归成人；中性站名但内容是成人站的按 id 兜底）。当前 115 条 = **37 纯净 + 78 成人**，成人只进 `/t4-adult.json`，未开成人出口时 403。
- **停用即摘源**：hghubx 停用会把它并入的 115 条一起摘掉，绿色包 T4 从 365 回到 328；启用后自动重新并入，不用手工维护两份表。
- **修了原包的 CMS 列表判定**：原包把 `ac=detail&pg=1`（TVBox 的列表请求）当详情去查 `ids`，直接 `NaN`。现在只有真带 `ids/id` 才算详情，列表正常返回。

### 验证

- `npm test` 54 例全过；lint 121 文件、架构 10 模块、界面 156 个 id / 96 条路由。
- 实测：绿色包纯净 T4 365、停用 hghubx 回 328、启用回 365；成人出口关闭时 `/t4-adult.json` 403；模块卸载会按 `module: hghubx` 一次摘干净。

## v2.1.2

继续收口「看得见但点不到」的地方，顺手清掉死代码。

### 改进

- **模块页能直接看日志**：子服务卡片新增「日志」，点开在卡片里展开最近 120 行进程序日志，不用再去翻 `.run.log`；再点收起。子服务的 `logs` 由内核统一实现，不再依赖每个项目在清单里声明。
- **接口页的前端地址指向真前端**：之前一律给 `/m/<id>/`，聚多多拿到的是源索引页。现在优先用模块声明的 `webEntry`：聚多多是 `/__jdd/shell`，LX 是 `/m/music/`，影视源是 `/m/hghubx/`；声明里的同类地址自动合并，不重复贴两遍。没有网页的项目标成「接口索引」，不再冒充前端。
- **删掉未使用的 `modAction`**：模块页里没人调用的旧辅助函数，留着只会误导后续改按钮的人。

### 验证

- `npm test` 54 例全过；`lint` 121 文件、界面 156 个 id / 96 条路由、架构 10 个模块。
- 管理台实测 7 个模块有「日志」按钮（4 个子服务 + 2 个插件 + 成人）；接口页聚多多链接为 `/__jdd/shell`，弹幕标「接口索引」。

## v2.1.1

上一版收进来的项目能启动，但前端有几处「页面开了、按钮/接口是死的」，这一版按链路逐个补上。

### 修复

- **LX 网页版的接口全 404**：页面 JS 里写死 `fetch('/api/...')`，HTML 改了前缀、脚本没改，登录和列表都打到总服务根上。桥新增脚本层根路径改写，`/m/music/app.js` 里的 `/api/*`、`/assets/*` 统一挂到 `/m/music/` 下；实测 `/m/music/api/status` 已到上游（401 未登录，属正常）。
- **hghubx 的 `/config` 返回内网地址**：原包按请求 Host 拼 `http://127.0.0.1:<随机端口>/cms/...`，壳子拿到也连不上。`rewriteUrls` 把响应里的回环地址换成本次请求的公开 Host + 模块前缀，`/m/hghubx/config` 现在给的是 `http://<你的地址>:7788/m/hghubx/cms/...`。
- **模块页「打开」按钮指错**：之前只看 `infoRoot`，jdd 明明有网页却显示「接口」。现在有 `webEntry` 就跳前端，否则才显示接口。
- **`logs` 动作是空声明**：清单里写了 `actions:["status","logs"]`，调用却没有实现；补上后 jdd / danmu / music / hghubx 的 `POST /actions/logs` 都返回进程日志。

### 验证

- `npm test` 54 例全过（新增桥脚本改写 1 例）；`lint` 121 文件、架构 201 条跨层 import / 10 个模块、界面 156 个 id / 96 条路由。
- 绿色包解压启动实测：`/app/`、`/__jdd/shell`、`/m/music/`、`/m/hghubx/`、`/t4.json` 全 200；`/m/music/` 标题 `LX Music Web`。

## v2.1.0

把这一批项目按新运行时收进来：能跑的进 `apps/`，重复的丢掉，不是 Node 的不硬塞。

### 新增/恢复

- **LX 网页版**：`lx-music-sync-server/public` 合并进项目，`/m/music/` 直接打开 LX Music Web（搜索、播放、歌单、文件管理），静态资源与登录页都走同一前缀；客户端同步地址仍是 `/m/music`。
- **影视源本地服务（hghubx）**：115 个源合并去重版，按原包托管成 `apps/builtin/hghubx`，`/m/hghubx/` 出状态页（列表 / CMS / 自检），HTML 里的根路径链接由桥统一改写；补了一份 `{"type":"commonjs"}` 边界，源文件一行没改。

### 去重（同一项目的多份拷贝只留一份）

| 项目 | 处理 |
|---|---|
| djnode | 与现有目录逐文件一致（只多一个 `scripts/`），丢弃 |
| hentai-node v7.27 | 比现有版本旧（12-13 vs 12-16），丢弃 |
| danmu-api | 比现有版本旧（09-29 vs 12-16，缺 IPv6 回退修复），丢弃 |
| lx-music-sync-server | 版本同为 2.1.0，只取 `public/` 前端，服务端不覆盖 |
| 番茄 / 红果插件 | 二进制与现有 `vendor/projects/android` 校验和一致，丢弃 |
| `fm.jar` | 仅 `classes.dex`，是安卓侧产物不是 Node 服务，不纳入托管 |

### 开关

- 每个应用都是独立模块：模块页可启用/停用，停用即停进程、出口 503；`POST /api/v1/modules/<id>/disable|enable` 同一套。实测 hghubx 停用后 `/m/hghubx/` 返回 503，启用后恢复 200。

### 测试

- `test/apps.test.js` 增一例：LX 与 hghubx 的 `webEntry`、`bridgeRewrite`、`infoRoot` 必须与预期一致。
- `npm test` 53 例全过。

## v2.0.0

把「一个项目一份适配」换成「一个目录 + 一份声明」，外部 Node 项目丢进来就能跑。

### 通用应用托管 `apps/`

- `apps/builtin/<id>/app.json`：随包项目（聚多多 / 弹幕 / LX 同步）改成声明式，指到 `vendor/projects/...`，不再占用 `src/modules/builtin` 的清单特判。
- `apps/local/<项目>/`：用户自己的 Node 项目整目录丢进来即识别；有 `app.json` 读声明，没有就按 `package.json` 的 `main` / `scripts.start` 推断入口。
- 默认给 `http://<主机>:7788/__<id>/` 原样别名与 `/m/<id>/` 改写入口，端口、进程、健康检查、日志、卸载全部复用内核那一份。

### 端口强制收口

- 新增 `src/kernel/listen-shim.cjs`，启动时 `--require` 预加载，劫持 `net.Server.prototype.listen`：把第一次监听的端口换成分配端口、主机强制 `127.0.0.1`。
- 这样「原包」里写死的 `listen(3000, '0.0.0.0')` 也能收口，不改一行源码；第二次监听、unix socket 不接管，避免把项目内部服务搅乱。
- 注入 `WY_APP_PORT` 同时保留 `PORT` / `HOST`，认环境变量的项目照旧。

### 迁移

- `jdd` / `danmu` / `music` 从 `src/modules/builtin/*/manifest.json` 迁到 `apps/builtin/*/app.json`，行为不变（聚多多网页版、`/danmu`、`/m/music/` 全部保留）。
- `adult` 带有频道闸门与自定义 `sites` 动作，继续留在模块体系里，不强行声明化。

### 测试

- 新增 `test/apps.test.js`：id 归一、`npm start` 解析、`app.json`/`package.json` 两种识别、写死端口的原包经 shim 后确实跑到分配端口。
- `npm test` 52 例全过；`npm run arch` 把 `apps/builtin` 也纳入清单校验（id 与目录一致、项目目录与入口必须存在）。

## v1.9.0

把「壳子里的万源」搬到浏览器：阅读、影视、音乐三页签，外加恢复聚多多自带的网页版。

### 新增网页前端 `/app/`

- 阅读：搜书 → 详情 → 目录 → 正文，漫画自动出图、订阅出图文；阅读器支持字号、暖色、上一章 / 下一章。
- 影视：聚合搜索 → 线路 → 选集播放；`?open=<源id>|<条目id>` 直达详情，`?q=` 直接搜。
- 音乐：走 LX 同步服务的 Subsonic 接口（`search3` / `stream` / `getCoverArt`），和客户端共用曲库与账号。
- 原生 HTML/CSS/JS，无 CDN、无构建；手机单列 + 底部页签，桌面左侧源栏 + 网格；深链 `#read|#watch|#music`。

### 恢复模块自带前端

- 清单新增 `webAlias` / `webEntry`：模块原来的网页按原路径原样转发（不改 HTML、不注 base），别名路径免 token，iframe 里的相对请求不会 401。
- 聚多多：`/__jdd/shell` 直接可用（短剧 / 漫画 / 听书 / 音乐），接口页多一行「聚多多网页版」。
- 桥接修正：路由层会把末尾 `/` 抹掉，带 query 的目录请求（`/__jdd/frame/duanju/?t=…`）转发成 `…duanju?t=…`，上游目录路由匹配不上直接 404。现在按原始 URL 把斜杠补回来；无 query 时本来就靠「空路径补 `/`」兜住，所以只有带参数才复现。

### 修掉两个会让新前端全 500 的 import

- `/api/v1/detail|toc|content|play|home|category` 用了 `requireSource` 却没 import，全部 500。
- Legado 适配器组装正文用 `refHtml` 却没 import，取正文 500。

### 测试

- 新增 `test/web.test.js`（前端三件套同源、无 CDN、六个接口齐；`webAlias` 与 `webEntry` 必须成对）。
- `test/bridge.test.js` 增一例：路由抹掉末尾斜杠时，带 query 的目录请求仍按原路径转发。
- `npm test` 48 例全过。

## v1.8.5

按「DSPlayer 怎么接最好」把 T4 这条链路补成真正能播的，并把推荐写法写进文档。

### 播放：自家桥接源不再被当成「待嗅探」

- `?ac=play` 以前对聚多多返回 `{"parse":1, url:"…/jdd/play?u=…"}`。那是 302 到 CDN 的端点，壳子把它当播放页去嗅探，拿到的是跳转响应——DSPlayer 上就是黑屏。
- 现在 `/jdd/play`、`/m/jdd/media` 固定回 `parse: 0`，地址原样交给播放器（302 由播放器自己跟）。

### 地址：详情里的回环 host 按访问地址改写

- 聚多多详情是在服务内部用 `127.0.0.1` 回环取来的，`vod_play_url` 就带上了 `127.0.0.1:7788`；手机/电视盒子走局域网进来，点开必然连不上。现在 T4 出口统一把「指向自家 `/jdd`、`/m/jdd`、`/t4` 的回环链接」换成请求用的对外地址，多集串（`第1集$http://…`）里的也一起换。

### 文档：DSPlayer 只填 `/t4.json`

- README 新增「DSPlayer 怎么接最稳」：每源独立 key、一次握手拿到直链、地址跟请求走、弹幕不硬塞（`/danmu` 是接口不是弹幕文件）。
- 安装路线里的 DSPlayer 配置地址从 `/json/all.json` 改成 `/t4.json`（旧地址仍可用）；接口页把 DSPlayer 单列一行「T4 原生配置」。

### 测试

- 新增 `test/t4-play.test.js`：桥接端点判定、多集回环地址改写、上游地址不受影响。

## v1.8.4

- 模块接口索引页不再显示子服务的随机回环端口（每次启动都变、也没法从外面访问），改成「模块 / 对外 仅 7788」。这是上一版截图里唯一还露着端口号的地方。
## v1.8.3

把「模块对外有什么」从页面里的 if 判断搬进清单，顺手补上口径与回归。

### 模块出口改成清单声明

- manifest 新增 `outlets`（如弹幕 `/danmu`、LX `/m/music`、成人 `/t4-adult.json`），`statusInfo` 原样带出；接口页按它渲染，不再在 `96-shells.js` 里按 `id === 'adult'` 写分支。
- 渲染时以壳子表里的地址为准去重：壳子表已经给过的地址，模块行只注一句「壳子地址见上表」，不再贴第二遍。以后加模块只改 manifest，页面不用动。

### 清单规范有了测试

- `test/layout.test.js`：服务型模块必须 `port: 0`、`outlets` 必须绝对路径且全局不重复、`apiIndex` 本模块内不重复、`normalizeManifest` 必须保留 `outlets`。以前这些靠自觉，现在破了 `npm test` 直接红。

### README 与现状对齐

- 模块表里 7790/7791/7793/7794/2611/2599 全部改成 `/m/<id>/` 入口；补「一个口对外」架构图（总服务 7788 → T4 / IPTV / 模块）和「加一个模块只需要 manifest」的最小规范。

### 小修

- 模块没运行时不再显示一行「—」占位，只留「启用」按钮。

## v1.8.2

功能不动，把散在各处的重复实现收口，顺手修掉一处「地址拼得跟别处不一样」的隐患。

### 前端：复制与地址只留一套

- `absUrl()`、`copyText()`、`copyBtn()`、`isLive()` 收进 `00-core.js`；删掉壳子表、模块表、IPTV 地址区三份各自的 clipboard 逻辑和两份 `location.origin + withToken`。
- 旧实现只在 `navigator.clipboard` 存在时复制，局域网 http 打开管理台会静默失败；现在统一走 `isSecureContext` 判断 + `execCommand` 兜底。

### 接口页：一条地址只出现一次

- 壳子表合并重复行：TVBox / 影视仓 / 猫影视 / DSPlayer 共用一行配置地址，不再给 DSPlayer 单列一遍 `/t4.json`。
- 去掉「聚多多接口索引」这类调试入口（模块控制台里已有 `/m/jdd/`）。
- 模块表不再重复贴 `/danmu`、`/m/music`，改成在控制地址下注一句「壳子地址见上表」；T4 单源、成人出口这些壳子表里没有的仍然单列。

### 后端：地址计算与页面模板收口

- `routes/jdd.js` 自己那份 `absBase()` 换成 `http.js` 的 `baseUrlOf()`：隧道域名补 https、`publicBase` 配置现在也作用于聚多多的封面与播放地址。
- 模块「未启用说明页」和「接口索引页」两份几乎一样的 HTML/CSS 合成一套 `pageHtml()` + `PAGE_CSS`，`apiIndex` 表格也只写一次。

## v1.8.1

把「模块没开就点不开、开了也不知道点哪」这几处接上。

### 模块页：入口按钮回来了

- 端口统一成随机回环后 `service.port` 是 0，模块卡的「接口 / 打开」按钮被误判成没有入口而消失。现在按「已安装」显示，模块没在跑时按钮照样在，打开是一张启用说明页。
- 安卓插件卡片补一句「安卓 arm64 插件，桌面 / 云主机不适用」，避免把架构不匹配当成故障。

### /m/<id>/ 未启用给说明页

- 模块停用时不再甩 `{"code":"MODULE_DISABLED"}` 给浏览器，改成一张说明页：当前状态、原因、去「模块」页启用的入口、启用后地址不变；接口调用（非 HTML）仍回原 JSON。
- arm64 插件在非 arm64 主机上额外提示「装了也起不来，请在手机 / 电视盒上装」。

### 接口页：一张图讲清层级

- 「模块控制台 / 壳子接入」顶部改成一句架构：总服务 7788 → T4（N 个源，纯净 / 成人两组，给 Legado、TVBox）· IPTV · 模块（只产出，不单独开端口）。
- 没在跑的模块行直接给「启用」按钮，点完自动刷新区块，不用跳回模块页。

## v1.8.0

按手写架构图补完「总服务 → T4 / IPTV / 模块」的展示与索引。

### 接口页：模块控制台 / 壳子接入

- 新增区块：每个增强模块一行「前端控制地址」，能转 T4 的自动列出它产出的每个源（T4 单源地址 `/t4/<key>`），弹幕给 `/danmu`、音乐同步给 `/m/music`、成人给 `/t4-adult.json`。不额外开端口，全是 7788 下的不同路径。
- 模块没运行时该行显示「未运行」，不给出点不开的地址。

### 模块自带前端：/m/<id>/ 出索引页

- 聚多多 / 弹幕 / 音乐同步 / 成人四个模块打开 `/m/<id>/` 是总服务生成的接口索引页（manifest 的 `infoRoot`），不再把子服务自己的页面或裸 JSON 顶出来；子服务路径同时做前缀改写（`bridgeRewrite`），页面里的链接都指回 `/m/<id>/`。

### 管理页禁缓存

- 管理页响应加 `cache-control: no-store`：升级后不会再出现「包换了、界面还是旧版本」的缓存问题。

## v1.7.0

这一版处理「端口没真正统一」和「接口页没有壳子地址」两件事。

### 子服务不再占固定端口

- 六个子服务（聚多多 / 弹幕 / 音乐同步 / 成人 / 两个安卓插件）清单里的端口改成 0：supervisor 每次启动让内核挑一个空闲的**回环**端口，不再固定 7790/7791/7793/7794。
- 弹幕自带的代理端口也从写死 5321 改成随机，避免和用户机器上的服务撞车。
- 模块卡片不再显示端口号，改成「入口 /m/xxx · 仅 7788 对外」；对外永远只有 7788 一个监听。
- 顺手修了 supervisor 的一个误杀：pid 文件里记的进程可能已被系统复用，以前会直接 SIGKILL，现在先读 `/proc/<pid>/cmdline` 确认是本模块的进程才动手。

### 接口页按壳子给地址

新增「壳子导入地址」区块，一行一个壳子，点一下复制：

- TVBox / 影视仓 / 猫影视：`/t4.json`（纯净）、`/t4-adult.json`
- DSPlayer：配置 `/t4.json`、电视源 `/tv/plugin.json`、弹幕 `/danmu`
- 任意 CMS 播放器：`/api.php/provide/vod`
- LX Music 客户端：`/m/music`（账号 wanyuan / wanyuan）
- 聚多多接口索引：`/m/jdd/`；DIYP / Kodi：`/tv/all.m3u`

### 手机布局

- 窄屏下指标条两列、搜索框独占一行、模块按钮另起一行右对齐，修掉「卸载按钮被挤出屏幕」。
- 壳子地址在手机上竖排，长 URL 自动换行，不再横向滚动。

## v1.6.1

### 分类不再造假

实测三家 provider 对 `category` 的处理：七猫、百度根本没把分类带进请求（传什么都是同一批），只有西饭会真的换内容。所以：

- 七猫、百度各只保留一个「全部 / 推荐」入口，不再把 61 个、22 个点了没反应的分类摆给用户。
- 西饭保留 9 个真分类，逐个实测内容不同（全部/都市/青春/豪门 各 30 条、首条互不重复）。
- 分类列表统一截到 24 个上限，避免别的平台以后返回超长字典把壳子顶爆。

## v1.6.0

聚多多从一条源扩成四条，仍然是同一套适配层、同一个 7788 端口。

- 新增「聚多多·七猫」「聚多多·百度」「聚多多·西饭」三个 T4 站点，用 `/jdd/cms/<plat>` 一条路径钉死平台，壳子不用懂 `t` 的写法。
- 四个站点都实测：首页 30/30/18/30 条，详情分别 96/71/84/86 集，播放分别为 HLS（七猫，`application/vnd.apple.mpegurl`）和 206 `video/mp4`（百度、西饭）。
- 聚多多源仍全部只进**纯净**组；停用 jdd 模块时四条源一起下线（`sourceIds` 按模块统一注销）。

## v1.5.1

这一版只干一件事：把聚多多的详情真正打通，不做降级兜底。

### 为什么换成围观

红果网页详情现在挂在字节的 acrawler 反爬后面：直连返回的是 `jsvmprt` 虚拟机挑战页，签名后还要过「验证码中间页」，机房 IP 过不去；App 接口和第三方解析接口在本机也不可达。同类平台实测下来，**围观（weiguan）的列表、详情、播放三条链路都通**，所以聚多多源的默认平台从红果改成围观。

### 详情/播放实测

- `ac=detail&ids=weiguan:110000072154445331` → 「八零赶海捕鱼忙」96 集，播放线完整。
- `/jdd/play` → 302 到模块代理 → CDN 返回 `206 video/mp4`，首段可读。
- 封面统一改写：聚多多自带的 `/media?url=...`（还会写死 `127.0.0.1:7788`）改回「主端口 + `/m/jdd/media`」，手机不再拿到回环地址。
- 分类字典接上：列表响应带 `class`，壳子能出分类页；`t=` 支持 `分类` 或 `平台:分类` 两种写法。

### 搜索

上游搜索是横向问一圈平台、7 秒聚合窗，之前 10 秒超时被我们自己掐断。现在单独放宽到 25 秒，实测搜「总裁」能出七猫结果（约 10 秒）。

## v1.5.0

这一版把「增强模块」真正接进统一出口：聚多多进 T4，弹幕有独立地址，LX 同步能走 7788。

### T4：两组出口 + 模块源

- **聚多多 → CMS 适配层**：新增 `src/server/routes/jdd.js`，把它的 `/api/home|category|search|detail|play` 翻译成 MacCMS 的 `ac=list / ac=detail`，聚多多因此成为 T4 里的普通影视源「聚多多短剧」，只进**纯净**组。
  - 兼容 MacCMS 的 `ac=detail` 双语义：带 `ids` 是详情，不带 `ids`（带 `t/wd/pg`）是分类/搜索列表；TVBox 系首页就是靠后者取「最新」。
  - 列表加 15 秒缓存：壳子首屏会连打 `ac=list` + `ac=detail`，同一份数据不重复抓上游；默认平台改成红果（黄果在机房网络会 503）。
  - 播放走 `/jdd/play?u=<单集>` → 302 到 `/m/jdd/media?...`，壳子只认直链/302，不用懂聚多多的 scheme。
- **T4 两组口径**：`/t4.json` 纯净（现 327 个站点，含聚多多），`/t4-adult.json` 成人（模块开启时 16 个，关闭 403），互不串源；`?channel=pure|adult` 等价。

### 弹幕：独立地址

- 新增 `/danmu/...` 别名（等价 `/m/danmu/...`），壳子填 `http://<主机>:7788/danmu` 即可，不用记模块前缀；卸载/换模块不影响这个地址。
- 协议是 dandanplay 兼容的 v2 接口，实测 `/danmu/api/v2/search/episodes?anime=test` 200。

### LX 音乐：走同一端口

- 模块桥新增 **WebSocket 升级透传**（`proxyUpgrade`），LX 同步的握手不再需要直连 7794：`ws://<主机>:7788/m/music/` 实测能到子服务（无 authCode 时由子服务回 401，属正常鉴权）。
- 桥顺手修了 **Location 前缀**：子服务 301/302 现在会补成 `/m/<id>/...`，不会一跳跳出模块目录。

### 说明

- 聚多多的**列表**接口在机房网络可用；**详情/搜索**当前被上游挡（红果详情页改成了 jsvmprt 混淆、搜索接口 444），所以 T4 里它能出列表，详情要等上游恢复或在手机网络下验证。
- LX 同步服务本身没有网页前端（`/admin/` 也是 404），壳子不能当它的前端；它的界面在 LX Music 客户端，客户端填 `http://<主机>:7788/m/music` + 账号 `wanyuan/wanyuan`。

## v1.4.2

这一版盯的是「服务在跑，东西却不能用」的三处细节。

### 修复

- **聚多多的接口索引指错路**：上一版写的是 `/api/duanju/home`，实际路由是 `/api/home`（`duanju` 路由表直接挂在 `/api` 下），点进去只能拿到 `{"code":404}`。现在按实测逐条改成 `/api/home`、`/api/category`、`/api/search`、`/api/detail`、`/api/play`、`/api/platform`、`/__jdd/state`，并写清各自参数。
- **聚多多首次启动落在「青少年模式」**：djnode 的 `teen.txt` 缺省视为开启，首页只回一条「请先关闭青少年模式」。内核新增清单字段 `service.seedFiles`，第一次拉起前把 `teen.txt=0` 写进模块数据目录；已存在则不动，用户改过的不覆盖。
- **LX 音乐同步没有任何账号**：服务起来但 `/api/status` 一律 401，等于不可用。清单补默认账号（`LX_USER_wanyuan`，账号/密码都是 `wanyuan`，只监听回环），实测 `/m/music/api/user/login` 返回 200 并拿到 token。

### 其他

- 打包时顺手清掉子项目的 `logs/`，避免把本机运行日志带进包。
- 测试 36 例、lint 113 文件、架构与界面门禁全过。

## v1.4.1

这一版是把「打开按钮点进去看到什么」补齐，顺带做一轮巡检。

### 打磨

- **纯 API 子服务的「打开」不再落在 JSON 上**：聚多多（djnode）只有接口没有网页，原来点进去是它自带的半成品首页，卡在「正在加载…」。清单新增 `infoRoot` / `apiIndex`，根路径改成一张接口索引页（状态、端口、真实接口、统一出口地址），管理台按钮文案也随之变成「接口」。
- 索引页对模块名与接口路径做 HTML 转义，`<script>` 这类路径不会被当成标签执行（新增用例覆盖）。
- 文档口径同步：`npm test` 36 例，命令清单与 README 对齐。

### 巡检记录（v1.4.0 包实测）

- 管理台六个页签逐个点过：`Legado / TVBox / AI 助手 / 自动化 / 模块 / 接口` 都有视图，无 JS 异常、无 4xx/5xx 资源；模块页 8 行子模块。
- 按钮真连线：停用弹幕 → 7793 端口关闭、summary 少一个 running；再启用 → 端口回来、`/m/danmu/` 200。
- 双出口联动：启用成人模块 → `/json/adult.json` 200、纯净仍 324；关掉 → 立刻 403。
- 端口：`0.0.0.0:7788` 唯一对外，7790/7791/7793/7794/5321 全在 `127.0.0.1`。

## v1.4.0

这一版做三件事：**只开一个端口**、**IPTV 退出一线**、**增强服务开包即用**。

### 单端口：只暴露 7788

- 子服务一律绑回环：`supervisor` 给所有服务进程兜底注入 `HOST/BIND/BIND_IP/BIND_HOST=127.0.0.1`，manifest 可覆盖；jdd 加 `--bind 127.0.0.1`，music 用 `BIND_IP`，danmu 用 `DANMU_API_HOST`（并给 vendored 代码补了 `options.host` 支持），adult 用 `HOST`。
- 实测 `ss -ltnp`：`0.0.0.0:7788` 是唯一对外监听，7790 / 7791 / 7793 / 7794 / 5321 全在 `127.0.0.1`。
- 子服务界面与接口统一走 `/m/<id>/` 桥：桥在服务未就绪时最长等 40s，不再开包瞬间点「打开」吃 502；声明 `bridgeRewrite` 的模块会把 HTML 里的绝对路径改写到 `/m/<id>/` 并注入 `<base>`，视频 Range 与 SSE 原样透传。

### IPTV 默认不要

- 判定从 `!== false` 改为 `=== true`，出厂 `config/sources.json` 写 `iptv.enabled=false`：不建 IptvManager、不出页签、不出统计卡、不复制 `iptv.json`。
- 需要的人仍可在配置里手动打开，功能没删。

### 开包即用

- **插件包（DSPlayer 服务包）之前根本没带 `vendor/`**：jdd / danmu / music / adult 的目录在手机上不存在，模块页全是「缺目录」。现在 `vendor/projects`（含各自 `node_modules`）与 `vendor/collections` 一起进包，只清 `data/`、`.git`、缓存。
- 绿色包与插件包的出厂 `config/modules.json` 统一为「除 adult 外全开」，原生模块同步启用，服务型模块并行后台起，不需要手工逐个点「启用」。

### 验收

- `npm test` / `npm run arch` / `npm run ui` / `node scripts/lint.mjs` 全过；解压绿色包实测：只监听 7788、`/m/jdd|danmu|music/` 均 200、`/json/pure.json`、`/t4.json?cat=film`、`/json/adult.json` 403 符合预期、管理台无 IPTV 页签。
## v1.3.1

这一版是「打磨 + 对账」：把散在各处的重复实现收口，把「界面能点」升级成「点下去真的接上了后端」。

### 去重

- **站点标签 `hostLabel()` 收到 `core/http.js`**：AI 修源、AI 造源、源列表三处各有一份「取 hostname 去 www」，行为一致、代码三份；现在一处实现，缺值统一返回空串。
- **`requireSource()` 收到 `routes/shared.js`**：源详情与聚合查询共用同一个 400 文案，不再两边各写一遍。
- **`core/text.js` 补 `escapeHtml / fillTemplate / sha1`**：管理台与 IPTV 两个 `esc`、AI 生成与归因两个 `fillTemplate`、技能库与仓库身份两个 `sha1` 全部改成引用同一份。前端同理，`escHtml` 收进 `00-core.js`，猫源页不再自带一份。
- 前端相对时间合并为 `agoText(t, empty)`：毫秒时间戳和 ISO 字符串都能吃，订阅列表与自动化页共用。

### 修复

- **恢复被自动停用的源后，连续失败计数没清**：源刚放回来，下一轮停源作业看到旧计数 ≥2，会立刻再停一次；现在恢复时同步清计数并落盘（新增测试覆盖）。
- **纯净出口的条数把成人源算进去了**：列表分母与子页签「全部 174」用的是全库；切到纯净显示「163 / 174」，看着像丢了 11 条。现在分母、子页签计数都跟当前出口走，纯净 163 = 书源 151 + 漫画 10 + 订阅 2。
- **导入面板只能靠再点一次「导入源」收起**：面板头部加「收起」，并支持 Esc 关闭。

### 新增

- **`npm run ui` / `scripts/check-ui.mjs`**：静态核对三件事——脚本引用的 id 都在页面上、按钮都有落点、前端 58 条 `api()` 调用都能在后端 96 条路由里找到（拼接路径会把动态段折成 `:id` 再比）。同时拦「重复 id」和「前端还在用旧 `esc(`」。
- **`test/ui.test.js` 4 例**：接线正常、错误路径能被识别、拼接解析正确；进 `npm test`。
- **打包门禁加一道**：`build-portable.sh` 先跑架构检查，再跑界面接线检查，任一不过直接停。

### 测

- `npm test` 28 → **33 全过**；lint 113 文件干净；`npm run arch` 通过（194 条跨层 import，9 个模块清单正常）。
- 真机（390×844）巡检七个页签：无 JS 异常、无 ≥400 响应；纯净/成人切换后条数、分类条、子页签同步变化（163 ↔ 11）；导入面板开关、自动化 4 个作业、模块树 9 行、出口计数（326 / 15）都正常。
- 接口冒烟：`/json/pure.json`、`?cat=book`、`/t4.json?cat=film` 200，`/json/adult.json` 403（未开放），模块启用/停用、自动化总开关、恢复接口均 200。

## v1.3.0

这一版不加功能，只做「以后好改」：路由按领域拆开、分类字典下沉、依赖方向变成可执行的检查。

### 重构

- **`server/v1.js` 578 行 → 4 个文件**：`v1.js` 只剩挂载（10 行），路由拆成 `routes/sources.js`（源管理 15 条）、`routes/query.js`（内容查询 7 条）、`routes/meta.js`（健康/缓存/T4/矩阵 7 条）。接口路径、返回结构、鉴权一律没动，冒烟逐条比对过。
- **`taxonomy.js` 从 kernel 下沉到 core**：它是纯字典，源表和模块清单都要用；留在 kernel 会让 `core/registry` 反向依赖 kernel。5 处 import 同步更新。

### 新增

- **架构检查 `npm run arch`**（`scripts/check-arch.mjs`）：扫全部 import，按「core → kernel → server 单向」的规则报违规；唯一白名单是 `core/gateway → adapters`（网关的职责就是驱动适配器），写在 `ALLOWED_EDGES` 里并注明理由。同时校验 9 个模块清单的 `id/name/kind/version` 与目录名一致。
- **架构回归测试 2 例**：依赖方向为 0 违规、9 个内置模块清单齐全，进 `npm test`。
- **`docs/13-模块化地图.md`**：五层结构图、依赖规则表、模块三种 kind 与卸载五步、「加源格式/加分类/加页面/加接口/加模块/加作业」各改哪个文件、以及**还没拆的三个大文件与原因**。

### 测

- `npm test` 26 → **28 全过**；lint 108 文件干净；`npm run arch` 通过（189 条跨层 import，9 个模块）。

## v1.2.0

新增「自动化」：内置调度器 + 四个幂等作业，不依赖系统 cron。

### 新增

- **内置调度器**（`src/automation/`）：一分钟一跳，按「上次运行 + 间隔」判断到期，重启不重新计时；同一作业不并发；状态落 `config/automation.json`；定时器 unref，不拖住退出。总开关关掉后定时暂停，但「跑一次」仍可用。
- **四个作业**：
  - `backup` 配置备份（默认开，24h，保留 7 份）——`config/backups/<时间>/`；
  - `reclassify` 分类归位（默认开，24h）——字典外分组退回 `userGroup`、空分类按媒体补齐；
  - `quarantine` 自动停用死源（**默认关**，24h）——连续 2 次「搜索 0 且正文 0」才停，只停不删，一次最多 50 条，30 天前的体检结论不算数，需要 WebView 的源不动；
  - `sync` 上游同步（**默认关**）——检测到内置 `repo.autoSyncMinutes` 已开时拒绝执行，避免两个定时器抢仓库。
- **管理台新增「自动化」页签**：每行一个作业，带开关、间隔（6h/12h/24h/3天/每周）、上次结果（人话）、下次时间、「跑一次」；顶部总开关与「恢复被自动停用的源」。
- **接口**：`GET/PATCH /api/v1/automation`、`PATCH /api/v1/automation/:id`、`POST /api/v1/automation/:id/run`、`POST /api/v1/automation/restore`。

### 修

- **体检结果存到 cwd**：`healthFile()` 原来用 `process.cwd()/.runtime/health.json`，绿色包从别的目录启动就「体检结果全没了」，定时停源会拿着空数据判断。现在落在 `config/` 下，并保留旧位置的只读迁移。

### 测

- 新增 `test/automation.test.js` 5 例（死源判定、间隔校验、到期只跑一次、总开关生效、归位计数）；`npm test` 21 → **26 全过**；lint 104 文件干净。
- 实机验：`backup` 4 文件 / `reclassify` 341 条归位 0 / `quarantine` 第一轮 7 条待观察、第二轮停用 7 条、`restore` 一次全部放回（`pure` 回到 326）。

## v1.1.3

第五轮：分类从「一条一条改」变成「一批一批改」，顺带把分类字典补全给页面。

### 新增

- **批量改分类**：`POST /api/v1/sources/bulk`，`{ids, patch:{group|enabled}}`。校验与单条 PATCH 同一套规则：字典外的分类整批拒掉、一条都不写；找不到的 id 单独回 `missing`，不影响其余条目；单批上限 2000 条。
- **工具栏「批量改分类」下拉**：作用对象是「当前筛选结果」，和旁边两个批量启停同一口径，不用先勾选。实测搜「红叶书斋」缩到 1 条 → 改成漫画 → 书架 149→148、漫画 10→11，改回原样。
- **`facets` 多回一份完整字典**（`dictionary`）：筛选条只显示有源的分类，但批量改分类要能选到当前一条都没有的（比如把影视误归的几条挑成「音源」），所以选项从字典取，不再受「非空才显示」限制。

### 改

- 分类选项在页面上只从一处生成（字典），单条下拉与批量下拉共用，避免以后加分类时漏改一个地方。

### 测

- 新增 `test/bulk.test.js` 4 例（非法分类整批拒、missing 计数、空分类按媒体重判、缺参数报错）；`npm test` 17 → **21 全过**；lint 101 文件干净。

## v1.1.2

第四轮：把「分类」从只读变成可维护，顺手挖出一个会让分类永远对不上的老问题。

### 修

- **书源自带分组污染分类（根因）**：早期把 Legado 的 `bookSourceGroup`（用户自己的「玄幻」「都市」）和 TVBox 的 `group`（「推荐」）直接写进 `entry.group`。分类字典外的自由文本一多，界面就表现为「未分类一大堆、筛选条对不上、导入什么分类就多一种」。现在这两个字段改存 `userGroup`（原样保留、不参与分类），`entry.group` 只接受字典 id，没有就按媒体类型兜底（书本、视频影视、成人频道成人）；老数据在启动加载时自动归位，实测 341 条分布不变（影视 157 / 书籍 149 / 听书 9 / 漫画 13 / 网页 2 / 成人 11）、未分类 0。
- **分类改不动**：`PATCH /api/v1/sources/:id` 现在接受 `group`，传字典外的值直接 400 并列出可选项，避免又一次长出自由文本。
- **类型列直接改分类**：列表里的分类标签变成小下拉（长得像标签，点开才是下拉），改完立刻重算分类条与来源包条，不用刷新页面。

### 测

- 新增 `normalizeGroupFields` 2 例（书源分组降级、字典内保留与媒体兜底）；`npm test` 15 → **17 全过**；lint 99 文件干净。

## v1.1.1

第三轮细节完善，都是「用起来别扭」但不至于报错的地方。

### 修

- **切出口后分类条不重算**：在「纯净 / 成人 / 全部」之间切换只重画了列表，分类条和来源包条的条数还挂着上一个出口的数字，切到成人会出现「显示 163 条」点进去一条没有。现在切换会先重算两条筛选条，当前分类在新出口下为空时自动退回「全部」。
- **模块首页 404 像故障**：LX 音乐同步这类服务本来就没有首页，接口还要鉴权（`/api/status` 401）。以前点「打开」只看到一行 `Not Found`，现在桥接层把「模块根路径的 404」换成一页说明（模块中文名、接口挂在哪、要回管理台看日志），接口的 401/404 一律原样透传，不吞真实错误。
- 说明页标题原先打的是模块 id（`music`），改用清单里的中文名（`音乐同步`）。

### 改

- **搜索框能搜分类和来源包**：输入「漫画」「短剧」「源仓库」也能过滤。若输入的正好是另一个分类的名字（选了「书籍」又搜「漫画」），会临时跳过分类筛选在全部源里搜，并在计数行写明「已临时跳过分类筛选」——否则用户只能在当前类里翻，永远搜不到那批源。
- **单源详情补 `group` / `groupLabel` / `pack`**：排查「这条为什么在成人出口」时能直接看到归类结果。

### 测

- 新增 `test/bridge.test.js` 2 例（根路径 404 → 说明页、根路径 200 不改写）；`npm test` 13 → **15 全过**；`npm run lint` 98 文件干净。

# 变更记录

## v1.1.0

**「分类很杂」的根治：口径收到一份字典，页面按分类走。**

### 一、分类字典（`src/kernel/taxonomy.js`）

- 一级分类 8 类：影视·短剧 / 小说·书籍 / 听书·电台 / 漫画 / 直播 / 网页·订阅 / 音源 / 成人专区。短剧并入影视、电台并入听书，成人永远排最后。
- 模块分组 5 组：内核 / 内容源 / 增强服务 / 设备插件 / 成人专区。
- 归类三条：包路径优先（`collections/<目录>`）→ 媒体类型兜底（`novel→book`、`video→film`）→ 子服务接口按频道（成人 / 影视）。
- 清单里写字典外的 `category` 直接报错，不再静默落回默认值。

### 二、源表整理

- 新增 `scripts/normalize-sources.mjs`：补 `group`/`pack`、按接入点去重（file → url/api → 规则全文哈希），幂等可重跑。
- 341 条源全部归位：影视·短剧 157 / 小说·书籍 149 / 听书·电台 9 / 漫画 13 / 网页·订阅 2 / 成人专区 11；重复 0 条。出厂包 330 条（成人条目剔除），来源包 `repo 181 / yingshi 130 / duanju 9 / tingshu 5 / manhua 3 / diantai 2`，空包 0 条。
- 顺手修了 `pack` 没落盘的问题：只写 `group` 的话重启后「这条来自哪个包」就丢了。
- **踩坑**：不能对 Legado 的 `raw` 直接 `String()`——对象会变成 `"[object Object]"`，全库 174 条算出同一哈希，去重一次删到只剩一条。现在对象走 `JSON.stringify`。

### 三、页面

- 源列表新增分类筛选条（带实时条数，数据来自 `/api/v1/sources/facets`）；类型列显示「影视 · 短剧 · video」，不再只有裸 `mediaType`。
- 模块页按 5 组分区，每组带条数；组内按 order。
- 分类筛选与纯净/成人开关叠加生效。

### 四、出口与页面（第二轮）

- 配置出口支持 `?cat=<分类>`：`/json/pure.json?cat=film`、`/t4.json?cat=book`、`/json/all.json?cat=comic` 只出这一类；写错的 cat 当没写，不返回空配置。
- 源列表加二级「来源包」筛选（选了大类才出现），条数按分类 + 出口现算，和下方表格分母一致；分类条只统计 Legado 板块，避免「全部 341、下面 163 条」的对不上。
- 类型列改成标签 + 小号媒体类型（「书籍 novel」），不再把「小说 · 书籍 · novel」折成三行。
- 模块页：`packs-cn` 的包清单改成 9 行面板（名称 / 分类 / 已导入条数 / 导入按钮），删掉 prompt 选包；卸载确认写明会摘掉多少条源；子服务行显示「源 N 条」。
- 移动端：数据表在 390 宽下确实走卡片布局（实测 `tr.display=block`、宽 366），页面无横向溢出；工具栏、统计条、分类条、包面板都按两行收好。

### 五、校验

- 出口实测：`/json/pure.json` 326 条，`?cat=book` 149、`?cat=film` 153，`/t4.json?cat=comic` 13，`?cat=bogus` 回退 326。
- 新增 `test/taxonomy.test.js` 5 个用例（字典唯一性与顺序、媒体兜底、包路径映射、清单默认分组、非法分类报错），`npm test` 共 12 个用例全绿；lint 97 文件通过。

## v1.0.0

**从「一个源网关」变成「一个宿主 + 一套可插拔模块」。** 这一版把散在几个压缩包里的项目全部收进来，作为 `万源套件` 下的子模块，并给源管理加了纯净 / 成人两个出口。

### 一、内核（`src/kernel/`，7 个文件，全中文注释）

- `channel.js` 频道判定：域名层级标签 + 中文硬词 + 英文整词 ``，三级信号，模糊留纯净；支持 `override` 人工改判、`assertOpen()` 出口闸门。
- `supervisor.js` 子进程生命周期：`findFreePort` 顺延选口、`probeTcp` 探活、pid 文件收尸、`start()` 单飞防重复起。
- `bridge.js` `/m/<id>/` 反代：剥 hop-by-hop 头、流式转发、透传 Range/SSE。
- `pack.js` 源包导入：走目录、跳过 `sources.json (N).txt` 索引文件、按内容判频道（`force=true`）、脚本源单独判。
- `manifest.js` 清单校验：id 正则、kind 枚举、service 段路径、端口范围。
- `module.js` 三种基类（Base / Service / Native）、状态机、preflight 人话报错、`syncOutlet()`。
- `host.js` ModuleHost：依赖拓扑、级联启停、卸载五步、装回、`#autoImport`（以注册表里还有没有本模块源为准，不看状态标记）。

### 二、模块（9 个）

`suite`（套件本体）+ `sources-core`（源管理 · 双出口）+ `packs-cn`（8 个中文源包）+ `jdd`(7790) + `danmu`(7793) + `music`(7794) + `adult`(7791, adult, 默认关) + `app-tangqie`(2611, arm64) + `app-hongguo`(2599, arm64)。

### 三、双出口

- `/json/pure.json`、`/t4.json`、`/api.php/provide/vod` → 纯净源。
- `/json/adult.json`、`/t4-adult.json` → 成人源，未开则 403。
- `/json/all.json` → 全部，成人关着时退化成纯净。
- `POST /api/v1/channels/adult` 开关成人出口，同时联动 `adult` 模块启停；`POST /api/v1/sources/:id/channel` 人工改判单条源。

### 四、顺手修掉的老问题

| 问题 | 修法 |
|---|---|
| 500 个源启动即全量注册，启动 8s+ | 改「源包 + 显式导入」 |
| `sources.runtime.json` 曾被写成 0 字节 | `core/atomic.js` 统一 `tmp → rename` + `.bak` 自愈；`registry.save()` 串行化 |
| 并发落盘临时文件名撞车 | 临时名带 pid + 随机后缀 |
| `module ls` 退出后 jdd/弹幕 成孤儿占端口 | CLI 退出统一 `deactivateAll()` + `process.once('exit')` 兜底 `killAllSupervisors()` |
| 网关首包慢 | 惰性快照 + 预算预热 |

### 五、实测

- 4 个子服务 running（7790/7793/7794/7791）；源数 纯净 **326** · 成人 **16** · 合计 **342**。
- 成人出口未开 `curl /json/adult.json` → 403；打开后源数 12 → 16 动态生效；关掉回落 12。
- `module ls` 退出后无残留子进程。
- 内核 7 条单测全绿；lint 96 文件通过。

### 六、文档与打包

- 新增 `docs/10-模块化合并方案.md`（结构图、模块表、判定规则、卸载五步、迁移对照、运维）。
- `scripts/build-portable.sh`：打包 `vendor/`（不含运行数据、`.env`），默认**带**三个子项目依赖（zip 68MB，解压即可起 4 个子服务），`--slim` 出 30MB 小包；出厂状态「内置模块全开、成人与两个 arm64 二进制模块关」，并从运行时源库剔除成人条目。
- 新增 `install/modules-deps.sh`：按需给子项目装依赖，装不上只影响该模块，不拖垮主服务。
- 实测出厂包：解压 → `node src/index.js serve`，`/json/pure.json` 200（326 源）、`/json/adult.json` 403、`/m/jdd/` 200、`/m/danmu/` 200、卸载 danmu → 桥接 503 → 装回 → 200。

## v0.11.17

**这一版几乎全是「真机跑出来的错」，没有一条是拍脑袋加的。**

### 一、运行时源库被写坏过一次（最严重）

18:19 那一次落盘，`config/sources.runtime.json` 变成了 **0 字节**——252 个源的完整规则全在里面。原因是 `save()` 直接 `writeFile` 覆盖目标文件，进程在写的那一瞬间被回收就留下空文件，下次启动等于「源全没了」。

- 抽出 `src/core/atomic.js`：所有 JSON 落盘统一走 `写 tmp → rename`（同盘 rename 是原子操作），并保留一版 `.bak`；`registry`、`health`、`subscriptions`、`catvod/store`、`iptv/store`、`repo/manager` 全部改用这一个实现。
- 读的时候加自愈：主文件 0 字节或解析失败，自动回退 `.bak` 并打警告，不再静默按空库启动。
- 这次的现场是**从活着的进程里把内存数据写回**救回来的（252 条源、68 条走 `url`/`file` 的条目没有内联 raw，属正常）。教训写进代码注释，不是只写进日志。

### 二、三个「页面明明有，解析出来是空」的根因

- **`{{ }}` 里写的是规则，不是 JS**：`intro` 写成 `{{@@section.widget-tags@a.tag@text##(^|[\n])##🏷️}}` 的源，被拼成 `(规则)` 丢给脚本引擎 → `Invalid or unexpected token`，整条详情失败。现在 `#evalExpr` 先判「像不像 Legado 规则」（`@@`/`@css:` 前缀、`@text/@href` 后缀、`##` 替换段），是规则就走 `getString`，是表达式才走 JS。`esj zone` 详情恢复，7 章可列。
- **`<js>` 里的 `result` 是 HTML 字符串，不是元素集合**：老书源正文规则全是 `result.indexOf('class="ywskythunderfont"')` + `substring` 切片。我们把 `result` 包成了 cheerio 代理，而代理本身是数组，`result.indexOf(x)` 命中 `Array.prototype.indexOf` 返回 **-1**，于是 `seg` 恒为空。现在字符串方法（`indexOf/substring/split/replace/…`）先于 `in` 判定落到原始 HTML 上，`size/attr/text/select` 等元素方法仍走 cheerio。实证：`榕树下` 正文 0 → **644 字**。
- **JSON 目录被整块当章节名**：接口返回 `[{title,url}]` 的源没有 `chapterName/chapterUrl`，`refText` 把对象 `JSON.stringify` 了，书架上一排 `{"title":"第1章 …"}`。新增 `jsonField()` 按 `title/name/url/href` 取名与地址。实证：`you爱爱小说` 600 章、首章正文 **2292 字**。

### 三、「假红」也一起清掉

- **听书源被当正文 0 字**：`body` 一律按文字长度算，而听书返回的是音频直链（`text` 天生为空）。现在按类型判定：图片看 `images` 数、音视频看 `url`、文字看 `text`。`哔哩哔哩听书` 的 B 站音频直链是能播的，不该红。
- **零宽字符标题**：字体反爬站把数字编码成 `U+200B/200C/200D/FEFF`，标题显示成「第　　章」。`cleanTitle` 现在去掉这些不可见字符（`第章 测试`），具体数字不猜。

### 四、源修复从「能点」变成「能验、能退」

- **新增确定性修目录** `POST /api/v1/sources/:id/repair-toc`（`src/repair/toc.js`）：抓详情页 → 试 24 个常见目录容器 → 按「文案像第 N 章的链接数」打分 → **拿第一名去抓首章正文验真** → 通过才写回 → 写回后用真实 `detail` 复核章数。复核不过**当场自动回滚**，不在源上留坏改动。
- **新增改规则并回测** `POST /api/v1/sources/:id/rules`：`{"rules":{"ruleToc.chapterList":"dl dd a"}}`，落盘 + 清缓存 + 立刻跑五步诊断，`fixed` 只在目录与正文都过时才为 true。
- **新增回滚** `POST /api/v1/sources/:id/rollback`：修复前把整份 raw 存到 `config/repairs/<id>.json`（`sources.runtime.json.bak` 只保留上一版，修完立刻保存就把快照顶掉了，靠它回滚等于没有），回滚优先还原整份快照。
- **`repaired` 字段补进落盘**：早期 `save()` 的字段白名单漏了它，服务一重启「修复记录」就没了，回滚按钮也消失。
- 管理台「修复」改成两级：先跑结构修复（秒级、不要额度、失败自动回滚），救不了才交给 AI 出补丁。修过的源行上出现 `↺` 回滚按钮。

### 五、界面上的两处「废话」

- 源列表的「引擎」列在 Legado 板块下 183 行全写 `legado`，等于没信息。改成**站点域名**（同一站多个源一眼能看出来），全名进 `title`。
- IPTV 指标条最后一格是「进程已运行 154s」，跟直播毫无关系；换成**最后测速时间**——测速结果决定排序，时间过期了排序就不可信。

### 六、这轮真实修好的源（全部有复核）

| 源 | 结果 |
|---|---|
| 世界名著网 | 目录容器 `a[href*=".html"]` → **6909 章** |
| 5200小说网 | `#list a` → **483 章** |
| 笔趣阁·三人文学 | `dl dd a[href*='/book/']` → **113 章**，正文 5326 字 |
| 榕树下 | 正文 644 字（`result` 字符串方法） |
| you爱爱小说 | 600 章，正文 2292 字（JSON 目录字段） |
| esj zone | 详情不再抛 `Invalid or unexpected token` |

救不动的也是真实结论，不再假装：`51小说网/动漫屋/话本小说/新浪读书/新龙小说网` 详情页里根本没有章节链接（`站无目录`）；`txt520` 是 Cloudflare 403（`Just a moment...`）；`墨阁阅读/墨阁备用` 章节名与正文走 woff 字体映射，网关不解字体。

**测试**：`npm test` 252 条全绿；`node scripts/lint.mjs` 147 个文件语法正常。


## v0.11.16

**把「体检绿标」和「壳子里点进去到底行不行」绑死。之前有一段是脱钩的。**

审计时发现三类「看着正常、其实不能用」的假绿，都是我们自己造成的：

- **深检结果没回到 ok 上**：deep 体检明明跑了分类/翻页/详情/正文，失败只写进 steps 给报告看，`ok` 仍然是首屏那一判——首页挂着分类、点进去全空的源，照样显示绿的。现在新增 `settleRow()`：分类空/取不到、第二页与第一页完全相同、详情挂、有章节链接却解析为空、正文 0 字，任一条成立就是红，并把失败的步骤名记进 `fail`，界面上能直接看到「哪一步挂的」。
- **脚本类源的 empty 算通过**：`checkScript` 原来把 `alive` 和 `empty` 都判绿。empty 的意思是「脚本能跑但一条不出」，和 dead 一样是当下用不了，现在只认 alive。
- **详情失败留空**：详情取不到时 `chapters` 留空，前端只判 `=== 0` 和 `> 0`，空值两边都不命中，于是显示「已体检」。现在置 -1 并橙标「详情失败」，影视/听书源的集数改成各线路求和。

**顺带修掉两个「假」的来源：**

- **测试跑了真实配置**：`node --test` 的子进程 `execArgv` 是空的，只查 execArgv 的 `isUnderTest()` 认不出来，测试于是读了项目根的 `.env`——里面配了 `WANYUAN_TOKEN`，测试的 `test-token` 被顶掉，满屏 401。现在按 `NODE_TEST_CONTEXT` / argv 里的 `*.test.js` 判定，测试彻底跑在自己的配置上。252 条测试因此从「部分假绿」变成真的全绿。
- **兜底别拿「开始阅读」当目录**：目录页兜底只认「目录 / 章节目录 / 全部章节 / 章节列表 / 查看目录 / 最新章节」。以前把「开始阅读 / 点击阅读」也算进去，那指向的是某一章，解析出来必然是 0 条——那是假兜底，宁可判空。
- **清掉一条诊断残留源**（`顶点·诊断D`），源库只留真实在用的源。

**新增测试**：`test/health-settle.test.js` 9 条，把「首屏有东西但分类空」「翻页地址没拼页码」「站上本来没目录不算失败」这些组合钉住，避免又退回只看首屏的口径。

## v0.11.15

**一个藏在选择器层的老 bug：`@css:` / `@json:` / `@xpath:` 前缀一直没被摘下。**

Legado 允许在规则前写显式前缀来强制解析方式，比如 `@css:#chapterlist p a:not([href^="#"])`。我们的 `selector.js` 注释里写着支持，实现里却没有剥离这一步——整串被当成 CSS 选择器丢给 cheerio，`@css:` 本身成了无效选择器前缀，**必定 0 命中**。症状和「站点改版」一模一样：详情正常、目录 0 章，或者列表请求成功、一条都不出。

- **影响面**：全库 253 条源里 **45 条、427 处规则**带显式前缀。
- **修复**：`RuleEngine#query` 在 auto 模式下先摘 `@css:` / `@json:` / `@jsonpath:` / `@xpath:`（大小写不敏感），把模式改成声明的那个，再走原逻辑；不带前缀的规则完全不受影响。
- **实证**：`言情小说网AI`（这个源用了 18 处前缀）从 0 章 → **1347 章**，正文 2718 字正常取到。
- **测试**：新增 `test/rule-prefix.test.js` 4 条（CSS 剥离、大小写、XPath 剥离、无前缀回归），全绿。

**同批修掉两个让体检「假绿」的问题：**

- **详情失败被当成正常**：健康检查里详情取不到时直接 `return`，`chapters` 留空。前端判断是 `=== 0` 和 `> 0`，空值两边都不命中，于是显示「已体检」——列表有东西、点进去其实是错的。现在记 `detailFail` 并把 `chapters` 置 -1，前端橙标「详情失败」。
- **影视/听书源的集数没算全**：以前只数 `lines[0].episodes`，多线路源会漏，只剩线路没集数的源直接显示 0。现在把各条 line 的集数求和后再判断。

**全量重检（192 条，deep）的分布**：0 章 88 条，拆开看是三种完全不同的东西——

| 类别 | 条数 | 处置 |
|---|---|---|
| 站点连不上（9s 超时） | 39 | 网络/被墙，与规则无关，别修 |
| 分类页空/取不到（响应快但 0 条） | 18 | 站点反爬或分类地址失效，可试着换分类入口 |
| 站上本就没目录 | 12 | 灰标，换源比修源划算 |
| 目录规则待修 | 11 | 进修复队列（加密站/接口站为主） |
| 详情失败 | 8 | 上一行那个假绿问题，已修 |

## v0.11.14

**把「无章节」这批红标查清：一半是真的站方没目录，还有一部分能靠「目录页兜底」救回来。**

- **目录页兜底（新增）**：老门户站的详情页常常只有简介，目录在另一个页面（例如 `/info/123.html` 只有简介、`/book/123/` 才是目录）。以前规则里没写 `tocUrl` 就直接解析详情页，出来 0 章。现在解析出 0 章时会退一步：翻详情页找「目录 / 章节目录 / 全部章节 / 查看目录」这类锚文本，跳过去用同一套 `chapterList` 规则再解析一次，只重试一轮防止打转。实测 `篱笆好文学` 由 0 章 → **600 章**，`content` 步跟着通了。
- **0 章归因（新增 `tocDiag`）**：0 章不再一律报红。取详情页里章节型链接的密度（文案像「第 N 章/节/话/回」的锚点，或 `/数字/数字.html` 这类地址去重后计数）分两种：
  - `site` —— 页面上就没有章节链接，站点只给了简介或首章（引流站/需 APP）。灰标「站无目录」，修不动，不进修复队列。
  - `rule` —— 页面里有章节链接却解析为空，是规则的事（选择器过时、加密章节要 jsLib）。红标「无章节」，可进修复队列。
  体检 step 文案会带上归因：`《书名》0 章/集 · 站上无目录`。
- **jsLib 环境补齐**：26 条源带 `jsLib` 公共函数库，缺一个类就整段初始化失败，后面的章节列表和正文解密全废。这次补了 `java.lang.Thread`（sleep/currentTimeMillis）、`java.lang.System`、`java.lang.Runtime`、`java.math.BigInteger`（用 BigInt 实现 add/subtract/multiply/divide/mod/pow/compareTo/toString(radix)）、`java.nio.charset.Charset`+`StandardCharsets`、`ByteBuffer`，以及沙箱全局的 `JavaImporter`（按包名从 `Packages` 取并合并，配合 `with(...){}` 用法）。`test/legado-java.test.js` 6 条仍全绿。
- **实测抽查**：`觅涯网` → 站上无目录（单篇文章站，详情页即正文，没有目录容器）；`51小说网` → 详情页只有「开始阅读」一条，目录页也只放了首章，属站方限制；`红袖招` → jsLib 初始化已不再报错，但目录仍是 0 章，判断为加密站规则问题，留在「目录规则待修」里。

## v0.11.13

**全量重检 174 条 Legado 源，把「翻页重复」这个假红标彻底查清，并把翻页状态拆细。**

- **全量数据（174 条，全部连得上）**：翻页正常 73、单页 52、分类请求失败 23、分类空 26、**真重复 0**。上一版列表上那 50 个「翻页重复」红标，重检后一个都没有了——病根是体检抖动 + 判定口径太粗，不是源坏。
- **翻页状态拆成五种**，因为处置完全不同：
  - `ok` 正常翻页
  - `single` 第二页没内容——站点就一页，灰标「单页」，不算毛病
  - `empty` 分类第一页请求成功但一条没解析出——橙标「分类空」，值得看
  - `nofetch` 分类页超时/5xx——橙标「分类取不到」，等会儿再看
  - `noclass` 源本身不带分类页——灰标「无分类」，正常
  以前这五种里有四种都被糊成「翻页空 / 翻页重复」，红的灰的分不清。
- **分类第一页也加重试**：跟第二页一样，空就等 500ms 再来一次。实测春色书阁、爱曲小说这类，第一次请求 503/超时，第二次就正常——不重试的话每跑一次「分类取不到」的数量都不一样。
- **「修翻页」不再白跑**：只对 `dup`（真重复）和 `param`（页码没拼进 URL，我们能修）下手。`empty` / `nofetch` 是站点侧的事，改写法没用，以前把它们也塞进去，就是那几次「六条源跑五分钟零成功」。
- **其他分项**：无章节 21 条、正文空 6 条、首页没条目所以没往下测的 66 条（这部分不算坏，只是没测）。

## v0.11.12

**列表上那 50 个「翻页重复」的红标，基本都是体检自己抖出来的。**

- **发现**：抽查同一批源连续跑两次深体检，结论会从 `dup`（第二页和第一页一样）跳到 `empty`（第二页空）。也就是说这一栏的红标不稳——同一时刻看是红的，过一会儿再看就绿了，用户根本没法据此判断。
- **第二页重试**：判定前如果第二页是空的，等 500ms 再请求一次，仍空才认。改完连跑两遍，8 条原本标 `dup` 的源结论完全一致了：6 条 `empty`、2 条 `none`，**没有一条真重复**。
- **结论**：这 50 条「翻页重复」是误报，病根是体检抖动，不是源坏。对应地在列表上，`empty` 从红标「翻页空」改成灰标「单页」（站点就一页，不算毛病）；真重复的红标只留给地址变了内容还一样的情况。
- **新增「页码没生效」一档**：体检现在会把第二页真实请求的地址记下来（`pagingUrl`）。如果第二页和第一页的地址一模一样，说明页码压根没拼进 URL——这是我们模板能修的；地址不同内容却一样，才是站点不认页码，修不动。以前这两种混在一起，都被叫「翻页重复」。
- 顺带：`makeList` 多返回一个 `url`（这次真正请求到的地址），便于回溯每次体检到底打了哪个地址。

## v0.11.11

**上一版按「页面多大」给搜不到分了四类，实测发现分不开——这版改成按首页当基准。**

- **分类推翻重做**：v0.11.10 用响应体大小判「规则不对 / 被站点挡」，实测两种样本打了脸：小海苔搜什么词都回一张 3KB 的「搜索结果 1/1」空壳；共青春影院回 24KB，但里面全是 CSS 和一句 `window.location.href='/map.html'` 的跳转脚本，一条结果链接都没有。**页面大小跟「谁坏了」没关系**，按它判会误导人去修根本修不出来的源。
- **改拿首页当基准**：`works` 能搜到 / `searchOnly` 首页正常但搜索拿不到（源能看书，别删）/ `down` 首页也空（站点大概率挂了）/ `unsupported` 引擎明说没搜索能力。判定只多一次 home 请求，而这次请求本来就要走（要拿首页书名当关键词）。
- **关键词改成首页那本书的完整书名**：原来只取前两个字（「女皇」），取「女皇的神途」这种全名才搜得准。逻辑上也更硬：站点自己首页展示的书，拿书名都搜不到，就不该怪我们的解析规则。
- **订阅源别再报「站点挂了」**：rss 短剧源本来就没搜索，之前被归进 `down` 说「站点大概率挂了」，现在归 `unsupported`。
- **结论（实测 10 条体检标「搜不到」的源）**：能搜到 0、站点搜索链路不通 8、本来没搜索能力 2、能确证是规则坏的 **0**。这批源没有修的价值——搜索接口被拦或站点没给结果，规则怎么改都搜不出来。

## v0.11.10

**上一版我自己埋了个雷，正好炸在「能救回来的那批」上。**

- **修 `Assignment to constant variable`（v0.11.9 的 bug）**：空页重试那段的响应对象写成了 `const res`，重试成功要把 `res` 换成第二次的响应时就抛错，整个搜索直接失败、还进熔断。也就是说**重试只要真的救回来了就报错**，没救回来反而正常返回 0 条——症状看着和「站点限流」一模一样。改成 `let` 后实测红叶书斋三个词全中：玄幻 5 条、斗罗 5 条、剑来 5 条（原来全记 0）。这个 bug 单测抓不到（要真打站点才触发），靠日志里的报错文本才揪出来。
- **「搜不到?」做成可点的**：点一下当场换三个词实搜，回答「这站真没这本书」还是「它把我挡了」。判定分四类：`works` 能搜到、`rule` 页面正常但没解析出条目、`blocked` 上游回空页、`down` 请求失败。三类在壳子里长得一模一样（都是 0 条），处置却相反。
- **搜不到分流（新增按钮）**：一次把体检标「搜不到」的源全实测分桶，**能搜到的当场把条数回填进体检报告**，列表上直接变绿，不用你再手动忽略。实测 10 条：能搜到 0、没解析出 7、被站点挡 1、搜不动 2。
- **响应体大小打通到判定层**：`makeList` 加 `rawLen`（不参与业务，只给诊断），网关透传。2.5KB 这条线是实测出来的——红叶书斋空页 994 字节，正常结果页 15KB+。
- **措辞改准**：`rule` 那类不再说「规则对不上，该修源」，改成「可能这站没这几本书，也可能规则对不上」。实测小海苔回的「搜索结果 1/1」空壳只有 3KB、篱笆好文学 4KB 也没条目，两种情况肉眼分不开，硬说是规则问题会误导人删源。

## v0.11.9

**体检说的「搜不到」，多半不是源坏了。**

- **体检关键词改成两个**：原来拿首页标题的前三个字去搜（「斗罗武」这种半截书名），站点当然搜不到，53 条源被记成「搜不到东西」。改成「前两个字 + 斗罗」两个词，任一有结果就算通过——快文学当场从 0 条变 2 条（关键词「御鬼」）。每次多花一次搜索，但误判的成本比这高得多。
- **搜不到不再直接判死**：列表上的「搜不到」改成「搜不到?」，鼠标停上去会说「可能是站点限流，也可能确实没有这几个词的书」，体检报告里同步加 `searchNote`。**结论**：0 条 ≠ 源坏，别照着删。
- **空页重试**：有些站连着搜第二个词会回一张 1KB 的空页（反爬），换个词再搜还是空。现在遇到「0 条 + 响应体小于 2.5KB」会清掉该站 cookie、加随机参数重发一次，仍空才认。代价是真的搜不到时多花约 1 秒。
- **先搜再翻页**：「翻页」要对同一站点连发两次分类请求，跑完再搜索，有些站已经把搜索挡了。体检顺序改成 home → search → category → paging → detail → content。
- **`/diag` 多一步 search**：以前单源诊断只有 home/category/paging/detail/content，唯独没有「搜不到」这一项，而这恰恰是最常被问的。现在诊断会写清「「斗罗」→ 0 条」以及每次试的词和条数。

**踩坑记录**：为了查这条，先怀疑模板只渲染一次、再怀疑 cookie 污染、最后才用临时日志把真实请求 URL 打出来——`searchkey=%D0%FE%BB%C3`（GBK 编码正确）、响应 994 字节（一张空页）。教训是**先打印上游到底回了什么，再猜代码**。

## v0.11.8

**影视源终于有专用导入表单，翻页修不动的也不再每次白跑五分钟。**

- **「导入影视源」不再借通用面板**：原来这个按钮只是把跨板块的导入框翻出来，JSON/XML、drpy、Python 三种填法的说明全堆在同一段小字里。现在按类型分三个胶囊（配置 / JS / Python），地址示例、粘贴框提示、失败解释各说各的：贴一个网页地址会被拉回 HTML，这条只对 JS 源有意义。
- **修翻页记住失败**：这批「第二页和首页一样」的源，试十几种写法全不通，实测 6 条 5 分钟零成功——根因在站点侧（只给一页、或分类页要 POST），不在翻页写法。现在失败会写 `pagingTried`，七天内不再重试；按钮也第一次会说清「没有可试的源了」，不再静默空转。
- **体检完给下一步**：报完「N 条有问题」顺带说清哪类该点哪个按钮——翻页重复的先去「修翻页」，修不动的用质量筛选「翻页翻不动」捞出来停用。
- **踩到的坑**：`00-core.js` 里先调了 `bindTvboxTools()`，本分片在后面才执行；用 `var` 定义的导入配置当时还是 `undefined`，`TB_IMP[kind]` 直接抛错，整段管理台脚本停在那里——表现为页签点不动、列表永远「加载中」。改成函数声明（会提升）后恢复正常。改完用无头浏览器 dump DOM 验过：`#tvbox/cms` 能直达，二级 tab 和引擎分栏都落在对的位置。

## v0.11.7

**批量修从「点了没反应」变成真能用：两套判活口径合成一套。**

- **批量和体检原本各测各的**：体检看的是「首屏有没有内容、翻页重不重复、搜不搜得到」，批量修看的却是探活通不通。于是体检标红的 98 条传进批量修，全部回一句「本来就可用」——两把尺子量同一件事，谁也没错，活却干不成。
- **扫和修拆开**：现在的批量修是两段。先对一批源跑 `probeEntry`（跟批量复检同一个口径），挑出真跑不通的；再只对挑出来的重建规则并当场复验。扫描便宜、修复贵，扫 60 条只为挑那 3 条，没必要全修。后端 `fixBatch` 的参数相应变成 `{ limit 扫多少, fixLimit 最多修几条 }`，前端用两个输入框问你要。
- **体检标红不再是修复目标**：翻页空、搜不到属于「源能跑但体验差」，各有一键入口（修翻页、行内修复）。拿它当重建目标，会把本来能用的源改坏。实测扫 30 条：26 条探活通过、5 条不通，其中春色书阁当场判成站点故障（上游 503），另一条 `未来天王小说-v1` 探活 0 条但首页正常，按「无需修复」跳过——这两种都不该硬改。
- **返回结构带上扫描量**：`{scanned, broken, fixed, siteDown, failed, skipped, rows[]}`，每行标 `ok / fixed / site / failed / error`，前端提示直接读这几个数，不再自己拼。

## v0.11.4

**批量复检 + 前端模块化。前者让「导入一百个 .js」这件事真的能收尾，后者让改一个板块不用先滚过另外五个。**

- **批量复检（新）**：影视站工具条加「批量复检」，按当前分类逐条真跑 `init → home → category → search`，并发 6，跑完报「N 条：活 M / 死 K / 只能连上搜不到 W」。有死源就弹一张名单问「删掉？」，删完直接刷新列表。
- **判活不能看 home（本轮踩到的坑）**：原体检只调 `home`，而 drpy / Python 源的 home 是脚本里写死的分类表，根本不发请求——18 个过期 drpy 源会全绿，一个都挑不出来。复检改走 `probeEntry`，判活看 search 这一关。实测：360影视 603ms、光速资源(Py) 1390ms / 20 条，都是真请求。
- **`gateway.home(id, opts)` 的 opts 一直没生效（已修）**：签名上第二个参数是缓存选项，实现里却把它当 params 传下去，`{skipCache:true}` 被整个丢掉，于是「体检」测的是 TTL 里的旧结果，3ms 就「通过」。现在 `home(id, {})` + opts 正确透传，体检和 /diag 都跳过缓存。
- **前端拆成 12 个分片**：`admin/app/00-core`（共享状态与工具）、`10-quality`（体检徽标）、`20-sources`、`30-tvbox`、`40-health`、`50-import`、`55-preview`、`60-repo`、`70-ai`、`80-iptv`、`90-cat`、`99-router`。服务端按文件名排序拼成一段再注入，**仍然是一个 IIFE、一个作用域**——拆文件不拆作用域，就不用发明全局命名空间和依赖注入。`admin.js` 里加了前缀校验：没有两位数字开头的分片直接报错，免得字母序把 tvbox 排到 sources 前面。
- **lint 认分片**：分片单独一个不是完整程序，`node --check` 必然报「缺右括号」。lint 改为把 `admin/app/*.js` 按同样规则拼起来查一次——漏括号照样挡得住，误报没有了。

## v0.11.3

**TVBox 板块拆成三种形态看得见：JSON / XML 配置、JS 源（drpy）、Python 源。以前「影视站」里只有 67 条 CMS，看不出还认不认 .js / .py。**

- **引擎分栏**：影视站顶部加 `全部 / JSON·XML 配置 / JS 源（drpy）/ Python 源`，标签上直接写条数，切过去才不会是空的。空栏的提示文案也按引擎写：JS 栏告诉你贴 `.js` 地址，Python 栏告诉你得是 `class Spider(BaseSpider)` 那种。
- **导入认 `.md5`**：`/api/v1/sources {url}` 现在先判后缀，`.md5` 交给猫源宿主（下载 + 校验 + 起实例），**不进注册表**——它不是一条源，是一个能装几十个站点的宿主。以前这种地址会被当成脚本文本登记成一条假源。前端提示也跟着改：「已接入猫源实例，正在拉站点表」，不再是「导入 0 条」。
- **本地文件放宽**：`accept` 从 `.json,.txt` 加到 `.json,.xml,.txt,.js,.py,.m3u`。原来只能拖 JSON 进来，现在拖一个 drpy 的 `.js` 或 hipy 的 `.py` 也能直接登记。
- **IPTV 拆三块**：`上游源 / 频道 / 播放地址`，跟另外两个板块一样有二级 tab。频道 436 条一展开就是两屏，人和「上游只拉了 2 个」这件事被挤在同一个滚动条里，很难对上。
- **上游表删除收进 `×`**：和源管理页一致，不再有一个比「重拉」「测速」更醒目的「删除」按钮。

- **猫源同址不再重复建实例**：手动加过一次、又通过订阅拉一次，`upsert` 按 URL 派生 id 会得两个（`xuenai` 和 `ghfast-xuenai`），面板上就变成「8 个实例、6 个源」。现在先按地址找已有实例，命中就复用 id。
- **安装包补全配置**：原来只打 `sources.json / vars.json / repo.json`，`iptv.json`、`catvod.json`、`catvod-sites.json`、`subscriptions.json` 全丢——装完 IPTV 一个台都没有、猫源一个实例都没有。现在一起带上，实测解包即起：192 条启用源、IPTV 上游在、Python 源 `alive` 20 条。
- **源文件路径改成相对应用根**：`examples/py/光速资源.py` 之前以绝对路径落盘，换台机器就是死链。现在按应用根解析、按相对路径存，打包后换机可用（已在解包副本里实测）。

**实测数据（如实记）**

- dr_py 仓库的 `js/` 目录（188 个 drpy2 规则文件）拉了 18 个有代表性的：**只有 360影视 一条可用，18 条里 1 条活**。其余在 `search` 阶段就死了——这批规则多是 2022–2023 年的，站点域名早换了。死源已删除，只留活的，不拿数量充门面。
- Python 源公开库里基本没有能直接用的（dr_py 的 `py/` 是解析插件，不是 `BaseSpider`），所以自己写了一条 `examples/py/光速资源.py` 接 CMS 采集接口验证链路：`search` 返回 20 条、2.3s、`caps` 六项全开。

## v0.11.2

**订阅能自己拉了，体检能自己修了：源不再是一次性导进来的静态清单。**

- **订阅（新）**：`src/subscriptions.js` 管一组订阅地址，`config/subscriptions.json` 落盘。默认 12 小时刷一轮，启动 45 秒后先跑一次；同一个地址重复添加 = 立刻刷新并复用那条记录，不会堆重复。拉回来的东西按后缀自动分流：`.md5` / `index.js` 走猫源 `catvod.store.upsert + reload`，`.m3u` / `.txt` 走 IPTV `iptv.addSource`，其余（书源 JSON、TVBox 配置、drpy）走 `src/core/importer.js` 的 `importFromUrl`，URL 猜测引擎的逻辑和 v1 接口共用一份，不再各写一套。
- **订阅面板**：源管理页顶部一个折叠条「N 条 · M 启用 · 最近同步 X」，展开是地址、间隔、状态、下次时间、立即刷新、停用、删除。默认收起，不占首屏。
- **源体检按板块跑**：`/health-report?refresh=1&deep=1&ids=a,b,c` 只体检指定源。以前在 Legado 页点体检，会把 67 个影视站一起请求一遍，等的是别人的时间。前端按当前板块切 20 条一批，跑完汇总「N 条，M 条有问题」。
- **「深度体检」改名「源体检」**：名字对应「维护 + 修复」这件事，不再是单纯测可用性。
- **行内「修复」按钮**：体检出问题（连不上 / 翻页空 / 翻页重复 / 搜不到 / 无正文）的行，操作列出现橙色「修复」，点了走 `POST /api/v1/ai/fix`——先诊断、出补丁、再回归验证。非 Legado 引擎后端会明确拒绝，前端提示「这类源要按需用 skill 重建」，不拿规则补丁去硬套 Python / drpy / 猫源。
- **操作列不再掉行**：加了「修复」之后 `修复 测一下 T4 ×` 会被挤到第二行，行高翻倍。`td.l-act` 加 `nowrap` 后四个按钮一行放下；「删除」顺手改成安静的 `×`（悬停才变红），删除这种不可逆动作不该和「测一下」一样显眼。
- **状态文案对齐**：「二页空」→「翻页空」，「搜索 N」→「搜到 N」，跟旁边「翻页 ok / 翻页重复」一套说法。

## v0.11.1

**按板块重排管理台：Legado / TVBox / IPTV 各管各的，指标条也跟着板块走。**

- **导航三板块**：`Legado`（书源 / 漫画源 / 订阅源）、`TVBox`（CatVod 猫源 / 影视站 CMS·drpy）、`IPTV`（直播），后面跟 `源仓库 / AI 助手 / 接口` 三个工具页。猫源不再是独立页签，它本来就属于 TVBox 生态。
- **每个板块一套指标条**：以前 12 个指标平铺，切到哪个页都看到「猫源站点 185」这种跟自己无关的数。现在 Legado 看「Legado 源 184 / 可用 174 / 书源 166 / 漫画源 11 / 订阅源 7 / 已运行」，TVBox 看「猫源实例 6 / 猫源站点 185 / 影视站 67 / 可用 16 / 上游仓库 5 / 候选入库 370」，IPTV 看「频道 436 / 线路 467 / 实测可用 68 / 上游源 2 / 已测 435」。
- **Legado 板块带二级分类**：全部 / 书源 / 漫画源 / 订阅源，标签上直接写条数，点一下只筛这一类。源表只显示 Legado 系，其它引擎不会混进来。
- **TVBox 板块两块**：「CatVod 猫源」是原来的猫源页（实例卡 + 站点表 + 探活 + 分页），「影视站」是 TVBox 配置 / CMS / drpy / Python 源，67 条，带测一下和 T4 直链。
- **子面板也进地址栏**：`#tvbox/cms` 能直接发给别人，打开就停在那块。
- **指标条被 `loadSources()` 重置的 bug（已修）**：初始化时无条件把指标条切回 Legado，导致用 `#tvbox` 直达时上面还是 Legado 的数。
- **卡片标签丢失（已修）**：重写指标条时把 `data-label` 换成了 `<span>`，而标签是靠 `.card::after{content:attr(data-label)}` 画出来的，结果只剩数字没有说明。已改回。

## v0.11.0

**这一版把猫影视（CatVod / T3）那一整套源接进来了：6 个 `index.js.md5`，325 个站点，208 个实测可用（64%）。**

- **猫源宿主（新）**：`index.js.md5` 只返回 32 字节校验值，本体在别处（301 到一个伪装成 `.jpg` 的 JS）。`src/catvod/store.js` 负责「`.md5` ↔ 本体」互转、URL 内嵌 basic auth（`http://user:pass@host/…`）拆到 `Authorization` 头、下载后校验 md5、落盘 `<configDir>/catvod/<id>.cjs`，并把原始 md5 记进 `.meta.json`。六个 bundle 实测 md5 全部对上（牛二 6848502B、kstore 6848324B、雪乃 664046B、Lmentor 10253804B、豆儿 9079455B、沐辰 1346868B）。
- **宿主要什么就给什么**：这些 bundle 是给 App 用的——导出 `{start,stop}`，`start()` 里自己起 `CatVodSpiderios listening on 127.0.0.1:9988`，端口只认 `DEV_HTTP_PORT`（`start({port})` 无效），并要求宿主提供 `globalThis.catServerFactory`。`runner.cjs` 用子进程 + 注入 `catServerFactory = http.createServer` 把它们顶起来，`CATVOD_DISABLE_AUTOSTART=1` 关掉自启，就绪打 `CAT_READY <port>`。
- **协议不是根路径**：`POST /home` 在 CatVodSpiderios 上恒 404。真正的站内路由是 `POST /spider/<key>/3/{home,category,detail,play,search}`，其中 `<key>` 取自 `api` 字段（`/spider/douban/3` → `douban`），而 `config` 里的 `key`（`nodejs_douban`）是另一套命名。踩这个坑时所有站点都返回空。
- **探活 325 个站点、208 可用**：并发池（默认 12，上限 32，单站 15s），调 `home` 看能不能吐分类，结果按「可用优先 + 耗时升序」排。中位 29ms、p90 3.4s。分源可用率：kstore 69/95、douer 47/62、niuer 68/95、lmentor 11/22、xuenai 11/35、muchen 2/16——Lmentor 与沐辰的 `/config` 是 500（依赖 App 侧宿主装饰），但它们的站点接口本身还能用，所以静态扫出来的站点并非全废。
- **探活结果落盘**：325 个站点跑一轮要五分钟，手机重启一次不该重跑。结果写 `config/catvod-probe.json`，`CatHosts.load()` 时读回；跑的过程中 `results` 数组就已经挂在接口上，边跑边能看（348 行里的空位在返回时过滤）。
- **站点表缓存**：六个 bundle 加起来 30MB，串行启动 20s 以上，面板打开就是转圈。现在 `allSites()` 命中 `config/catvod-sites.json`（10 分钟内）直接返回，`/cat/sites` 从 12.3s 降到 **0.13s**，325 条照旧。
- **猫源适配器**：`src/adapters/catvod/index.js` 把站点映射成统一源条目，`wrapPlay = true`——播放地址是网盘 base64 token 而不是直链，`/t4/<token>/<key>?play=&flag=` 回传后再由 `play` 动作换取真地址。实测 niuer/duoduo：home 6 分类 208 条、category 72 条 / 64 页、detail 3 线路。
- **管理台「猫源」页（新）**：KPI 加「猫源实例 / 猫源站点」（站点数取磁盘缓存，进程没起也显示 325 而不是 0）；实例卡支持启动 / 重下 / 停用 / 删除，未启动时端口显示「按需分配」、按钮显示「启动」；站点表可按「快者优先 / 名称 / 可用优先」排，带搜索、全量探活、导入可用。
- **指标条排版**：12 个指标在 1440 下原来是 10+2，末行孤零零两个漂着。列宽从 132px 调到 205px，落到 6 列 → 6+6 齐平；1024 落 4 列 → 4×3。
- **前端 `esc` 未定义（真 bug，已修）**：猫源表格里站点名含 emoji 和书名号，转义函数只写在服务端，前端一渲染就抛 `esc is not defined`，整页卡在「加载中…」。现在前端补了一份。
- **测试**：`test/catvod.test.js` 10 条——地址互换与 auth 拆头、id 推导、`normalizeConfig` 四类、`catEntryOf`、源码扫描（含 `\u{1F349}` 码点还原）、Client 五动作全 POST 且路径正确、403/缺 Cookie 错误归一、适配器全链路、指纹不撞、md5。

## v0.10.4

**这一轮没有新需求，是把「真机上还会出错的地方」挨个找出来修。四处都拿实跑数据验过。**

- **漫画章节全 404（真 bug，已修）**：日志里 `vod_play_url` 长这样——`{"__jsoup":true,"length":1}$https://songzimanhua.com/book/14422/%7B%22__jsoup%22…`。根因是 Legado 的 `<js>` 章节规则通常 `return org.jsoup…select("a")`，交回来的是元素集合；跨线程序列化时 `JSON.stringify` 把这些对象的函数全丢掉，只剩 `{"__jsoup":true,"length":1}`，于是章节名变 JSON、章节地址变 baseUrl + 这段 JSON。现在包装对象一律先 `toString()`（outerHtml）再递归，主线程收到 HTML 片段会重新 parse 成元素。松子漫画 124 章已恢复成 `预告$https://songzimanhua.com/read/1894642/` 这种正常形态。
- **详情里的播放地址指向自己（真 bug，已修）**：以前详情会把「播放页」提前包装成 `/t4/<key>?play=…` 再交给壳子，壳子把它当直链塞给 exo，一秒内 `t20 Source error`。现在详情一律给上游原始地址，壳子播放时再带 `?play=&flag=` 回传——这也是 T4 的标准口径（少一跳）。旧的包装形态若还有壳子传回来，`playResponse` 会先解包再处理，不会自指死循环。
- **播放页直接解析成直链（新能力）**：站点播放页里基本都写死了 `const vid = '…/index.m3u8'`。新增 `src/core/playpage.js`，服务端把页面抓下来、按三种模式抠地址（显式 url/src 字段 → 带后缀的引号串 → 裸地址兜底，模板串一律丢弃），命中就返回 `parse:0 + m3u8`，Referer 指回播放页；抠不到才退回 `parse:1`。实测「豪华资源站」的 hhyun/hhm3u8 两条线路、多集全部直出 `https://play.hhuus.com/play/xxx/index.m3u8`，1.9s 首次、之后走 10 分钟缓存。
- **判不明时按播放页处理**：嗅探结果 `unknown` 以前按直链播（必黑屏），现在按网页处理交给解析器——无后缀地址本来就多半是播放页。
- **订阅源标题变成站点名（已修）**：规则整体失效时标题规则返回空，于是拿源名兜底，壳子里一篇文章的标题显示成「绿果短剧」。现在按 `og:title → h1 → <title>` 兜一层；正文规则抓到整页（含「线路：自动连播」这类播放器文案）时，改用 `article/main/段落` 兜底。
- **IPTV 可只导出可用线路**：`/tv/all.txt?only=ok`、`/tv/all.m3u?only=ok`，552 行 → 103 行（68 条实测通）。目录页和接口页都加了入口；默认行为不变，备线还是留着兜底。
- **统计行口径对不上**：页面上「467 条线路」和「可用 68/435」并排，分母不一致像数据错了。改成「467 条线路 · 可用 68 条（已测 435，16%），另有 32 条未测/需 mpv」。
- **全量探活（190 个站点，一次性）**：174 个首页正常返回（92%），16 个空；中位 1.0s、p90 2.7s、最慢 4.3s。空的那 16 个里 12 个卡在 9s 左右（上游站点自身挂了或改版），不是网关问题。

**同一版的另一半：拿第一份日志里那几条 `Source error` 一路刨下去，刨出四个真 bug。**

- **漫画章节地址全是垃圾（最严重）**：日志里松子漫画 `vod_play_url` 长这样 —— `https://songzimanhua.com/book/14422/%7B%22__jsoup%22:true,%22length%22:1%7D`，124 章点开必然 404。根因是 `<js>` 规则 `org.jsoup.Jsoup.parse(s).select("a")` 返回的是 jsoup 包装对象，跨线程时被 `JSON.stringify`——函数全丢，只剩 `{"__jsoup":true,"length":1}`。现在序列化时先把包装对象 `toString()`（= outerHtml）再递归；主线程拿到 HTML 片段后重新 parse 成元素列表，`chapterName`/`chapterUrl` 才落到单个 `<a>` 上。实测 124 章全部变成 `https://songzimanhua.com/read/189464x/`。
- **详情里的播放地址指向自己**：`/t4/<key>?play=…` 这种自指地址被壳子当直链塞给 exo，一秒内 `t20 Source error`。改成详情一律给上游原始地址（`https://play.hhuus.com/play/aOYJn4Bd`），壳子播放时带 `?play=&flag=` 回传；同时给 play 端点加了自指解包，老配置里已经是自指地址的也能救回来。
- **播放页直接解析成直链（省一跳）**：真机上 `jx=-` 说明壳子没有对应解析器，`parse=1` 只能赌它开 webview 嗅探。新增 `src/core/playpage.js`：服务端打开播放页，从内联脚本里抠 `…/index.m3u8`（DPlayer、`"url": "…mp4"`、变量赋值几种写法都认），抠到就 `parse=0` 直出 + 带正确 Referer，抠不到才退回 `parse=1`。实测 `play.hhuus.com` 全部线路秒解。**判不明（unknown）也按播放页处理**，不再当直链直接判死。
- **rtmp 线路被判死刑**：iptv-org 里 6 条 `rtmp://` 以前记成「非 http(s) 地址 / ok:false」沉底。壳子的 `ffmpegSchemePrefixes` 支持 rtp/rtmp/rtsp/srt/udp，会切 mpv 播，不是死链。改成 `ok:null + skipped`（「未测」档），管理台显示 `ffmpeg` 徽章。
- **订阅源标题变成站点名**：绿果短剧这类 RSS 源规则失效时，标题兜底成了源名（`vod_name: 绿果短剧`）。现在按 `og:title → h1 → <title>` 兜底，正文规则抓到整页（含「线路：自动连播」这类播放器文案）时改用 `article/main/段落` 的正文抽取。
- **`/tv/all.txt?only=ok`**：只导出实测能连的线路（552 行 → 103 行）。公开源可用率只有一成多，壳子里翻十个死九个很难看，但也不默认砍——备线还要留着兜底。目录页和管理台都加了入口。
- **管理台计数口径**：「可用 68/435」和旁边「467 条线路」分母对不上。改成「可用 N 条（已测 M，x%），另有 K 条未测/需 mpv」。
- 测试 223 → 228（新增 `test/playpage.test.js` 5 条，改写了详情包装那条旧断言）。

## v0.10.3

**第二份真机日志（17:24 导出）：直播这次进去了。**

- **日志实证**：11 个 `session.start kernel=exo live=true`，`src=https://ali-m-l.cztv.com/channels/lantian/channel007/1080p.m3u8`，`container.hint hint=VideoFormat.hls 显式后缀=true`，`init.ok 217–900ms`，`first.frame latency 222–900ms`，`session.end result=switched`（是换台，不是失败）。这正是 `/tv/all.txt` 第一行的「浙江公共新闻」——测速排第一那条。封面也已经是隧道域名，说明公网链路整条通。
- **顺手逮到一个判死刑的错判（已修）**：iptv-org 里有 6 条 `rtmp://` 线路（钱江频道、浙江少儿、浙江经济…），以前探针只认 http(s)，直接记成 `非 http(s) 地址 / ok:false` 沉到最底。但壳子的 `ffmpegSchemePrefixes` 就是 `rtp/rtmp/rtsp/srt/udp`——这类地址 DSPlayer 会切 mpv 内核去播，不是死链。现在 `probeStream` 碰到它们返回 `ok:null + skipped`（「未测」档，不是「不通」档），排序落回「没测过」这一档，排在真死链前面；升级后第一次测速会顺手清掉历史里的错误记录。
- **管理台说清楚为什么没速度**：这类线路的状态列显示 `ffmpeg` 徽章（hover 提示「只有 mpv 内核能播」），不再是刺眼的「不通」。
- `test/iptv.test.js` +1（`isFfmpegUrl` 大小写、`probeStream` 返回 `ok:null`、三档排序里 ffmpeg 排在死链前），共 218 条全绿。

## v0.10.2

**起因是一份真机日志（DSPlayer v1.3.4 / HONOR AAK-AN00）：站点都进来了，直播没进来。顺着日志和 OpenDsPlayer 源码把这条链路查了一遍。**

- **HEAD 全 404（真 bug，已修）**：日志里 `[wanyuan] 请求失败 {"method":"HEAD","path":"/t4/ad5ce35f","status":404,"err":"接口不存在：HEAD /t4/ad5ce35f"}` —— 壳子播任何片之前都先发 HEAD 探端点，而路由只认 `GET`。现在 HEAD 与 GET 同路，响应按规范不带 body 但保留 `Content-Length`（壳子靠它判有没有内容），鉴权口径不变（没 token 照样 401，不会因为换个方法就放行）。`test/live-pack.test.js` 三条覆盖。
- **`/tv/plugin.json`：给 DSPlayer 的电视源包**。查源码确认壳子的电视源有两套：配置里的 `lives`（导入/刷新时存进 `GStorage.site('lives')`），和本地 `liveProfiles`；**手动电视源地址非空会顶掉接口源**（`storage_key.dart` 注释原文：「手动电视源地址（非空覆盖 config lives；空 = 接口默认）」）。所以「配置导进去了、电视页却看不到这条源」是本地设过手动源的典型现象。现在给一个 `{"lives":[{name,url,ua,epg}]}` 的包，源管理→电视源能直接装，不必依赖配置顺带下来的那份。
- **没频道就不挂 lives**：以前有 IPTV 管理器但零频道时也照样下发 `/tv/all.txt`，壳子里会出现一个点开全空的直播源。改成 `stats().channels > 0` 才写，`/t4.json`、`/json/all.json`、`/tv/plugin.json` 一致。
- **拉取有痕**：`/tv/*` 与配置文件请求现在写日志（路径 + UA）。下次再出现「壳子没认出来」，看服务端日志就能确定它到底来没来拉、用什么 UA、拉的是哪个地址，不用猜。
- **目录页把接入步骤写明白**：`/tv/` 加「装进 DSPlayer」三步（配置自带 → 齿轮切源选「万源归一（接口）」→ 装 plugin.json），并点出手动源覆盖这个坑。

## v0.10.1

**交付前又过了一遍全部页签（桌面 1440 + 手机 390），修的都是「看着能用、用着别扭」的小账。**

- **页签地址栏不同步**：以前只有 `#repo` / `#ai` / `#tv` 三个能靠 hash 直达，点「接口」或「源管理」后刷新会跳回源管理，也没法把某个页签直接发给人。改成五个页签统一走 `nav button[data-tab]`，点击时 `history.replaceState` 把 hash 写上。
- **分组只能看不能点**：频道卡上的分组徽章现在是按钮，点一下把该分组写进搜索框直接筛出来（`.tag.clickable`，hover 变蓝）。
- **看不出源有多脏**：计数行从「2 个上游 · 436 个频道 · 467 条线路」补成「… · 可用 67/440（15%）」，宽屏再加「最后测速 2026-12-14 15:04」。时间戳用 `.only-wide` 只在 >900px 出现——手机上这行本来就折，塞进去会变成两行。
- **全量测速像卡死**：按钮运行中禁用并显示「测速 37/440」，结束才恢复「全部测速」，避免重复点出两个轮询。
- **`/tv/` 目录页没法复制**：两个总入口和每个上游的「单源地址」后面加「复制」，`navigator.clipboard` 优先，局域网 http 不是 secure context 时退 `textarea + execCommand`。
- **目录页把 `PotPlayer` 拆成 `PotPlay/er`**：`word-break:break-all` 加在了整个链接上，连单词一起切。改成文本正常折、只有 `<em class="u">` 包住的地址才 `break-all`。
- **接口页缺直播地址**：补 `/tv/all.txt`（DIYP / TVBox）与 `/tv/all.m3u`（Kodi / PotPlayer）两行，用户不用去翻文档找。
- 回归：`npm test` 212 条全绿，`node scripts/lint.mjs` 105 个文件正常。

## v0.10.0

**新增第四个源大类：IPTV 直播源。它不进 T4、不做转换——直播列表本来就是 txt/m3u 两种文本，播放器直接认；多转一层只会丢分组、丢台标，还多一跳。**

- **为什么不做转换**：影视/书源要转换成 `{code,msg,data}` 才能被壳子读，直播不是。DIYP/TVBox 读 `频道名,地址` 加 `分组,#genre#`，Kodi/PotPlayer 读 `#EXTM3U` + `#EXTINF`。所以这一层只干三件事：把多个上游合成一份、按实测速度排序、给一个稳定地址。
- **两种格式都吃**：`parsePlaylist` 先按开头判 m3u/txt，解析不出再换另一种试（上游把 m3u 存成 `.txt`、把 txt 存成 `.m3u` 都见过）。`cleanName` 收拾 `[匹配: xxx]` 后缀与全角空格，否则同名台会被拆成两条。
- **测速真的量到能播为止**：HLS 不能只测播放列表——列表 TTFB 20ms 但分片 404 的源满大街，用户点了就是黑屏。所以先取列表，再取列表里第一个真实分片（`#EXT-X-MAP` 的 URI 也算）算真实码率，TTFB 取两跳相加。
  - **踩坑 1（关键）**：给播放列表也发 `Range: bytes=0-…`，服务器回 206 只吐 192 字节，拿到的列表是残的，按它拼出的分片地址全 404，一批好源被误判死亡。改成**不发 Range**，读到 256KB 就 `reader.cancel()` 掐断（直播流是无限的，不可能下完）。
  - **踩坑 2**：分片 404 最初只记 `note` 仍算 `ok:true`，结果「列表能拉、点了必黑屏」的脏源靠低 TTFB 排到了最前面。现在分片不通直接 `ok:false, error:'分片不通：…'`。
- **排序分三档，不许没测就判死刑**：`已测通(3) > 没测过(2，保持原序) > 测过但不通(1)`，同档内按码率降序、再按 TTFB 升序。第一版只有「通/不通」两档，441 条里只测了 80 条，其余 361 条没测的跟测了失败的混在一起沉底，看起来像全线阵亡。
  - 顺带修了个真 bug：`compareChannel` 里写 `lines[0].probe || {}`，未测的 `null` 被兜底成 `{}`，`{}` 是 truthy，`rank()` 判成「不通」——等于又把没测的沉底了。改成 `?? null`。
- **同名台跨上游合并**：合并键从「分组 + 台名」改成「台名」（去掉括号内容、统一小写）。同一家浙江卫视在两个上游分别落在「卫视频道」和「浙江」，按分组分会出两张一模一样的卡；现在是一条，挂多条线路，分组挑最有信息量的那个（央视频道 > 卫视频道 > 港澳台 > 其他 > 未分组）。实测 469 条频道合并成 436 条。
- **裸问号会让同一线路算两条**：源里常见 `xxx.m3u8?`（后面没参数），`normalizeStreamUrl` 现在剪掉尾部 `?`/`&`，并在 `load()` 后跑一次 `migrate()` 把老数据一起洗干净，探针里失效的 url 键同时清掉。
- **三个出口**：
  - `GET /tv/all.txt` / `/tv/all.m3u` —— 全部频道，组内按速度排，加 `?order=name` 回到原始台序；
  - `GET /tv/<源id>.txt|.m3u` —— 单上游；
  - `GET /tv/` —— 一个自带样式的目录页，列出两个总入口、每个上游的频道/线路/可用/速度与单源地址，手机自动转卡片。
  - `/tv/*` 进 `authFree`：播放器拉列表不带 token，带 token 反而谁都填不进去。
- **挂进壳子的直播入口**：`buildDsConfig` 输出 `lives: [{name:'万源归一', type:0, url:'<base>/tv/all.txt', playerType:1}]`，`type=0` 就是 txt/DIYP 口径，TVBox 系读这里就能看到频道表。
- **管理台新增「直播」页**（第五个 tab）：上游表（开关/重拉/测速/删除同一行）、频道表（只看可用、快者优先/原始台序、每屏 80 条分页、最快线路 + 延迟、台标、一键复制地址）、给播放器的地址面板、全量测速的后台进度轮询。KPI 加「直播频道」「直播线路」两项。
- **直播页 UI 迭代**（桌面 4 轮 + 手机 6 轮截图）：
  - KPI 从 8 项涨到 10 项，手机 4 列下必留两格空；移动断点隐藏「AI 技能」「大模型」，8 格正好两行。**踩坑**：`data-k` 只写在 `<b>` 上，`.card[data-k]` 选择器落空，隐藏规则不生效——把属性挪到 `.card` 上。
  - 手机上「源总数」的标签凭空消失：`<span class="muted">` 确实下发了、`curl` 能抓到，但就是不渲染。改成 `.card::after{content:attr(data-label)}` 从属性取文案，问题消失，DOM 也少一层。
  - 整张表被一条长 URL 撑到屏幕外（右侧被切、按钮看着缩进半格）：`tr` 已改成卡片，但 `<table>` 还在按 `max-content` 算宽。移动端把 `.wrap table,.wrap tbody` 一起 `display:block`（注意 `<table>` 身上没有 `.tbl`，类挂在 tbody）。
  - 桌面直播表 `table-layout:fixed` + 列宽固定，URL 单行省略（`word-break:break-all` 会把 40px 的行撑成 88px）。
  - 频道卡从 5 行压到 3 行：复制按钮浮到右上角，分组/可用/速度并成一行，没台标也留占位块，否则一列名字看着参差不齐。
- 实测：`Tivi.txt`（DIYP，305 条）+ `iptv-org 中国`（m3u，164 条）→ 合并 436 频道 / 467 线路；全量测速 440 条 / 53 秒 / **67 条可用（约 15%）**。公开源就这水平：`10.0.x.x` 这类直接不可达、`php.jdshipin.com` 连不上、`63.141.230.178` 列表能拉但分片全 404。可用样本里最快的是 `tencentplaybusiness.gztv.com` 15.7 Mbps / 352ms。
- 新增 `test/iptv.test.js` 11 条（两种格式解析、脏名清洗、排序三档、同名合并去重、txt/m3u 出口、停用源不出口），测试 **201 → 212 全绿**，lint 105 文件通过。

## v0.9.1

**这一版只改一件事：管理台从「能用的表单」重做成「敢长时间盯着看的工作台」。功能没动一行，桶子里的源还是那 251 条。**

- **换掉了深色 + 蓝紫渐变**：B 端控制台是长时间盯屏的工具，满屏发光卡片是设计错误。新配色是纸白 `#F4F5F7` 底、纯白面板、石墨细线 `#E4E7EC`，全站只有一个电蓝 `#2563EB` 给主操作；状态色走「浅底 + 深字」两件套（`可用` 浅绿底深绿字、`熔断` 浅红底深红字），一屏扫下去不会有一堆等高饱和色块打架。
- **8 个 KPI 并成一整块仪器面板**：原来 8 张浮卡挤成 7+1 两行，现在是一个边框内用 1px 细线分隔的八格，桌面一列排开、≤1280 四列、≤900 四列两行。文案也纠了偏：`已注册源`→`源总数`、`已加载引擎`→`可导站点`（`health.sources.length` 本就是可导出站点数）、`运行时长`→`已运行`。
- **表格密度翻倍**：行高 88px（每行三个同权重按钮，还要折行）压到 40px 起步，一屏从 8 行变 12 行。做法是把「T4」「删除」降级成透明边的幽灵按钮，一行只留「测一下」是实体按钮——主次分明，点删除也不容易误触。
- **状态与体检合成一行**：原来徽章一行、体检三项一行，40px 的行被撑到 72px。现在 `可用 · 翻页 ok · 搜索 1 · 3443 字` 排在同一行，一屏多出 8 条源。
- **手机上整套换成卡片**：源管理、源仓库、候选池、导入预览四张表在 ≤900px 全部转成卡片（`table/min-width` 横滑的老办法会让「同步」「删除」被推到屏幕外，看不到按钮比看不到列更糟）。源卡把状态徽章浮到右上与开关作伴，内部 ID（`legado-xxx-4b423f`）在手机上隐藏，一屏 3.3 条。
- **移动端工具条重排**：竖排时主按钮「导入源」会孤零零掉到第三行；改成两行网格——第一行搜索框占 3 格 + 导入源 1 格，第二行四个动作各占 1 格。
- **底部 tab 修好三个真 bug**：① `nav` 被 `header` 的 `backdrop-filter` 造出的包含块钉在页头（`bottom:0` 相对 header 定位），移动断点关掉 blur 后归位；② 「源仓库」和「源管理」两个图标都是堆叠形，换 `cloud-arrow-down` 区分开；③ KPI 在 4 列下 `97 MB` 被拆成两行、`370 / 183` 放不下，改用不换行空格与无空格写法。
- **修桌面 400px 空白**：CSS 写了 `.c-name{width:600px}`，但表头 `<th>` 根本没加 `c-name` 类，选择器落空，名称列被 `auto` 的状态列挤走。补上类名后归位。
- **新增批量启停**：「启用筛选中」「停用筛选中」只作用于当前筛选结果（251 条源逐条点开关不现实，而下架内容不合规的源必须成批做）。串行 PATCH，每 10 条报一次进度，结束汇总成功/失败。
- **新增筛选计数与空态引导**：`显示 251 / 251 条 · 其中启用 190 条`；空结果从「没有匹配的源」改成「换个关键词试试 / 去源仓库拉一批上游」。
- **时间统一成 `YYYY-MM-DD HH:mm`**：原先直接 `toLocaleString()` 出 `12/13/2026, 11:33:03 PM`，跟中文界面打架，日志时间戳一并用同一个格式化函数。
- 全套自查跑了 7 轮桌面（1440×900）+ 8 轮移动（390×844）截图迭代，逐轮改 CSS 再重截。lint 100 文件通过，测试 201 条全绿（UI 改动未触碰逻辑）。

## v0.9.0

**这一版只有一个主题：听书源。从「点了没反应」查到壳子源码，把根因钉死了。**

- **查清「听书被判成影视」的根因，并确认它在服务端无解**：稀疏克隆 `hjdhnx/OpenDsPlayer`（`lib/` 516 个文件）逐行读源码。`lib/utils/source_kind.dart` 里 `enum SourceKind { video, novel, comic }`——**根本没有 audio**；`resolveSourceKind()` 只把 `类型` 的「小说」映射 novel、「漫画/图片」映射 comic，其余落到 `guessSourceKind(name)`，而它只认 `[书]`/`[画]`/`[漫]`，`[听]` 于是归 video。这是壳子端三分法，服务端换任何写法都绕不过去。
- **找到真正决定能不能听的东西**：`Pref.musicPlayerEnabled` **默认 false**（`lib/utils/storage_pref.dart`），而 `_tryMusicTakeover()` 第一行就是 `if (!Pref.musicPlayerEnabled) return false;`。开关不开，选集后必走 Exo/MPV 视频内核，症状是黑屏、时长 0、直播流一点就结束。设置路径：**设置 → 播放 → 音乐播放器**。同文件里 `_isMusicSite()` 认 `类型` 为「听书」或名字带 `[听]`——这两样正是我们该给的配置口径，此前给对了，但没人告诉用户还有个开关。
- **新增音频取址 `pickAudioUrl`**（`src/adapters/legado/index.js`）：① 章节地址本身是音频且无正文规则 → 直接用；② 规则结果整串是个 `http(s)` 地址 → 用它（B 站 DASH 的 `.m4s` 靠这条）；③ 正则扫正文与 HTML 找 `mp3/m4a/aac/ogg/oga/opus/flac/wav/wma/ape/m3u8/m4s`；④ 兜底读 `<audio|source src>`。普通正文不会被误判。
- **修「电台点了转圈到超时」**：章节地址是音频流时 `content()` 直接短路返回，不再去 GET 它。蜻蜓的 mp3 是无限直播流，GET 会一直挂到 30s 超时（`curl ... exit 28`），壳子侧就是「点了没反应」。
- **修 URL 模板不求值**：Legado 的 `tocUrl` 常写成 `...pagelist?bvid={$.data.bvid}`，花括号里是规则。整串当字面量发出去 → 404 → 目录 0 章。新增 `fillUrlTemplate()`，在当前页求值后替换（正则避开 `{{page}}` 占位符），用在 `detail()` 的 `tocUrl` 和 `toc()` 的 `chapterUrl`。B 站听书从 0 章变成 **91 章**。
- **修「整页即一本书」的 bookUrl 缺省**：电台上游就是一张 `[{title,url}]` 表，没有书详情层。`#parseList` 现在只在 `fromExplore` 且 `mediaType` 为 `audio`/`rss` 时把 `bookUrl` 回退成当前页地址。**踩过的坑**：最初写成无条件 `|| itemBase`，搜索页地址被当成书详情，AI 造源自检的 search→detail 全线失败（7 条 not ok），改成仅发现页生效后恢复全绿。
- **T4 出口给音频加 `music://`**：`playResponse` 对 `mediaType=audio` 输出 `music://<直链>`（已带前缀不重复叠加）。壳子 `play_resolver.dart` 剥前缀后仍按 direct 处理，前缀语义进 `musicHint`，**显式声明音频、免后缀门禁**——这是唯一能让 `.m4s`、php 中转这类无后缀地址不被当视频的办法。`music_track.dart` 的白名单 `mp3/aac/m4a/flac/wav/ogg/opus/wma` 不含 mp4、不含 m3u8。
- **音频默认直链不代理**（新增 `audioMode`，默认 `direct`，环境变量 `WANYUAN_AUDIO_MODE`）：直播流经网关会把连接一直占着，且凭空多一跳。设 `proxy` 才代理。
- 音频的 Referer 改取 `bookSourceUrl`（原来传媒体自身地址，Referer 指向自己）。
- **修「回传参数带名称就播不出」**：`vod_play_url` 是 drpy 的「名称$地址」口径，壳子会把整串回传给 `play`。旧代码把它当相对路径拼到源首页，拼出 `https://site/怀集音乐之声$http://real.mp3` 这种畸形地址（`music://` 只是把它包了一层，照样播不了）。现在 `playResponse` 入口与 `legado.content()` 都先剥掉名称段，仅当 `$` 之后是 `http(s)://` 时才剥，地址里本来带 `$` 的不动。
- 新增 `docs/09-听书源配置.md`：根因、三种合法写源形态、开关路径、排障对照，全部对源码行号。修正 `docs/08` 里「`类型` 优先、名称标签兜底」的旧表述。
- 实测：电台合集 95 台（`from=正文`，play 9ms）、B 站听书多部作品分章正常（《鬼吹灯》197 章、《娘子万安》97 章、《斗破苍穹》96 章），首章与末章均取到 `music://...m4s` 音轨（244ms / 363ms）。测试 189 → **201 条全绿**（新增 `test/legado-audio.test.js` 12 条）。

## v0.8.7

**这一版基本是照着实机日志逐条修的，两条最要命的都在「服务被无声搞死」这一类。**

- **修插件起不来**：DSPlayer 拉起进程时会往 argv 里塞工作目录（`__sdcard__` 展开成 `/storage/emulated/0/`），旧代码把它当命令，直接「未知命令 + exit 2」。现在从第一个已知命令开始取，一个都没有就默认 `serve`。顺带把启动日志从 190 行「源已注册」压成一行汇总，冷启动 1.8s → 0.3s。
- **修长视频播到 30 秒把整个服务打死**：媒体流用 `AbortSignal.timeout(30_000)` 一路带着，播到 30 秒必然 abort；`Readable.fromWeb(body).pipe(res)` 又没接 `error`，未处理事件直接崩进程（现象就是「播一会儿服务没了，要手动重启」）。现在超时只管到响应头到手，管道自己接住 error 并关掉上游；另加 `uncaughtException` / `unhandledRejection` 兜底，单请求的漏网异常不再带走服务。
- **实现壳子的「统一代理」端点** `/unified-proxy/proxy`：DSPlayer 会把服务里的代理端点改写成这个前缀，之前全部 404（封面全裂、HLS 分片全裂）。现在剥掉前缀走内部路由，代理端点也免 token（壳子的图片加载器不会带）。
- **HLS 播放列表改写**（新增 `src/core/hls.js`）：代理 m3u8 时把相对路径改写成走代理的绝对地址，`EXT-X-KEY` 的密钥、`EXT-X-MAP` 的初始化段、分片、子播放列表一起处理；分片没带 query 时继承播放列表自身的签名参数。绝对地址原样保留，不多绕一跳。`/proxy/x.m3u8` 这种丢了参数的裸路径，用最近代理过的播放列表兜底。
- **补齐 java.* / javax.* 兼容层**：`java.util.Arrays.copyOfRange`、`javax.crypto.Cipher`（AES/DES/3DES，CBC·ECB·CTR·GCM）、`SecretKeySpec` / `IvParameterSpec` / `GCMParameterSpec`、`MessageDigest`、`Mac`，以及 `new java.lang.String(byte[], 'UTF-8')` 的按字节解码。这一类改动的直接效果是「加密正文」的源能读了：漫画团从报 `Cannot read properties of undefined (reading 'copyOfRange')` 变成正常出 58 张图。
- **修 Base64 解码**：源里的密文常带 JSON 转义（`\u002b` / `\/`），旧实现只删空白，解出来长度不对，报 `wrong final block length`。现在先做反转义再补 padding，URL-safe 也认。
- **修 `JavaString` 跨线程丢原型**：规则 `return new Packages.java.lang.String(...)` 经 structured clone 变成裸对象，调用方拿到 `[object Object]`。返回值现在先拆成原始字符串再送出。
- **修「自动加载下一页」**：两处。① `ac=list` 且没有 `t` 时不管 `pg` 是几都把首页那批再回一遍，壳子一直加载同一批；现在 `pg>1` 直接给空列表 + `pagecount=1` 让它停住。② 新增假分页护栏：某页与第一页重合 ≥80% 判成空页（大量 Legado 源不认 `page` 参数，以前 `pagecount` 永远给 `page+1`，壳子会无限翻）。
- **修苹果 CMS 源的线路错位与黑屏**：上游常给「2 个线路名 + 1 组播放地址」，拆出空线路；现在只保留真正有集数的线路，`vod_play_from` 与 `vod_play_url` 组数强制对齐。同一线路里混着 m3u8 直链和站点播放页的，嗅探每条线路第一集，播放页那类集改写成走本服务 play 接口（壳子才拿得到 `parse=1`），直链线路一个字节不动。16 个 CMS 源实测四关全过。
- 图片代理超时 20s → 8s：封面图床连不上时不再让壳子干等；`/favicon.ico` 与 `/healthz` 回 204，不再刷 404 日志。
- 测试 169 → **189 条**（新增 `test/hls.test.js` 8、`test/legado-java.test.js` 6、`test/t4-cms-compat.test.js` 6），lint 99 个文件通过。

## v0.8.6

**影视源打通到「点开就能播」，顺手抓出一个把「连不上」伪装成「空站点」的 bug。**

- 解掉 ziyuanzu 的 SvelteKit `__data.json`（devalue 扁平数组，对象字段值是索引）：从 68 个页面刮来的接口变成 **74 个结构化源**（含站名、在线率、资源量、更新频率）。新增一个通用 `unflatten` 就能全量拿到，不用浏览器渲染。
- 修 **「上游连不上被当成空站点」**：`home()` 里取分类和取列表的两处 `try/catch` 都吞了错误，站点 DNS 解析失败/连接超时时返回 `code:0` + 空列表，壳子里显示成空站、体检显示成"已体检"。现在只要分类和列表都拿不到就把原始错误抛出去（`UPSTREAM_HTTP … ETIMEDOUT`），管理台和壳子都能看出是网络问题而不是源空。
- 新增播放地址嗅探 `src/adapters/tvbox/sniff.js`：苹果 CMS 的 `vod_play_url` 里直链和播放页混着放，之前一律 `parse=0` 交给壳子当视频播，播放页那批就是黑屏。现在 `play()` 会判一次（扩展名先判，无扩展名就取前 512 字节看 `#EXTM3U` / `video/*` / `text/html`），是网页就标 `parse=1` 让壳子走解析器。结果缓存 5 分钟，判不出来就保持原值不阻塞。
- 源改名：批量导入时拿域名当名字（`tyyszyapi.com`），现在改回站点中文名（`天涯影视资源站`），`PATCH /api/v1/sources/:id` 支持改 `name`。
- 影视源收口：74 个源 → 43 个新源测活 → 按首屏标题判内容合规、按可达性判网络，最终**保留 16 个启用**（首屏 16/16、详情带线路 16/16、第一集 10 个 m3u8 直链 + 6 个播放页自动 parse=1）。另 51 个停用但留在库里：33 个本机 DNS 被污染连不上（解析到境外段）、10 个空、8 个内容不合规。
- `/json/all.json` 189 → **190 个站点**；CMS 出口 `/api.php/provide/vod/<token>?ac=list` 输出 **400 个分类**。
- 测试 169 条通过（新增嗅探 4 条），lint 95 文件通过。

## v0.8.5

**影视源从 0 到 15：苹果 CMS 采集接口接进来了，顺手修了搜索污染和错误归因。**

- 支持「苹果 CMS 采集接口」直接当上游：`api` 填 `https://xxx/api.php/provide/vod/`，走 `tvbox-json` 引擎，无需写规则。支持矩阵已补这一行。
- 从资源导航站 ziyuanzu.com 拉了一批影视采集接口做压测：抓到 68 个候选 → `ac=list` + `ac=detail&pg=1` 双请求测活 32 个 → 按首屏标题判定内容合规，剔掉 9 个 → 入库 24 个 → 再判 9 个 → 保留 **15 条**（`/json/all.json` 174 → **189 个站点**），14 个能出首屏（平均 19 条），1 个被 Cloudflare 挡。
- T4 全链实测通过：首屏 20 条 → 详情《打歌2026》2 条线路 75 集 → 第一集 m3u8 直取 200（master playlist，含 1080p 子流）。CMS 出口 `/api.php/provide/vod/<token>?ac=list` 输出 **337 个分类**（`<源>::<分类>` 扁平化）。
- 修搜索污染：一批上游不认 `wd`，传什么词都回整页热门（搜「庆余年」给你英超赛程）。聚合搜索现在按标题相关性筛（整串包含，或关键词字命中率 ≥60%），筛空的源不再往列表里灌噪声，`sources[].dropped` 记录丢了几条。实测同一关键词从「80 条混杂」变成「21 条全是该剧」。
- 修错误归因：上游回一行纯文本（「暂不支持搜索」）或一段网页（Cloudflare 挑战页）时，不再报「不是合法 JSON」这种误导性错误，改报 `上游拒绝：<原文>` / `上游返回网页而非接口数据` / `上游回包不是合法 XML`，体检与管理台能区分「站点侧不给」和「我们解析坏了」。
- 体检增量补齐：`/health-report?refresh=1&offset=174&limit=20` 一次补完新源，`.runtime/health.json` 覆盖 **189 条**。
- 测试 165 条通过，lint 93 文件通过。

## v0.8.4

**漫画图少一跳（直链）+ 两处真 bug**。

- 图片出口改直链：`pics://` 里给图片站真实地址，附 `@Referer=…` 尾缀（壳子按第一个 `@` 拆 header），只外发 Referer / UA，Cookie 留在网关。省掉 `/proxy` 这一跳，漫画一章 20 张不再绕网关。开关 `WANYUAN_PICS_MODE=direct|proxy`，默认 direct；地址自带 `@` 的自动退回代理（否则壳子会从错误位置切开）。
- 新增 `filterImages()`：滤掉 logo / 图标 / 占位图 / loading / 统计像素，全被滤光时保留原样。实测松子漫画一章从 12 张降到 11 张，开头那张站点 logo 没了。
- 修 `source.get(...)` 双语义：书源里既有人拿它取网页（传 URL），也有人拿它读源变量（`source.get('dj_ok_line')`）。之前一律当 URL 请求，51短剧这类换线路的源直接报「非法 URL：dj_ok_line」，分类整块失败。现在传进来的不是地址就当变量名读，51短剧分类恢复正常。
- 排查结论（站点侧，不再硬试）：绿果短剧 / 51短剧的播放地址要走登录态或签名接口，`/api/v1/dramas/:id` 返回 episodes 但 `video_url` 全空，页面里也没有 m3u8；两个源能出列表和简介，播不了。订阅源候选池里另 3 个存活站为成人站，未启用。
- 测试 164 条通过（新增 `test/t4-pics.test.js` 3 条、`source.get` 双语义 1 条），lint 92 文件通过。

## v0.8.3

**翻页自动修复闭环**：体检发现「翻页重复」，一键探测 + 写回策略，第二次就按策略翻。

- 新增 `src/adapters/legado/paging.js`：14 种翻页写法策略表（8 个 query 参数 + 6 种路径形态），`applyPaging()` 统一拼页；新增 `applyNthNum()` / `diffNthNum()` 支持「按页面推导」。
- `probePaging()` 先读第 1 页 HTML 里的「下一页 / next / ›」链接——站点自己写的地址比我们猜准；拿到真实第 2 页地址后用 `diffNthNum()` 反推「第几个数字是页码」，存成 `{id:'nth-num', nth}`，任意页都能拼。抓不到链接才退回策略表。
- 带一次性参数的站点退回 `{id:'literal-next', next}`，第 2 页直用真实地址。
- 新增两个接口：`POST /api/v1/sources/:id/probe-paging`（单源）、`POST /api/v1/sources/probe-paging`（批量，默认挑体检里翻页重复/二页空且未修过的源，limit ≤ 50，并发 3，命中即 `registry.patch` + 失效缓存）。
- 管理台加「修翻页」按钮（分批 6 条递归推进），源列表显示已生效策略标签（`翻页 nth-num` 等），`/api/v1/sources` 返回 `paging` 字段。
- 实测：56 个翻页重复源批量跑完，4 个修好并验证第二页内容确实不同（我的书城网 `path-tail-num`、爱书网 `path-inline-num`、推书网 `query:page`、盐选文库 `/page/N/`），其余 54 个「全部策略都不通」——抽查确认是站点侧（分类页无翻页链接、页面 301 掉页码、书页报不存在），不再反复硬试。
- 测试 160 条通过（新增 `test/paging-strategy.test.js` 7 条），lint 92 文件通过。

## v0.8.2（2026-12-14）

上一版把「源有没有内容」摸清了，这一版把「内容好不好用」变成看得见、能筛的东西。

**深度体检（服务端）**

`/health-report?refresh=1&deep=1` 在一个请求里把五项跑完：首屏 → 分类第 1 页 → 第 2 页 → 搜索 → 详情 → 正文/看图。每项独立 12 秒超时，一项挂掉不影响其它项——体检要的是全貌，不是第一个报错。结果落 `.runtime/health.json`：

- `paging`：`ok`（第二页有新内容）/ `dup`（与首页相同）/ `empty`（第二页空）/ `none`（无分类）
- `search`：命中条数，`-1` 表示这个源本来就没写 `searchUrl`（没能力，不是质量差）
- `chapters` / `cover` / `intro` / `remark` / `body` / `bodyKind`

**分批不互相覆盖**：支持 `offset` + `limit`，一次跑 20 个源，只覆盖这一批，上一批结果保留。全量 174 条一次跑要约 10 分钟，分批才能边跑边看。

**管理台**

- 源列表的「状态」列多了一排徽标：`翻页 ok` / `翻页重复` / `二页空` / `搜不到` / `正文空` / `无章节` / `正文未测` / `无封面`。
- 工具条新增筛选：只看有问题的 / 翻页翻不动 / 搜不到东西 / 点进去没正文 / 缺封面 / 没体检过。
- 新增「深度体检」按钮：分 20 个一批往前推，每批回填一次列表，进度用 toast 报，不阻塞页面。

**全量深度体检结果（174 源）**

| 项 | 结果 |
|---|---|
| 首屏连得上 | 174 |
| 翻页 ok / 重复 / 二页空 / 无分类 | 79 / 55 / 11 / 29 |
| 搜索有结果 / 零结果 / 无搜索能力 | 106 / 53 / 15 |
| 正文或看图有内容 / 内容为空 | 109 / 9 |
| 无封面 / 无简介 / 无状态 | 28 / 14 / 63 |

也就是说 174 条里「点开能正常看」大约 109 条，「能连上但第二页翻不动或搜不到」的有五十多条——这些不再靠猜，管理台里筛一下就列出来了。

## v0.8.1（2026-12-14）

这一版是「有内容」之后的打磨：不看能不能取到数据，看取到的东西在壳子里像不像样。

**分类翻页（壳子里最常见的「点第二页没反应」）**

先做了全量四维体检，174 个源里 **56 个源的第二页和第一页一模一样**，9 个第二页直接空。原因是页码写在哪，各站完全不一样，而原来的实现只认「路径末尾纯数字」一种：

- **重写判定顺序**：先认 query 页码（`?page=` / `?pageno=` / `?pg=` / `?p`），再认路径里的 `_1` / `-1` 前缀数字（`index_1.html`、`click-1/`），都不认才兜底。
- **纯数字路径段不再当页码**：`/list/3/` 里的 3 大概率是分类 id，替换成 2 会把「玄幻第 2 页」变成「都市第 1 页」。
- **兜底 `?page=N` 加回退**：完全看不出页码写在哪时按最通行的 `?page=N` 猜一次，解析出空列表就退回原地址——宁可重复第一页，也别给用户一个白页。
- 复测 56 个重复源：4 个真的能翻了，其余抽查确认是站点侧（`klmanga.autos` 已 301 到 `klmanga.archi` 首页，页码被吃掉；`ihuaben.com` 书页返回「书籍/章节不存在」）。

**诊断里能看见翻页状态**

`/diag?t=<key>` 新增 `paging` 步骤，直接告诉你这个源的第二页是「有新内容 N 条」「与首页相同（站点侧）」还是「第二页空」。以前只能靠猜。

**列表不再光秃秃**

站点不给「最新章节」时，详情页的 `vod_remarks` 用「共 278 章 / 共 12 话」兜底（体检里只有 54% 的源有状态字段）。列表里一行字和一行「共 278 章」，观感差别不小。

**体检基线（174 源）**

| 维度 | 结果 |
|---|---|
| 首屏有内容 | 160 |
| 分类首页有内容 | 146 |
| 翻页能翻到新内容 | 80（56 条站点侧） |
| 搜索有结果 | 110 |
| 详情有章节 | 131 |
| 有封面 / 简介 / 状态 | 129 / 141 / 87 |

## v0.8.0（2026-12-14）

方向从「源能连上」转到「三类源（书 / 漫画 / 订阅）转化要经得起用」。这一版修的是**同一批源在真机上点开必然失败**的那几类结构性错误，并把源仓库从 36 条扩到 89 条做全量回归。

**漫画源（问题最集中）**

- **图片三重代理套娃**：`pics://` 里每张图是 `/proxy?source=…&url=%2Fproxy%3Fsource…`，层层嵌套，层数还随调用次数增长——根因是缓存对象被就地改写。改为返回副本 + `proxyUrl()` 幂等，同一地址重复包装原样返回。修后豆包漫画第 2 集 8 张、免耽漫画第 1 话 29 张，全是单层绝对地址。
- **代理图 401**：`/proxy` 地址不带口令，配了 token 的实例壳子取图必 401。现在拼地址时带上 `&token=`，实测取回真 JPEG（200 / 200KB）。
- **相对路径裂图**：`pics://` 列表、`vod_pic`、播放地址统一绝对化（壳子不会自己拼 host）。
- **`a.size is not a function`**：Legado 规则里 `size` 既是属性又是方法，免耽漫画写的是 `getStringList(...).size()`。JS 沙箱给数组挂双形态 `size`（函数 + `valueOf` + `Symbol.toPrimitive`）、`get`、`isEmpty`，`length` 也改成数字。修后免耽详情正常出 12 话。

**书源**

- **`@js` 入参被拼成三次**：爱曲小说的 `vod_id` 变成同一地址重复三遍——`#evalJsRule` 把 head 求值的整个数组塞进了脚本，脚本再拼 URL 就串了。按 Legado 语义改成「默认取第一个，脚本里出现 `split/map/filter/length/join` 等列表迹象才传数组」。修后爱曲小说 1794 章、篱笆好文学 600 章。
- **书名带营销尾巴**：「一世富贵章节目录」「剑来最新章节列表」「XX - 笔趣阁」统一清掉，`目录学导论` 这类正常书名不动。

**订阅源**

- **短剧源认不出播放地址**：`ruleContent` 吐的是 m3u8/mp4，之前被当正文塞进 `novel://`。新增地址识别（且要求地址之外的文字很短，避免把「本文讲 m3u8 原理…」这种长文误判），命中就走 `play` 直出。图文型订阅源行为不变。

**源仓库**

- 新增 yck 全量索引上游（`?ref=wanyuan`，`?page=N` 翻页 + `json/id/<id>.json` 取源）。两轮同步：先 150 候选（入库 53、自动修复 4、站点侧故障 14、229 秒），再把页数放到 20 页重启一轮——**抓候选 400 · 去重 149 · 不可用 180 · 入库 85 · 33 分钟**。
- 仓库现为 5 上游 / 310 候选 / **启用 173 条（书 159 / 漫画 10 / 订阅 2 / 听书 2）**，对外 `/json/all.json` 174 站点。
- 全量三关回归（174 源）：**首屏 160、进详情 131、正文或看图 118**（书 110/160、漫画 6/10、订阅 2/2）。新增的那批源质量参差，通过率从 96/84/74% 降到 92/75/68%，但**能真正读出正文的源从 66 涨到 118**，这是扩源的净收益。
- 两个 yck 动态页上游（`shuyuans/`、`rsss/`）解析不出源，判定为废链接。

**又把失败按类查了一遍**

- 「无章节」23 条不是规则坏：抽话本小说「三次重生，遇见她」实测详情页直接返回 `书籍/章节不存在`，列表还在给这本书——站点数据失效，规则没得救。
- 「首屏空」14 条多是站点改版或整站要登录/JS 渲染，同上。
- 另补两处：代理地址若命中**旧缓存里没口令**的形态，现在补上 `token=` 而不是原样返回（否则升级后仍会 401）；`javascript:` 伪链接里真夹着 http 地址的会被抽出来，抽不到的报错改成「章节地址是 JS 伪链接，源规则需要 @js 取真实地址」，不再是干巴巴的「非法 URL」。

**接口对齐**

对着 DSPlayer 源码（`lib/services/t4/play_resolver.dart`、`lib/models/t4/t4.dart`）逐条核过：`pics://` 用 `&&` 分隔、重复前缀壳子会自己剥；`novel://` 载荷是 `{title,content}`；单图可带 `@Key=Value` 尾缀当请求头。我们的输出与三者一致。

## v0.7.2（2026-12-14）

手机端实跑时整片 `ECONNRESET`（点点小说、篱笆好文学、笔趣阁、盐选文库、七猫……），点开源全是 502。

**定性**：同一批地址在服务器上 `curl` 全部 200（1 秒内），手机上是 **300ms 级秒断**。ECONNRESET 是 TCP 层被重置，换 UA / 加 Referer / 重试都没用——是手机出网链路按域名把这些站 RST 了，不是源规则坏，也不是代码 bug。只有当「浏览器能开、程序打不开」时才是本项目能救的：那种情况是一边挂了代理、Node 没跟上。

- **新增 `WANYUAN_PROXY`（HTTP 代理通道）**：Node 原生 `fetch` 不读 `HTTP_PROXY`/`HTTPS_PROXY`，手机上的 VPN/Clash 分应用代理不会覆盖到 Node 进程。现在 `.env` 里填 `WANYUAN_PROXY=http://127.0.0.1:7890`，所有抓取走自建通道：https 目标用 CONNECT 隧道 + TLS，http 目标用绝对 URI 转发，收完整 body 后自己解 gzip/deflate/br，再用全局 `Response` 包一层——上层 `core/http.js` 的重定向、Cookie、GBK 解码、限速逻辑一行没动。
- **默认关闭，零副作用**：不填代理完全走原生 `fetch`，且**不自动读** `HTTP_PROXY`（带系统代理的机器上自动接管会把请求静默导进 mitm，更难排查）。支持 `http://user:pass@host:port`，只支持 HTTP 代理。
- **可观测**：启动横幅回显 `proxy` 字段，`/health` 带 `proxy`，确认配置真的生效。
- **修七猫中文网分类表解析**：它的 `exploreUrl` 是单行 `总裁豪门::https://…/&&现代言情::https://…/&&…`（`&&` 分隔多个分类）。原来按行切，整行被当成「一个名字 + 一坨 URL」，请求地址里混进 `&&现代言情::…`，必然失败。现在按 `&&` 先拆块再拆 `::`，3 个分类正确解析且 URL 干净。
- 测试：新增 `test/proxy.test.js`（3 条：代理 URL 解析/认证头、未配置时不走代理、经本地 CONNECT 代理取正文）；`test/explore.test.js` 加七猫真实串用例。

文档：`docs/08-部署与运维.md` 新增 **2.5 手机上「源内容加载不出」——整片 ECONNRESET**（判据三步、三种解法、明确写「不要指望重试」），排障表加一行；`README` 边界段加「手机上一个源都点不开怎么办」；`.env.example` 加 `WANYUAN_PROXY` 及注释。

## v0.7.1

两个小修，都是手机端实跑时暴露的。

**修：`fetch failed` 不再是一句废话**

手机日志里只有一个源的请求反复 502，错误写着 `请求失败：https://…（fetch failed）` —— 分不清是站点没了、手机网络到不了、还是证书问题。undici 把真正原因塞在 `err.cause` 里，现在会展开成：

```
请求失败：https://www.favddd.com/category/0/1.html（fetch failed ← ENOTFOUND（DNS 解析失败（域名不存在，或被本地 DNS 拦了）））
```

常见码都配了人话：`ENOTFOUND`（DNS）、`ECONNREFUSED`（连接被拒）、`ECONNRESET`（连接被重置）、`UND_ERR_CONNECT_TIMEOUT`（超时）、`ENETUNREACH`（网络不可达，常见于只有 IPv6 记录而当前网络没 IPv6）、`CERT_*`（证书）。壳子侧还是 502，但日志里能直接定位。

**修：DNS 优先 IPv4**

手机/软路由上很常见的一种故障：域名同时有 A 和 AAAA 记录，但当前网络没有 IPv6 出口，内核先试 IPv6 失败再回落，表现为偶发 `fetch failed`。启动时 `dns.setDefaultResultOrder('ipv4first')`，省掉这段。只有 IPv6 的站点不受影响（没有 A 记录时仍然走 AAAA）。

**实测**

- `netReason()` 覆盖 4 种错误形态（cause 链、单层码、ENETUNREACH、信息不全）。
- 新增 `test/http-net.test.js` 4 条；`npm test` 132 → 136 全过；`npm run lint` 84 文件干净。

## v0.7.0

一条线：**部署方式对齐 drpy-node**。之前只有"打服务包塞进壳子"这一条路，而 most 人（包括老 drpy-node 用户）习惯的是：自己起个 Node 服务，拿 `http://ip:端口` 填进壳子。这次把这条路补齐，并让配置也变成 `.env`。

**新增：绿色包（`scripts/build-portable.sh`）**

`dist/wanyuan-<ver>-green.zip`：代码 + 生产依赖 + `install/` 脚本，解压即用，不用 `npm install`。依赖 26 个包全纯 JS、零原生模块，所以同一个包 Windows / Linux / macOS / Termux 通吃。

**新增：三套启停脚本**

- `install/start.sh`：`start / stop / restart / status / log / fg`；自动探 IP（跳过 `169.254.*`、docker 网段）、自动读 `.env`、有 pm2 就用 pm2 托管，没有就 nohup + pid 文件；起来后直接打印三条可抄的地址（管理台 / 单源 / DSPlayer 配置）。
- `install/start.bat`：Windows 双击。`chcp 65001` 防乱码、检测 Node、装依赖失败自动换 npmmirror、生成 `.env`、起服务并开浏览器。
- `install/install.sh`：一键安装（drpy-node 的 `autorun.sh` 同款体验）。`--autostart` 顺带注册开机自启（pm2 优先，否则 `crontab @reboot`），`--no-start` 只装不起。可重复执行，更新代码后重跑即可。

**新增：`.env` 配置层（`src/core/env.js`）**

```
WANYUAN_PORT / WANYUAN_HOST / WANYUAN_TOKEN
```

优先级 **命令行 > .env > config/sources.json**；只认 `WANYUAN_*`、`PORT`、`HOST` 白名单键，同一个 `.env` 里放别的东西不会被吃进来。查找顺序：`WANYUAN_ENV_FILE` → `config/.env` → 工程根 `.env`。

**改进：Docker**

`docker-compose.yml` 改成读同一份 `.env`（`env_file`），宿主端口取 `WANYUAN_PORT`（容器内固定 7788）；healthcheck 之前只认 200，设了口令后 `/api/v1/ping` 返回 401 会一直 unhealthy，现在 200/401 都算活。

**实测**

- 绿色包解压到全新目录 → `bash install/install.sh` → 自动生成口令 `wy-yhjj0jh8` → `status` 打印三条地址 → `/json/all.json?pwd=` 36 条 site（`type` 集合 `{4}`）、`/api/红叶书斋?pwd=` 首屏 12 条 / 分类 8 条，全通。
- `server.json` 服务包与绿色包同版本产出，互不干扰。
- 新增 `test/env.test.js` 5 条；`npm test` 126 → 132 全过；`npm run lint` 83 文件干净。

## v0.6.8

两条线：把输出接口做成 drpy-node 的形态；顺手挖出「4 个源首屏永久空白」的真正原因（分类表是 JSON 形态没被认）。

**修：打包结构不符合 DSPlayer 的服务包规范**

对着 OpenDsPlayer 源码核了一遍（`lib/services/plugin_market/market_manager.dart`），壳子判定服务包只有一条：**zip 根部有 `server.json`**（`allEntries.containsKey('server.json')`）。我们之前把它放在 `wanyuan-ds/server.json`，壳子会当成普通组件包，走 so 分支，最后报「包内未找到 abi 的 .so」——根本装不进去。

同时 `server.json` 的字段也按壳子实际读的改造：`serviceName / workDir / entry / port / runtime / autoStart / version / desc`（原来的 `serviceId`、`healthType` 壳子不读，删掉了；`port` 才是 tcp 探活的来源）。壳子解压到 `sdcard/dsplayer/server/node/`，用 `__plugin:nodejs__/bin/node24-arm64 <workDir>/<entry>` 启动。

已按壳子的安装逻辑本地复演一遍：解压 → 根部 manifest → `workDir/entry` 存在 → `node src/index.js` 起服务 → `/json/all.json` 36 条、`/api/89321357` 首屏 12 条 / 分类 8。

**新增：`/api/<源>` 单源入口**

- `/api/<key>`、`/api/<key>?pwd=<token>`、`/api/<token>/<key>`，三种口令姿势都收（路径 / `token` / `pwd`）。
- `<key>` 可以是 T4 key、源 id、源名，源名带不带 `[书]` 都认。中文路径要 URL 编码。
- 与 `/t4/<key>` 是同一份实现（`server/site-api.js` 只做转发），参数语义一致：无参=首页，`ac=list&t=`、`ac=detail&ids=`、`wd`、`play`。
- `/api/v1/*` 是管理接口，显式排除在这个分支之外（否则 `/api/v1/ping` 会把 `v1` 当 token）。

**新增：`/json/all.json`、`/json/<key>.json`**

结构与 drpy-node 的配置输出同构：`{sites, parses, flags, spider, rule}`，`site.type` 固定 `4`、`api` 指向 `/api/<token>/<key>`、`ext` 空、`searchable/quickSearch/filterable` 全 1。`/json/config`、`/json/index` 等同 `all`。

**修：exploreUrl 的 JSON 形态没被认（首屏空白的真凶）**

有 4 个源（山海文学、九怀中文网、八一视频、笔趣阁）分类数正常、点分类 0 条、首屏 0 条，`/diag` 显示走的是合成分类 `kw:玄幻`。原因：它们的 `exploreUrl` 是 Legado 新版允许的 **JSON 数组**：

```json
[{"title":"全部","url":"/all/0/0/0/0/0/0/0/{{page}}/"}, {"title":"分类","url":""}]
```

`parseExploreUrl` 只按文本行（`玄幻::url`）切分，JSON 一整段切不出一行 → 分类数 0 → 退化成「分类词搜索」→ 站点搜不到「玄幻」这种词 → 首屏永久 0 条。壳子的表现就是"源能进、里面空的"。

修完这 4 个源：山海文学首屏 10 条 / 分类 10 条 / 详情 78 章 / 正文 3443 字；八一视频首屏 12 条 / 分类 50 条。顺带把首屏预热超时 4.2s → 6.5s（慢站在 5–6s 才回，卡太紧等于永久空），搜索兜底 3s → 2.5s。

**实测：36/36 源首屏都有内容**（改动前 32/36）。

**修：分页虚报**

搜索类源没有真分页，之前 `pagecount` 一律 `page + 1`，壳子翻到第 2 页拿到空、页码却还在涨，表现为「列表空了但还有下一页」。现在：搜索 `pagecount` 只报当前页；任何一页返回空时 `pagecount` 退回上一页（`pageResponse` 里统一兜底，CMS 与 drpy 适配器同步改）。

**实测**

- `/json/all.json` → 36 条 site，`type` 集合 `{4}`，`红叶书斋[书] / 小说`，api 形如 `http://127.0.0.1:7788/api/wy-VOmjHxnAHM9m/89321357`。
- `/api/<token>/89321357` → 8 分类、首屏 12 条；`/api/<token>/红叶书斋` 同结果；`?pwd=` 200；不带口令 401。
- `ac=list&t=kw:玄幻&pg=1` → 30 条、`pagecount 2`；`pg=2` 空 → `pagecount` 回退成 1。
- 新增 `test/dsplayer-api.test.js` 10 条 + `test/explore.test.js` 4 条；`npm test` 112 → 126 全过；`npm run lint` 81 文件干净。

## v0.6.7

两条线：入库前先探活，以及把两坨最长的文件拆开。

**新增：入库探活（`probe`）**

`POST /api/v1/sources/batch` 加 `"probe": true`，每条刚入库的源当场探一遍，回 `{alive, weak, dead, dropped}`。管理台的批量导入多一个「入库前探活」勾选。

判定留了三档，因为两档会误杀：

- `alive`：首屏有内容，或搜索能命中。
- `weak`：站能连上，但首页与搜索都没内容——可能是反爬、也可能只是关键词太偏。**保留**，不删。
- `dead`：站不可达（连接失败/5xx/超时）。加 `"dropDead": true` 才会从注册表删掉。

实现上有个坑值得记：一开始用「首页有分类」当活着的证据，结果书源的分类是我们自己合成的（`kw:` 前缀），死站也显示 8 个分类，全部判活。改成只看首屏条数，都空时再回底层探一次站根可达性。

**模块化**

- `src/core/intake.js`（306 行）拆成四件：`intake/classify.js`（类型/标签/分组/风险）、`intake/parse.js`（文本切分）、`intake/preview.js`（干跑）、`intake/commit.js`（入库+探活）。门面只做 re-export，调用方路径不变。
- `src/server/admin.js`（700 行内联 HTML/CSS/JS）拆成 `admin/page.html` + `admin/style.css` + `admin/app.js`，`admin.js` 只剩「读三份资源、填占位、拼一页」。前端脚本自己从 URL/localStorage 取 token，不需要注入。

**实测**

- 探活：活源 0.9s 判 `alive`（首屏 12 条）；死源判 `dead`；`dropDead` 后死源从注册表消失、活源保留。
- `npm test` 108 → 112 全过；`npm run lint` 78 文件干净（新增 6 个模块文件）。

## v0.6.6

导入源这件事，从「贴进去看看运气」变成「先看清再按下去」。

**新增：源接入层（`src/core/intake.js`）**

- `POST /api/v1/sources/preview`：干跑，不写库。每条回名字（带 `[书]/[画]/[听]`）、引擎、媒体类型、分组、`duplicateOf`、`warn`，外加按引擎/类型计数的 `summary`。认不出任何源返回 400，不静默成功。
- `POST /api/v1/sources/batch`：同样的载荷真入库，`dryRun` 只回预览，`skip[]` 可剔条目。
- 三种载荷：`payload`（书源数组 / TVBox 配置）、`urls`（多个地址，并发 4 拉）、`text`（一行一个地址，可写「名称 地址」，`#` 注释；没有地址时整段当 JSON 或源码识别，不再按行拆碎）。
- TVBox XML 解析下沉到 `registry.expandXmlConfig`，`importPayload` 直接吃 XML 字符串；`POST /api/v1/sources` 的 url 分支与 CLI `import xxx.xml` 同步支持。
- 媒体类型判定收敛成一条可读规则：`bookSourceType` 显式值 > 名称里的「漫画/聽書」信号 > 引擎默认（脚本类与 TVBox 归影视）。`bookSourceType=1` 是音频，不会因为名字带「漫画」被改判。
- 管理台「导入源」加批量框：先预览、表格看引擎/类型/分组/新增或已存在，再入库；有提示的条目直接显示第一条提示。

**实测**

- 本地：三个文件（TVBox XML / Legado 书源数组 / drpy2 js）走一个 `urls` 请求 → 5 条，引擎与类型全对，`disabled` 跳过，`type=1` 标注嗅探风险。
- 命令行：`node src/index.js import ./tvbox.xml` 导入 2 条（停用站被跳过）。
- `npm test` 95 → 108 全过；`npm run lint` 72 文件干净。

## v0.6.5

不再依赖公网隧道：打成壳子插件，跑在手机本机。

**问题**：前端反复"点了空白"。真凶不只是协议，还有链路——serveo 匿名隧道只有 10 分钟寿命，Cloudflare quick tunnel 进程会被环境回收，用户手里的地址过一会儿就是 502/530。协议修对也白搭。

**新增**

- `scripts/build-plugin.sh`：打 DSPlayer 的 server 插件包（`dist/wanyuan-<ver>.zip`）。内含 `server.json`（`serviceId=wanyuan`、`port=7788`、`healthType=tcp`）+ 代码 + 生产依赖 + 过滤后的配置（口令清空、只带启用中的源）。装完走 `http://127.0.0.1:7788/t4.json`，不出网。
- `GET /diag?t=<key|源id>`：单源五步冒烟（home → category → detail → content）。每步 12s 上限，跳过的步骤不计失败；"有分类却 0 条"判 `ok:false` 并标"（空结果）"。
- `GET /health-report[?refresh=1]`：全量体检，并发 4，结果写 `.runtime/health.json`；不带 `refresh` 读缓存。
- `GET /t4.json?only_working=1`：按体检结果剔除明确失败的源（超时的不剔，避免误伤慢站）。
- `GET /novel/<token>/<key>?f=&flag=`：返回 `text/plain` 正文。图片源回 URL 列表，音频源回地址。T4 `play` 支持 `mode=txt|text|plain|webview`，回 `{parse:0, url:"<base>/novel/..."}` 而不是内联正文（和同类实现一致）。

**修复**

- 首页有 12 条、点分类空白：`gateway.call` 里空 `items` 的结果 TTL 截到 10s（原 120s 会把空结果缓存两分钟）。
- 合成分类空结果回退首屏缓存（`_recCache`，同 classId 的 12 条），不再直接空页。

**实测**

- 插件包解压到干净目录、`node src/index.js` 起在 8899：`/t4.json` 200 / 36 源 / `红叶书斋[书]`；`/t4/89321357?filter=1` 200 / 0.65s / 8 分类 / 12 条。
- `npm test` 92 → 95 全过；`npm run lint` 69 文件无告警。

## v0.6.4

阅读源名称加标签，壳子才归得进书架。

**问题**：DSPlayer / TVBox 系判断「这是小说还是影视」，靠的是两条——`sites[].类型` 字面，和源名后缀 `[书]/[画]/[漫]`。之前我们的 `name` 是裸的「红叶书斋」，`类型` 也没给，壳子只能全部按影视处理，阅读源就显示不出来。

**规则来源**

- drpy-node 生态：源文件命名 `七猫小说[书].py`、漫画 `[画]`。
- DSPlayer `lib/utils/source_kind.dart:resolveSourceKind`：`类型` 字段（小说/漫画/图片）优先，名称标签兜底；`siteCategoryOf` 里 `[书]→小说`、`[画]/[漫]→漫画`、`[听]→听书`、缺省`影视`。

**改动**

- `buildT4Config` 的站点名自动加后缀：novel→`[书]`、comic→`[画]`、audio→`[听]`，已有标签不重复叠加。
- 同时写 `类型` 字段：`小说 / 漫画 / 听书 / 影视`（rss 短剧归影视）。
- 新增 1 条契约测试（名称带 `[书]` + `类型=小说` + 不重复叠标签）。`npm test` 91 → 92 全过。

**实测**（36 源）

- 小说 32 条：`红叶书斋[书]`、`台灣小說網 简体版[书]`…（`类型=小说`）
- 漫画 2 条：`豆包漫画[画]`、`免耽漫画[画]`（`类型=漫画`）
- 订阅 2 条：无标签，`类型=影视`

## v0.6.3

对壳子源码把接入路径确认清楚，并换掉十分钟就过期的隧道。

**排查结论**

- `serveo` 匿名隧道只有 **10 分钟**寿命（原话 `anonymous tunnels last 10 minutes`）。之前「刚测完能用、过一会儿壳子就 502 / 空白」全部由它造成，与源转换无关。
- 新增 `scripts/tunnel-watch.sh`：Cloudflare quick tunnel + 守护 + 断线重连，域名写进 `.runtime/public_url`；429 时退避重试。

**对 DSPlayer 源码确认（`site_service.dart._parseConfigMap`）**

- 只放行 `type` 为 `0/1/3/4` 的条目；`type=4` 就是 T4 HTTP 接口，**不需要任何插件**。
- 插件市场的插件只服务 `type=3`：`.py`→py 引擎、`.js`→qjs/drpy3、`.html`→web 源、`jar` 源。`type=4` 走不到这些分支。
- 导入硬条件只有两条：`sites[].key` 与 `sites[].api` 非空；`ext` 为空串合法，`searchable/filterable` 取数字。

**参考市场同类实现（`legado-node` 3.0.0，3101 书源聚合）**

- 它把「分类 = 书源」，一个 tid 对应一个源；`play` 返回 `{parse:0,url: base+/novel?f=<chapterUrl>}` 这种可 GET 的纯文本地址，而不是 URL 内联正文，兼容不认 `novel://` 的壳。
- 另提供 `/legado_html.json`（「阅读」APP 直接导入）、`/health-report` + `only_working`（只显示体检通过的源）、`/diag?t=<下标>`（单源诊断）。这些列为后续对齐项。

**CMS 链路复测（Cloudflare 隧道）**

- `ac=list` 1.17s / 97 分类 / 60 条；`ac=detail&ids=<source::id>` 2.45s（绍宋 241 集）；`ac=detail&t=<source::class>&pg=1` 2.46s / 60 条。

## v0.6.2

修 Koreplay / TVBox 壳子「点分类全报 400」「首页列表 0 条」。

**修复**

- **分类 400 的根因**：TVBox 系的分类请求是 `?ac=detail&t=<type_id>&pg=1`，详情才是 `?ac=detail&ids=`。原分发顺序一见到 `ac=detail` 就先要 `ids`，于是每次点分类都返回 `{"code":"BAD_REQUEST","msg":"缺少 ids 参数"}`，壳子侧表现为 `NumberFormatException: For input string: "BAD_REQUEST"`。现在改为「先看 ids 有没有值，再看 t」。
- **首页列表 0 条**：只有 `exploreUrl` 的源（快文学、VIP中文小说网这类）能给出分类但给不出条目。预热从「拿分类词去搜」改成「拿第一个分类抓一页」——分类页本身就是站点列表页，比搜索稳得多；搜索作为兜底。3.5→4.2s 超时，有货缓存 60s、空结果只缓存 15s。
- **未知分类不再 404**：壳子缓存了旧分类或手拼 `t=` 时，有搜索就把它当关键词搜，与合成分类同一条路。
- **慢订阅源**：`rss` 首页禁用 HTTP 重试并加 4.5s 上限，避免上游一慢就被隧道掐成 502。

**校验**

- 新增 1 条契约测试（`ac=detail&t=` 分类形态必须出内容），`npm test` 90 → 91 全过。
- Koreplay 实际请求复现：快文学 home 3.1s / 9 分类 / 12 条推荐，`ac=detail&t=魔法奇幻` 25 条；VIP中文小说网 home 1.8s / 7 分类 / 12 条；红叶书斋 home 0.4s / 8 分类 / 12 条。
- 51短剧 home 需 6–9s，是上游站当天变慢，不属转换问题；隧道 5s 超时会 502，建议在管理台停用或等站点恢复。

## v0.6.1

修「壳子进源一片空白」。用 DSPlayer 源码（`t4_client.dart`）逐条对过请求口径，确认不是源没转换，而是**响应缺首屏内容**。

**根因**

- Legado 书源大多只填 `searchUrl`、没填 `exploreUrl`。`LegadoAdapter.home()` 只解析 `exploreUrl`，于是 `/t4/<key>?filter=1` 返回 `{"class":[],"filters":{},"list":[]}` —— 壳子打开源后既没分类也没推荐，表现就是「加载不出内容」。源本身能搜到、能读正文，所以搜索接口一直是通的。

**修复**

- 合成分类：无 `exploreUrl` 时按 `mediaType` 给 8 个词（小说「玄幻/都市/历史/科幻…」、漫画、听书各一套），`type_id` 前缀 `kw:`。点进去直接走搜索，`category('kw:玄幻')` → `search({keyword:'玄幻'})`。
- 首屏预热：`home()` 用第一个分类词拉一次搜索，取前 12 条当推荐位；`Promise.race` 3s 超时、60s 缓存，慢站也不会把首屏拖死。
- token 放路径：`/t4/<token>/<key>`、`/api.php/provide/vod/<token>`，与 query token 并存。壳子会在 api 后直接拼 `?ac=list&t=…`，路径形式不受污染。
- CMS 成功响应补 `code:1`（MacCMS 口径），`ac=list` 聚合范围从「只认 video」放宽到「影视 > 漫画 > 小说」，纯书源库不再返回空 class。
- T4 与 CMS 的 home / 无分类响应补 `type` 字段（`小说/漫画/听书/资讯/影视`），与 drpyS 输出对齐。

**校验**

- 新增 `test/t4-contract.test.js` 6 条契约：路径 token、无 exploreUrl 也有分类与推荐、合成分类出内容、detail+play 出 `novel://`、裸访问 401、CMS `code=1`。`npm test` 84 → 90，lint 69 文件。
- drpy-node-coder 技能对照：`evaluate 18笔趣阁` 的 home 为 `{type,class,filters,list}`、search 为 `{page,pagecount,limit,total,list}`，我们同名同结构，`vod_play_from` 用 `$$$`、`vod_play_url` 用 `#`/`$`，与 drpy 一致。
- 真实源外部实测（隧道）：红叶书斋 home 1.65s / 8 分类 / 12 条推荐；分类 12 条；豆包漫画分类 12 条；CMS `ac=list` 1.19s / 97 分类 / 10 条。

## v0.6.0

真源落地与对外试用。

**新增**

- `scripts/up.sh`：一条命令起服务 + 开临时隧道（优先 serveo，失败回退 pinggy），自动生成并复用访问口令（`.runtime/token`），打印管理台 / T4 / CMS 直链。
- 部署文档新增「没有公网 IP 时：一条命令开临时隧道」，README 同步最短路径。

**修复（真实上游兼容）**

- Legado 官方 `rssSource` 用 `sourceUrl` / `sourceName` / `sourceGroup`，早期只认 `rssSourceUrl`，导致整批订阅源被判定「无地址」。现在 `detectEngine`、`expandPayload`、`mediaTypeOfLegado`、`normalizeRssSource` 全部兼容，去重指纹（`canonicalEndpoint` / `endpointKey`）也认 `sourceUrl`，否则同一批源会互相判重、只剩 1 条。
- 漫画源类型：不少漫画站作者没填 `bookSourceType`，名字含「漫画/漫畫/comic/manga」且不是小说站的，导入时归 `comic`。播放不受影响——正文返回图片就出 `pics://`，与类型标签无关。

**实测**

- 书源上游 59 候选 → 入库 38 条；订阅源上游 30 候选 → 入库 7 条；库里共 46 条源，启用 36 条。
- 隧道下全链路：管理台 1.2s、`/t4.json` 10KB、T4 搜索 4.6s/20 条、详情 726 章、正文 3565 字内联。
- `npm test` 79 → 84 条（新增 `test/rss-legado-fields.test.js`），lint 68 文件。

## v0.5.0

- 可操作管理台（4 个页签：概览 / 源 / 仓库 / AI），支持启停、单源体检、单源修复。
- systemd unit、Dockerfile、docker-compose、`.dockerignore`、部署运维文档。
- 源仓库：上游拉取 → 接入点指纹去重 → 并发探活 → 入库；`repo repair` 先归因（站点坏 / 规则坏）再决定是否重建。
- AI 造源 / 修源 / 技能沉淀；`autoRepair` 门禁。

## v0.4.0

- 七种引擎：`legado`、`legado-rss`、`drpy3`、`drpy2`、`tvbox-json`、`tvbox-xml`、`tvbox-py`。
- 统一 `/api/v1`、T4（`/t4.json`、`/t4/:key`）、CMS（`/api.php/provide/vod`）、媒体代理。
- 源变量、请求头、Cookie、超时与熔断、并发控制。
