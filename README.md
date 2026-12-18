# 万源归一（WanYuan）

> 第一次用先看 **[使用说明](使用说明.md)**：安装、管理台、接壳子、模块、加 Node 项目、排障都写在里面。

把 **Legado 书源 / 漫画源 / 订阅源** 与 **影视 drpy2、drpy3、TVBox JSON/XML、Python BaseSpider 源** 装进同一个 Node 进程，对外只吐**一套标准接口**，供 DsPlayer 壳子、TVBox 或自研前端直接消费。

```
Legado 书源/漫画源/订阅源(JSON)  ┐
TVBox / DsPlayer 影视 JSON 源    ├─→  万源归一  ─→  /api/v1 统一接口  ─→  壳子
drpy2 / drpy3 影视 JS 源         │        (Node 20+)     /t4 协议
TVBox Python 源（BaseSpider）    │                        /api.php 兼容
（IPTV 直播列表已开启，可在管理台「直播」页管理上游）
```

- 运行环境：Node 20+（无框架、无数据库，纯 `node:http`）
- 依赖只有 5 个：cheerio、jsonpath-plus、xpath、@xmldom/xmldom、iconv-lite
- 测试：`npm test` —— 本包含模块内核、分类体系、模块桥、T4 播放契约、网页前端、发现聚合、在线阅读器、LX 榜单、外部应用托管与端口收口、批量改源、源池聚合、外部接口解析、脚本解包、Python 宿主兼容、AI 源分类（无 Key 时本地规则兜底）、自动化、架构与界面接线回归 173 个用例；绿色包按体积约定不带 `test/`，上游完整回归套件在源码仓库
- **只开一个端口**：对外只监听 `7788`，增强服务（聚多多 / 弹幕 / 音乐同步 / 圣人）启动时各拿一个**随机回环端口**（不再固定 7790/7793/7794），经 `/m/<id>/` 桥对外；子服务随包自动起，绿色包和无源包都带齐各自 `node_modules`
- 模块化：**一个大模块（万源套件）+ 9 个子模块**，共 10 个模块，按 内核 / 内容源 / 增强服务 / 圣人专区 分组；源管理分 **纯净 / 圣人两个出口**，子模块可一键卸载
- 模块上游：`danmu`、`music`、`musicbox` 已绑定 GitHub 仓库，管理台可「检查上游 / 更新」；更新只替换本地没改过的文件，手机补丁与 `data/` 配置不会被覆盖。`jdd`、`hghubx` 暂无公开同构仓库，保持未绑定。详见 `docs/15-模块上游更新.md`
- 分类：一级 8 类（影视·短剧 / 小说·书籍 / 听书·电台 / 漫画 / 直播 / 网页·订阅 / 音源 / 圣人专区），源列表带分类筛选条，口径只有 `src/kernel/taxonomy.js` 一份
- 模块化：五层单向依赖（core → kernel → server），`npm run arch` 检查依赖方向与模块清单，见 `docs/13-模块化地图.md`
- 界面接线：`npm run ui` 核对页面 id、按钮落点与前端调用 ↔ 后端路由，打包前自动跑，见 `scripts/check-ui.mjs`
- 自动化：**内置调度器**（配置备份 / 分类归位 / 自动停用死源 / 上游同步），管理台「系统 → 自动化」开关与「跑一次」，不依赖系统 cron
- 源池：管理台首屏 **全部源** 把注册源 / 直播源 / 猫源包汇成一张表，先按阅读 / 影视 / 直播分板块，猫源作为影视下的类型 chip，再按类型筛选，支持跨板块批量启停、改分类、选中体检与 AI 分类，单条「管理」会带着源 ID 落到对应板块；源维护统一进「维护」——分类体检、快速分类 / 内容判定、清理失效源（先预检、删除前归档）、巡检按体检唤醒停用源
- 外部接口：影视源详情页内置「外部接口」面板，管理嗷呜主接口 / 备用 1 / 备用 2 / 凯速 / 防失联；自动识别 PNG 尾部 base64、JSON 配置和发布页，按并集显示 88 站点 / 7 直播。`classes.dex` spider 在 Node 里不冒充可播放源，但可一键导出 TVBox / 影视仓 JSON，交给带 Android 运行时的壳子。
- 源兼容审计：`GET /api/v1/compat` 会真初始化脚本源，区分已解包、可执行、TVBox JS spider、空钩子和初始化失败；`csp_Xxx` 假源已归档，不再进可执行清单。
- 自动分类：深度体检可勾选 **体检中自动 AI 分类**，用首屏样本判断 book / comic / audio / film / web / music；接了大模型走模型，没配 Key 走本地规则（站名 / 媒体类型 / 首屏分类），手改过的源、圣人频道不覆盖，证据不足不落库
- 成品前端：`http://<主机>:7788/app/` —— 阅读（书/漫/听书在线看）与 LX 榜单共用一个页面，手机/桌面自适应；管理台源池第一屏固定放「阅读」「音乐」两个入口，系统页快捷入口同时列出全部已就绪子服务。
- T4 出口：`/t4.json` 纯净、`/t4-adult.json` 圣人，两组互不串源；默认只出有正向体检证据的源，站点数随体检结果变化，不要写死
> 纯净出口（`/t4.json`、`/json/all.json`、`/export/{t4,tvbox,legado}.json`）可直接填给壳子，不强制 token；圣人出口必须带 token，且频道已开，否则 401/403。
- JX 解析：兼容 drpy-node `/parse/<规则名>?url=` 与 `parses` 下发，规则放 `config/jx/*.js|*.json`；播放页嗅探失败时按平台/线路兜底，不内置第三方解析站，详见 `docs/17-JX解析接口.md`
- 聚多多：默认平台围观（红果详情被验证码挡），T4 里是四条普通影视源（聚多多短剧 / 七猫 / 百度 / 西饭），列表/分类/详情/播放全通
- 弹幕：`http://<主机>:7788/danmu`（dandanplay v2 兼容），壳子直接填这个地址
- LX 音乐同步：`http://<主机>:7788/m/music` 与 `ws://<主机>:7788/m/music/`，账号 `wanyuan/wanyuan`（客户端同步用这个地址；网页里听歌走 `/app/#music`，共用同一批账号与曲库）
- 多平台音乐聚合：`http://<主机>:7788/m/musicbox/`（Go 版 go-music-dl，QQ / 酷我 / 咪咕 / 酷狗 / 网易 / B站搜索与直链；前端在 LX 出口失效时自动换源，Linux x64 随包带二进制）
- 增强服务开箱状态：聚多多（短剧聚合，默认关青少年模式）、弹幕 danmu-api、LX 音乐同步（默认账号 `wanyuan` / 密码 `wanyuan`，仅回环）、多平台音乐聚合 musicbox（Go 单文件，仅回环）、多平台短剧网关 hongguo（Go 单文件，默认只开抖音模式）；五者随包自动起，统一经 `/m/<id>/` 访问
- 内置能力：**源仓库**（拉上游 → 指纹去重 → 探活 → 入库）、**AI 助手**（造源、修源、技能自进化）、**IPTV 直播源**（已开启，多上游合并 → 测速 → txt/m3u；当前 5 个上游）、**可操作管理台**（顶层只有源 / 接入 / 系统三块；源池是唯一源清单，阅读源、影视源、直播降为单条源的详情页；接入以 T4 / DSPlayer 为主，TVBox 与 Legado 只作兼容导出；导入、启停、单源测试、维护和模块管理都从这三块进入）

