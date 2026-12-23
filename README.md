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
| 架构 | 464 条跨层 import / 11 个模块 / 0 违规 |
| 引用 | 638 条本地引用 / 0 缺失 |
| 界面 | 336 个 id / 297 处引用 / 111 条接口调用 / 183 条路由 |
| 功能主表 | 190 个功能 / 383 条入口（377 操作 + 6 自动） |
| 可见性 | 58 默认 / 320 需展开 / 5 深链 / 0 不可达 |
| 语法 | 294 个文件 / 2 组分片 |
| 测试 | 393 通过 / 0 失败 |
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