## 支持矩阵

| 源类型 | engine | mediaType | 首页 | 分类 | 搜索 | 详情 | 目录 | 正文 | 播放 |
|---|---|---|---|---|---|---|---|---|---|
| Legado 书源（`bookSourceType=0`） | `legado` | novel | 可选 | 可选 | ✅ | ✅ | ✅ | ✅ | — |
| Legado 漫画源（`=2`，或站名含「漫画」而作者没填类型） | `legado` | comic | 可选 | 可选 | ✅ | ✅ | ✅ | ✅（图片数组） | — |
| Legado 听书源（`=1`） | `legado` | audio | 可选 | 可选 | ✅ | ✅ | ✅ | ✅ | ✅（`music://` 直链） |
| Legado 订阅源 `rssSource`（图文） | `legado-rss` | rss | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | — |
| Legado 订阅源（短剧/视频，`ruleContent` 吐 m3u8） | `legado-rss` | rss | ✅ | ✅ | ✅ | ✅ | ✅ | — | ✅ 直出 |
| drpy3 模块源 | `drpy3` | video | ✅ | ✅ | ✅ | ✅ | — | — | ✅ |
| drpy2 传统 rule 源 | `drpy2` | video | ✅ | ✅ | ✅ | ✅ | — | — | ✅ |
| TVBox JSON 接口 | `tvbox-json` | video | ✅ | ✅ | ✅ | ✅ | — | — | ✅ |
| TVBox XML 接口 | `tvbox-xml` | video | ✅ | ✅ | ✅ | ✅ | — | — | ✅ |
| 苹果 CMS 采集接口（`/api.php/provide/vod/`） | `tvbox-json` | video | ✅ | ✅ | ✅（站点不支持时明确报「上游拒绝」） | ✅ | — | — | ✅ |
| 壳子的「统一代理」前缀 `/unified-proxy/proxy` | — | 通用 | — | — | — | — | — | — | ✅（自动剥前缀） |
| HLS 播放列表代理改写 | — | video | — | — | — | — | — | — | ✅（相对路径→代理绝对地址） |
| Python / hipy BaseSpider | `tvbox-py` | video | ✅ | ✅ | ✅ | ✅ | — | — | ✅ |
| IPTV 直播列表（DIYP txt / m3u） | `iptv` | live | — | — | — | — | — | — | ✅（**不做转换**，原样直出 + 实测速度排序） |

> **直播源是另一条路**：它不进 T4、不转换成 `{code,msg,data}`。DIYP/TVBox 认 `分组,#genre#` + `频道名,地址`，Kodi/PotPlayer 认 `#EXTM3U`；多转一层只会丢分组和台标。这一层只做合并、测速、排序，出口是 `/tv/all.txt` 与 `/tv/all.m3u`；`/t4.json` 和 `/json/all.json` 的 `lives` 字段都会带上它（`type=0` 即 txt 口径）。

> **听书源有个前提**：壳子的 `SourceKind` 只有 `video/novel/comic` 三种，听书一定归到「影视」分类下，服务端改不了；要真的出声，得在壳子里打开 **设置 → 播放 → 音乐播放器**（默认关），否则走视频内核必黑屏。根因、`music://` 协议与三种写源形态见 [听书源配置](docs/09-听书源配置.md)。

三种源进同一个出口，壳子不用关心差别：

- **书源**：详情 → 章节列表（`第1章$https://…` 用 `#` 分集）→ 正文内联成 `novel://{title,content}`。
- **漫画源**：目录即「话」，一章的图片拼成 `pics://<图1>&&<图2>…`，与 DSPlayer 的 `parsePicsPayload` 一致；单张图可带 `@Referer=…` 尾缀。
- **订阅源**：图文型走 `novel://`；`ruleContent` 直接返回 m3u8/mp4 的短剧源，`play` 输出直链让壳子自己播。

## 模块化：一个套件，九个模块

合并进来的项目不是并排摆 5 个服务，而是全挂在 `万源套件` 下面；端口分配、进程存活、健康探测、`/m/<id>/` 反代、启停、卸载清源**只有一份实现**（`src/kernel/*`），子项目自己一行托管代码都没有。

| 子模块 | 干什么 | 入口 | 频道 | 默认 |
|---|---|---|---|---|
| `sources-core` | 源管理 · 双出口（内核，不可卸） | — | 纯净 | 开 |
| `packs-cn` | 中文源包：听书/漫画/短剧/电台/影视/直播/网页/音源 | — | 纯净 | 开 |
| `jdd` | 聚多多（四平台 → T4 单源） | `/m/jdd/` | 纯净 | 开 |
| `hongguo` | 多平台短剧网关（Go，默认抖音 → T4 单源） | `/m/hongguo/` | 纯净 | 开 |
| `danmu` | 弹幕聚合 | `/danmu`、`/m/danmu/` | 纯净 | 开 |
| `music` | 音乐同步 + 网页控制台/播放器（lx-music-sync-server） | `/m/music/` | 纯净 | 开 |
| `hghubx` | 影视源本地服务（115 源，37 纯净 / 78 圣人自动分流并入） | `/m/hghubx/` | 纯净 + 圣人 | 开 |
| `adult` | 圣人源 | `/m/adult/`、`/t4-adult.json` | **圣人** | **关** |

`adult` 的源库绑定 `twobirdsfly/Hentai-Park` 的 `assets/sources` 与 `park_runtime.js`，只镜像源插件，不覆盖 Node 服务层；细节见 `docs/15-模块上游更新.md`。

**一个口对外**：只有 `7788` 在监听，子服务一律 `port: 0` 由内核挑随机回环端口，再经 `/m/<id>/` 反代出去。所以换模块、改端口、上隧道都不会改变壳子里的地址，也没有 7790/7791/7793 这类要记的号。

```text
总服务 7788
 ├─ T4        /t4.json（纯净） /t4-adult.json（圣人） → Legado / TVBox / DSPlayer
 ├─ IPTV      /tv/all.txt /tv/all.m3u → DIYP / Kodi
 └─ 模块      /m/<id>/ 自带前端；产出的源进 T4 源管理，不单独开口
```

模块只做两件事：**产源**（能转 T4 的交给源管理统一出）和**带前端**（`/m/<id>/` 是总服务生成的索引页）。弹幕、LX 这种不是源的，按原包方式跑，地址仍挂在 7788 下（`/danmu`、`/m/music/`）。接口页把「壳子导入地址」和「模块控制台 / 壳子接入」分开列，一条地址只出现一次。

**加一个模块**只需要一个 `manifest.json`（外部 Node 项目更省事：丢进 `apps/local/`，见下节）；`kind: service|native|binary`、`service.port: 0`、`infoRoot`（没有网页界面就出索引页）、`apiIndex`（列接口）、`outlets`（对外给壳子的地址，如 `/danmu`）。端口、进程、健康检查、反代、卸载清源都在 `src/kernel/*`，子项目不用写托管代码；`test/layout.test.js` 会拦住固定端口和重复的 outlets。

> 术语：管理台把 `adult` 通道显示为「**圣人源 / 圣人出口**」，只改展示名；内部 `adult`、`channel=adult`、`/t4-adult.json` 和现有壳子地址保持兼容，内容判定词也不改名。

**双出口**：`/json/pure.json`、`/t4.json`、`/api.php` 只出纯净源；`/json/adult.json`、`/t4-adult.json` 只出圣人源且必须显式打开，否则 403；`/json/all.json` 在圣人关着时自动退化成纯净。闸门落在**数据出口**，不是把配置藏起来。判定只认硬信号（域名层级标签、中文硬词、英文整词），模糊的一律留纯净，管理台可人工改判。

**卸载**：停子进程 → 按 `module` 标签摘源 → 目录进回收站 → 落 `installed=false` → 重算出口；`install` 能原样装回。`system` 类（套件本体、源管理内核）不可卸，`binary` 类卸载只落状态不删二进制。

```bash
node src/index.js module ls           # 模块树：on/off · 状态 · 频道
node src/index.js module disable jdd  # 停 + 摘源，主服务不受影响
node src/index.js module uninstall adult
node src/index.js module install adult
```

**分类**：源只有一个一级分类（影视·短剧 / 小说·书籍 / 听书·电台 / 漫画 / 直播 / 网页·订阅 / 音源 / 圣人专区），短剧并入影视、电台并入听书，不再各占一类。归类只认三条：包路径优先 → 媒体类型兜底 → 子服务接口按频道。清单里写了字典外的分类会直接报错，不允许再长第二套口径。整理脚本 `node scripts/normalize-sources.mjs`（幂等，可加 `--dry-run` 先看）。出口也认分类：`/json/pure.json?cat=film`、`/t4.json?cat=book` 只出这一类。

细节（判定规则、卸载五步、迁移对照、故障排查）见 [模块化合并方案](docs/10-模块化合并方案.md)，分类规则见 [分类体系](docs/11-分类体系.md)。

## 外部 Node 项目：丢目录就跑（v2.0）

不再为每个项目写一份适配。把任意 Node 项目整个目录放进 `apps/local/<项目名>/`，重启或点模块页 **扫描新项目** 即认（扫描只登记、默认停用，确认依赖后再启用）：

```text
apps/
├─ builtin/          # 随包带的项目（聚多多 / 弹幕 / LX），一份 app.json 指到 vendor/projects
│  ├─ jdd/app.json
│  ├─ danmu/app.json
│  └─ music/app.json
└─ local/            # 你自己的项目，整目录丢进来
   └─ my-app/
      ├─ package.json
      └─ server.js
```

- **识别**：有 `app.json` 读声明；没有就按 `package.json` 的 `main` / `scripts.start` 推断入口。依赖要自己先 `npm install --omit=dev`。
- **端口收口**：主服务挑一个随机回环端口，注入 `PORT` / `HOST` / `WY_APP_PORT`，并用 `--require listen-shim.cjs` 劫持 `net.Server.listen`——**连 `listen(3000, '0.0.0.0')` 写死的原包也会被改到分配端口**，不改源码。只改第一次监听，项目内部再起的第二个服务不动；unix socket 不动。
- **对外地址**：默认 `http://<主机>:7788/__<id>/`（原样转发）与 `/m/<id>/`（改写版），地址固定，换端口/换机器只改主机名。
- **清单可选字段**：`id / name / dir / entry / args / env / healthPath / alias / webEntry / autostart / startMs / requireDeps / sources / outlets / apiIndex / shim`。最省事的一份：

```json
{
  "name": "我的项目",
  "entry": "server.js",
  "healthPath": "/",
  "alias": "/__my-app"
}
```

**边界**：需要先构建的前端、原生扩展编译、cluster 多进程、非 Node 服务仍要手工；这类项目不会「假装启动成功」，模块页会给出缺依赖 / 入口不存在 / 健康检查超时的具体原因。完整字段与三步接入见 [添加 Node 项目](docs/14-添加Node项目.md)。

## 三条主线

| 主线 | 一句话 | 入口 |
|---|---|---|
| **统一网关** | 多种源装进一个进程，对外一套接口 | `/api/v1/*`、`/t4.json`、`/api.php` |
| **源仓库** | 给上游地址（JSON 清单、脚本、或 yck 那种索引页），自动拉取、去重、探活、只把活源入库；站点正常但规则坏时自动修；长同步可后台跑 | `repo bootstrap` / `repo add` / `repo sync` / `/api/v1/repo/*` |
| **AI 助手** | 给站点地址自动造源（目录入口会二次探测）；源坏了先分「站点坏 / 规则坏」，站点坏只报告，规则坏自动重建并沉淀经验；`source.setVariable` 写的变量落盘复用 | `ai make` / `ai fix` / `ai check --triage` / `/api/v1/ai/*` |

## 怎么装（两条路，按手里的机器选）

两条路产出的是**同一套接口**，壳子那边的填法完全一样，区别只在服务跑在哪、包内有没有预置源。

| 路线 | 服务跑在哪 | 适合 | 一条命令 |
|---|---|---|---|
| **绿色包**（推荐，drpy-node 同款手感） | 电脑 / NAS / 云主机 / Termux | 想自己管、随时改源、看日志 | `bash install/install.sh` |
| **无源包** | 电脑 / NAS / 云主机 / Termux | 只想要干净壳子，源自己导 | `bash install/install.sh` |

### 路线一：绿色包（解压即用，不用 npm install）

```bash
unzip wanyuan-<version>-green.zip && cd wanyuan
bash install/install.sh          # 装依赖（已内置，通常秒过）→ 生成 .env 和口令 → 起服务
```

Windows：解压后双击 `install\start.bat`。

起来后终端会直接打印三行地址，抄进壳子即可：

```
管理台     http://<本机IP>:7788/
单源接口   http://<本机IP>:7788/api/红叶书斋?pwd=wy-xxxxxxxx
DSPlayer   http://<本机IP>:7788/t4.json?pwd=wy-xxxxxxxx
```

日常管理就三条命令（和 drpy-node 的 `pm2 start/stop/logs` 一个意思）：

```bash
bash install/start.sh status     # 在跑吗、地址是什么
bash install/start.sh restart    # 改了 .env 或源之后重启
bash install/start.sh log        # 跟日志
```

装了 pm2 的机器会自动用 pm2 托管，`bash install/install.sh --autostart` 顺带注册开机自启。

### 路线二：无源包（干净壳子）

```bash
unzip wanyuan-<version>-nosource.zip && cd wanyuan
bash install/install.sh
```

包里预置 **0 条源、0 条体检、0 个源仓库、0 个示例源**：`examples/`、`vendor/collections/`、猫源 / 直播 / 订阅配置都不进包，会自带源的模块（`packs-cn`、`adult`、内置音乐源、聚多多 / hghubx）默认关闭。起来后 `/t4.json` 的 `sites` 为空，自己从「源库 / 影视 / 直播」导入即可。

构建命令：`npm run pack:nosource`；一次出绿色包 + 无源包：`npm run pack:release`。

## 5 分钟上手

```bash
npm install
npm run demo          # 起一个本地 demo 站 + 网关，注册 9 个示例源
```

```
管理台      http://127.0.0.1:7788/    （导入、启停、测一下、同步、造源）
T4 配置     http://127.0.0.1:7788/t4.json
聚合搜索    http://127.0.0.1:7788/api/v1/search?wd=测试
CMS 兼容    http://127.0.0.1:7788/api.php/provide/vod?ac=list
```

正式使用：

```bash
# 1) 导入源（书源 JSON 数组 / TVBox 配置 / .js / .py 都行）
node src/index.js import ./my-books.json
node src/index.js import https://example.com/tvbox.json
node src/index.js import ./spider.py --engine tvbox-py

# 2) 看源清单、跑单源冒烟
node src/index.js ls
node src/index.js test <sourceId> 关键词

# 3) 起服务（默认只监听本机；手机/局域网访问必须显式开 host 并设口令）
WANYUAN_HOST=0.0.0.0 WANYUAN_TOKEN=换成你的口令 npm start    # 端口用 WANYUAN_PORT=9000 改
```

> 直接 `npm start` 默认监听 `127.0.0.1`，避免没设口令时把管理面暴露到局域网。手机访问请用上面的 `WANYUAN_HOST=0.0.0.0` + `WANYUAN_TOKEN`，或直接跑 `install/start.sh`（会自动生成 `.env` 口令和监听地址）。

没有公网 IP、只想拿手机点一下看看？一条命令起服务 + 开临时隧道，直接打印可访问地址：

```bash
bash scripts/up.sh        # 口令自动生成，存 .runtime/token；TUNNEL=pinggy 可换隧道
# 管理台：  https://xxxx.serveousercontent.com/?token=wy-xxxxxxxx
# T4 配置： https://xxxx.serveousercontent.com/t4.json?token=wy-xxxxxxxx
```

线上部署（systemd / 反代 / 备份 / 排障）见 [部署与运维](docs/08-部署与运维.md)。最短路径：

```bash
# systemd
sudo cp deploy/wanyuan.service /etc/systemd/system/ && sudo systemctl enable --now wanyuan

```

源仓库与 AI：

```bash
# 上游源仓库：加一个上游清单（书源 JSON 数组 / TVBox 配置 / .js / .py 都认）
node src/index.js repo add https://example.com/sources.json --name 我的上游

# 同步：拉取 → 按接入点指纹去重 → 并发探活 → 只把 alive/slow 入库
node src/index.js repo sync            # --force 重新入库、--dry-run 只预演、--deep 深检到正文/播放、--repair 顺手修坏源
node src/index.js repo repair <fp>     # 对单条候选先归因再修：站点坏只报告，规则坏才重建
node src/index.js repo ls              # 上游 + 候选 + 已入库
node src/index.js repo candidates      # 候选池（含死链原因）
node src/index.js repo probe --deep    # 对已注册源批量体检

# AI 造源：给首页地址，自动探测搜索/列表/详情/目录/正文，自检通过才入库
node src/index.js repo bootstrap            # 内置 yck 索引上游（先取 10 条）
node src/index.js repo sync --dry-run       # 预演：拉取 → 去重 → 探活，不入库
node src/index.js ai make https://example.com/ --keyword 测试

# AI 修源：诊断坏在哪一步 → 重建规则 → 回归验证 → 写回并让网关热更新
node src/index.js ai fix <sourceId>
node src/index.js ai diagnose <sourceId>   # 输出 failing + cause + triage 证据链
node src/index.js ai check             # 全量体检
node src/index.js ai check --triage    # 体检 + 故障归因（站点坏 / 规则坏）
node src/index.js ai skills            # 看已沉淀的技能（--distill 压缩去重）
```

导入的源会落到 `config/sources.runtime.json`，不会污染手写的 `config/sources.json`。
批量导入默认按「接入点」去重（同站同引擎只留先到的一条），要保留同站多份规则加 `--no-dedupe`；想看完整注册日志加 `--verbose`。

## 浏览器里直接看（`/app/`）

不装壳子也能用：`http://<主机>:7788/app/`，三页签共用同一套源与同一份 token。

| 页签 | 能做什么 | 走哪条接口 |
|---|---|---|
| 阅读 | 搜书 → 详情 → 目录 → 正文；漫画出图、订阅出图文；阅读器可调字号 / 暖色 / 章节目录 / 上一章下一章，发现页可接着上次读 | `/api/v1/search·detail·toc·content` |
| 影视 | 聚合搜片 → 选线路 → 选集播放；`?open=<源id>|<条目id>` 可直达详情 | `/api/v1/search·detail·play`、`/jdd/play` |
| 音乐 | 搜 LX 曲库、直接播放、封面 | LX 同步服务的 `search3 / stream / getCoverArt` |

- 支持深链：`/app/?q=剑来`（搜索）、`/app/#watch`、`/app/#music`（页签）。
- 手机打开是单列卡片 + 底部页签，桌面是左侧源栏 + 网格，一套 HTML 不依赖 CDN。
- 模块自带的网页前端统一从 `/m/<id>/` 出：聚多多 `http://<主机>:7788/m/jdd/`（短剧 / 漫画 / 听书 / 音乐）、LX 网页版 `/m/music/`、多平台音乐 `/m/musicbox/`、hghubx 源清单 `/m/hghubx/`。桥接只在模块声明 `bridgeRoots` 时改写根路径，前端自己拼接的接口片段不动；弹幕这类没有浏览页的服务显示同风格的接口索引页。
- 音乐随包带公开音源，首次启动自动装载；外站 302 直链保留绝对地址，网页播放器只把 lossless 降到 320k，避免浏览器解不了大 FLAC。解析失败时页面会给出提示，不影响阅读与影视。

## 统一接口（`/api/v1`）

响应统一为 `{ code, msg, data }`，`code=0` 表示成功，失败时 `code` 为 `BAD_REQUEST` 这类错误码。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/sources?mediaType=&engine=&group=` | 源清单 |
| POST | `/sources` | 导入：`{payload}` / `{url}` / `{file}` / `{raw,engine}`，默认按接入点去重 |
| PATCH | `/sources/:id` | 启停：`{"enabled":false}`，立即生效并落盘 |
| POST | `/sources/:id/test` | 单源体检：`{keyword}`，返回 failing + cause（站点坏 / 规则坏） |
| DELETE | `/sources/:id` | 卸载 |
| GET | `/home?source=` | 首页（分类 + 推荐 + 筛选） |
| GET | `/category?source=&class=&page=&extend=` | 分类列表 |
| GET | `/search?wd=&source=&mediaType=&page=&limit=` | 不带 `source` = 全源并发聚合 |
| GET | `/detail?source=&id=` | 详情（章节或线路） |
| GET | `/toc?source=&id=` | 仅目录（阅读类） |
| GET | `/content?source=&id=` | 正文 / 图片数组 / 音视频地址 |
| GET | `/play?source=&id=&flag=` | 播放地址（含 parse、headers） |
| GET | `/proxy?source=&url=` | 带源 Referer/Cookie 的回源代理，禁内网 |
| GET | `/health` | 各源调用次数、错误率、平均耗时、熔断状态 |
| GET | `/matrix` | 源 × 能力矩阵 |
| GET | `/engines` | 支持的引擎清单 |
| GET | `/iptv/sources` | 直播上游清单（含频道数/线路数/可用数/最快速度） |
| POST | `/iptv/sources` | 添加上游：`{url, name?}`，同地址重复添加=刷新 |
| PATCH/DELETE | `/iptv/sources/:id` | 启停（`{action:'refresh'}` 可重拉）/ 删除 |
| POST | `/iptv/probe` | 测速：`{ids?, force?, background?, limit?}`，默认只测过期项 |
| GET | `/iptv/probe/status` | 后台测速进度 |
| GET | `/iptv/channels?source=&group=&q=&only=ok` | 合并后的频道表，按实测速度排序 |
| GET | `/iptv/groups` | 分组及计数 |
| GET | `/iptv/preview?source=` | 出口预览（前若干行 txt） |
| GET | `/repo` | 仓库总览：上游、候选、已入库、AI 状态 |
| GET/POST | `/repo/upstreams`、`POST/DELETE /repo/upstreams/:id` | 上游清单增删改查 |
| POST | `/repo/sync` | 同步：`{force,deep,dryRun,keyword,concurrency,background}` |
| GET | `/repo/sync/status` | 后台同步进度与上次报告 |
| GET | `/repo/candidates?status=&imported=&limit=` | 候选池 |
| POST | `/repo/candidates/:fp/import`、`/ignore` | 手动入库 / 忽略 |
| POST | `/repo/probe` | 批量探活 |
| GET | `/ai` | AI 状态（是否接了大模型、技能统计） |
| POST | `/ai/make` | 造源：`{url,searchUrl,name,mediaType,keyword,register,dryRun}` |
| POST | `/ai/fix`、`/ai/diagnose`、`/ai/self-check` | 修源 / 诊断 / 全量体检 |
| GET | `/ai/skills`、`POST /ai/skills/distill` | 技能库查询与压缩 |

聚合搜索会返回每个源的成败与耗时，单源超时/报错不影响其他源：

```bash
curl 'http://127.0.0.1:7788/api/v1/search?wd=测试'
```

```json
{
  "keyword": "测试",
  "total": 13,
  "items": [{ "id": "...", "title": "DR3 搜索结果", "sourceId": "demo-dr3", "sourceName": "示例·drpy3 源" }],
  "sources": [
    { "id": "demo-dr3", "ok": true, "ms": 12, "count": 1 },
    { "id": "slow", "ok": false, "ms": 401, "error": "源 slow search 超时", "count": 0 }
  ]
}
```

## 现成壳子兼容层

| 协议 | 入口 | 用途 |
|---|---|---|
| **T4**（DsPlayer / TVBox / FongMi） | `/t4.json` → `/t4/<token>/<key>` | 动态配置；小说/漫画自动翻译成 `novel://`、`pics://` 伪协议，壳子不改代码就能读；书源没填 `exploreUrl` 时自动合成分类 + 首屏推荐 |
| **CMS 采集** | `/api.php/provide/vod?ac=list\|detail` | 老壳子直接吃；聚合模式下 `vod_id` 形如 `源id::影片id` |
| **代理** | `/proxy?source=&url=` | 图片防盗链、m3u8 转发（支持 Range） |
| **JX 解析** | `/parse/<规则名>?url=` | drpy-node 同语义的播放页解析；`/t4.json` 的 `parses` 自动指向它 |

T4 分发优先级与 drpyS 的 `api.js` 对齐：`play` → `wd` → `ids` → `ac/t` → 首页。

### DSPlayer 怎么接最稳（按 T4 原生来）

DSPlayer 支持好几种配置格式，但它自己的站点协议就是 T4（`type: 4` + 每源一个 T4 端点），
所以**推荐只填一条 `/t4.json`**，不要再套 CMS 聚合或 `spider`：

```
DSPlayer → 设置 → 配置地址：http://<服务地址>:7788/t4.json
```

为什么这条最稳：

- **每源独立 key**：`/t4.json` 里每个源自带 `api: http://…/t4/<key>`，某个源挂了不影响其他源；CMS 聚合模式下所有源挤一个 `vod_id` 前缀，坏一个源整页都脏。
- **播放是一次握手**：T4 的 `?ac=play` 直接回 `{parse, url, header}`。`parse: 0` 壳子拿地址就播，`parse: 1` 才需要嗅探/解析器。聚多多这类「自家 302 端点」的源现在固定回 `parse: 0`，DSPlayer 不再去嗅探一个 302 响应（那就是黑屏）。
- **地址跟着请求走**：详情/播放里的 `127.0.0.1:7788` 会按你访问用的地址改写成 `192.168.x.x:7788`，电视盒子和手机走局域网也能播；以前的缓存里存死了回环地址，换设备就废。
- **弹幕不用接**：DSPlayer 自带弹幕库匹配；本项目的 `/danmu` 是 dandanplay **接口**，不是弹幕文件，硬填进 `danmaku` 字段壳子读不了。要外挂弹幕就让 DSPlayer 用自己的库。

如果只想给某一台设备几个源，可以在配置地址后加筛选：`/t4.json?cat=film`（只要影视）、`/t4.json?quality=all`（排障时看全量；默认只出已测可用的源，未测/失败/停用都不出，`only_working=1` 保留兼容）。

## 目录结构

```
wanyuan/
├── src/
│   ├── kernel/      channel（双出口判定）、supervisor（子进程）、bridge（/m/ 反代）、pack、manifest、module、host
│   ├── modules/     suite（套件）+ builtin/ x64 内置子模块（各带 manifest.json）
│   ├── core/        http（编码/重试/Cookie）、cache、registry、gateway、model、errors
│   ├── adapters/    legado（书/漫/订阅 + 规则引擎 + JS 桥）、drpy（沙箱+规则）、tvbox、python
│   ├── repo/        identity（指纹）、pull（上游拉取）、probe（探活）、manager（仓库编排）
│   ├── ai/          detect（结构识别）、generator（造源）、fixer（修源）、skills（技能库）、provider（可选大模型）
│   └── server/      app（路由/代理）、v1、repo（仓库+AI 路由）、t4、cms、admin（管理台）
├── vendor/          projects/（合并进来的子项目源码）、collections/（源集合）
├── config/          sources.json（手写）、sources.runtime.json（导入落盘）、modules.json / channels.json（模块与出口状态）
├── deploy/          wanyuan.service（systemd 单元）
├── examples/        mock-site.mjs + sources/ 七种示例源
├── scripts/demo.mjs 一键演示
├── test/            测试文件（npm test）
└── docs/            指令书、架构、协议、转换矩阵、API、运维、部署与AI
```

## 已验证

- **模块化**：9 个模块（1 套件 + 8 子模块）全部可列、可启停；`/m/jdd/`、`/m/danmu/`、`/m/music/`、`/m/musicbox/`、`/m/hghubx/` 实测 200；聚多多原前端 iframe、封面与接口无 404，五个子服务 running；模块页「打开」优先跳各自前端（jdd 聚多多、music LX 网页版、hghubx 115 源页），没前端的才显示「接口」；子服务卡片可展开最近 120 行运行日志；hghubx 卡片显示「源 115 条（纯净 37 · 圣人 78）」，可点「重并入」重拉上游清单。停用即停进程、出口 503，启用恢复；`module ls` 退出后无孤儿子进程（pid 收尸 + 退出兜底）。

- **源规模**：`/json/all.json` **190 个站点**（书 159 / 漫画 10 / 订阅 2 / 听书 2 / 影视 CMS 16）；仓库另有 5 个上游、370 个候选。影视那 16 条来自资源导航站 ziyuanzu.com（解它 SvelteKit 的 `__data.json` 拿到 74 个结构化源），测活后 16 个启用：首屏 16/16、详情带线路 16/16、第一集 10 个 m3u8 直链 + 6 个播放页自动标 `parse=1`。两轮 yck 全量同步：第一轮 150 候选入库 53，第二轮翻到 20 页共 400 候选入库 85，去重与探活后只留有内容的。
- **三关实测**（每源都真发请求）：首屏 **160/174**、进详情 **131/174**、正文或看图 **118/174**。分类维度：书 110/160、漫画 6/10、订阅 2/2。
- **四维体检**（分类翻页 / 搜索 / 详情字段）：分类首页 146 条有内容；**翻页真正能翻到新内容的 80 条，56 条第二页与首页相同**——抽样查过，`klmanga.autos` 已 301 跳到 `klmanga.archi` 首页、`ihuaben.com` 书页直接返回「书籍/章节不存在」，都是站点侧；搜索出结果 110 条；详情有封面 129、简介 141、状态 87（源不给状态的已用「共 N 章」兜底）。
- **失败归因不乱修**：23 条「进详情没章节」抽了 3 条实测，详情页不是 404 就是书已下架；14 条「首屏空」多是整站改版或要登录。这些在 `/diag` 里都会直接显示站点返回什么。
- **深度体检**：`/health-report?refresh=1&deep=1` 逐源跑 首屏→分类第1页→第2页→搜索→详情→正文，结果落 `.runtime/health.json`。全量 174 条实测：翻页真正能翻 79、与首页相同 55、二页空 11、无分类 29；搜索有结果 106、零结果 53、源本身没写 searchUrl 15；正文有内容 109、内容为空 9；无封面 28、无简介 14、无状态 63。管理台的「状态」列按这些打徽标，工具条能直接筛「翻页翻不动 / 搜不到东西 / 点进去没正文」。
- 真实链路（经临时公网隧道、手机可直接打开）：红叶书斋 T4 搜索「剑来」4.6s 出 20 条 → 详情 6.7s 出 726 章 → 正文 1.5s 内联 3565 字；管理台 1.2s 打开。
- 真实 Legado 书源（`config/sources.runtime.json` 里的「红叶书斋」，GBK 站点 + `{{Packages.java...getBytes("GBK")}}` 模板）：搜索 20 条 → 详情 341 章 → 正文 2283 字，全链路通过。
- 源仓库实拉 yck2026 上游（书源 8285「文学360」、8287「经典书库」）：文学360 搜索 20 条 → 目录 26 章 → 正文 3304 字；经典书库详情 27 章 → 正文 5762 字（首章冷启动 21s，之后同书章节 172 ms，靠 `java.ajax` 的 URL 缓存）。两个源都是纯 JS 规则源。
- 本地 mock 站：8 类源 × 全链路 + 聚合超时隔离 + T4 + CMS + 代理防护 + HLS 播放列表改写 + java/javax 加密兼容 + 假分页护栏 + 仓库同步 + AI 造源/修源 + 管理台，当前测试套件 33 个文件 / 160 个用例（源码仓库；绿色包从中裁掉了 `test/`）。
- 仓库闭环实测：上游 3 条源 → 去重 1、死链 1、入库 1；二次同步不再重复入库。
- 修源闭环实测：坏规则源诊断到 `search` 失败 → 重建 → 回归通过 → 立刻能搜到 2 条、正文 13 字，无需重启。
- 归因实测：死站源 `ai fix` 直接判 `site` 并拒绝重建（规则保持原样）；站点正常但选择器坏的候选，`repo sync --repair` 会重建并入库（报告里「自动修复 1」）。

## 边界

不内置、不分发任何具体站点源；不破解 DRM / 付费墙；不搬运账号登录态。所有内容来源都取决于你自己导入的源。

**手机上一个源都点不开？** 先在手机浏览器里输日志中那个失败地址：浏览器也打不开 = 网络把这些站拦了（运营商按域名 RST 是常态），项目本身没坏。此时要么在 `.env` 填一条 `WANYUAN_PROXY=http://127.0.0.1:7890`（Node 原生 fetch 不认系统代理，得显式给），要么换网络，要么把服务挪到能出网的机器上跑。详见 [部署文档 2.5](docs/08-部署与运维.md#25-手机上源内容加载不出整片-econnreset)。

## 文档

- [需求与指令书](docs/01-需求与指令书.md)
- [架构设计](docs/02-架构设计.md)
- [统一数据协议](docs/03-统一数据协议.md)
- [源转换矩阵](docs/04-源转换矩阵.md)
- [API 参考](docs/05-API参考.md)
- [运维与扩展](docs/06-运维与扩展.md)
- [源仓库与 AI 助手](docs/07-源仓库与AI助手.md)
- [部署与运维](docs/08-部署与运维.md)
- [模块化合并方案](docs/10-模块化合并方案.md)
- [分类体系](docs/11-分类体系.md)
- [听书源配置](docs/09-听书源配置.md)（为什么听书在壳子里归影视 + 音乐播放器开关 + 三种写源形态）
