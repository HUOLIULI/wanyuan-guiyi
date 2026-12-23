# 多聚三合一与 PikPak 融合审查

日期：2026-12-22　版本：1.2.2　范围：本轮新增的 `duoju`、`pikpak`、融合适配层与相关宿主改动。

## 1. 项目诊断报告

### 1.1 架构概览

万源归一仍是「Node 内核 + apps 声明式托管 + vendor 子项目」三层：

- `src/kernel`：模块宿主、端口分配、桥接、源注册表、成人闸门。
- `src/server`：管理台、T4/TVBox/Legado 出口、各内容网关。
- `apps/builtin/*/app.json`：子服务的唯一接入声明（端口、健康检查、源、入口）。
- `vendor/projects/*`：原项目代码与二进制，不复制业务逻辑到主进程。

本轮把四个上传项目分成两类处理：

| 项目 | 判定 | 处理 |
|---|---|---|
| 多聚短剧 0.1.1 | Go 后端 + 前端，129 条路由 | 只保留前端 |
| 多聚阅听 0.1.0 | Go 后端 + 前端，129 条路由 | 只保留前端 |
| MusicK 0.3.2 | Go 后端 + 前端，146 条路由，严格包含前两者 | 保留唯一后端 + 前端 |
| PikPak T4 | Python 标准库单文件 + `data.json` | 移植为 Node 标准库，独立应用 |

路由实测：129 / 129 / 146，MusicK 是严格超集，因此不再起三个 Go 进程。三套前端仍保留各自交互，按 `/drama/`、`/read/`、`/music/` 挂载，入口页在 `/`。

### 1.2 主要问题清单（按严重程度）

| 级别 | 问题 | 复现 | 处理 |
|---|---|---|---|
| P0 | PikPak 声明 `autostart:false`，但出厂打包只按 `id !== 'adult'` 判启用，首次启动会绕过清单直接拉起成人模块 | 绿色包/插件包首启查看模块状态 | 已修：两个打包脚本读取 `autostart:false` 与 `channel:adult`，写入 `enabled:false` |
| P0 | PikPak 也是 `channel=adult`，旧 `syncChannels` 用 `find(channel==='adult')`，PikPak 会抢到「圣人模块」身份，导致出口被判开 | 只启用 PikPak、不启用 `adult`，访问 `/m/pikpak/` | 已修：只认 `modules.get('adult')`；桥接/WS 增加 `ADULT_CLOSED` 403 |
| P0 | duoju 只有网页和 JSON API，没有 T4 出口 | `/t4.json` 找不到多聚源 | 已修：新增 `src/server/routes/duoju.js`，注册「多聚影院」「多聚剧场」两条源 |
| P1 | 三套前端写死 `location.origin`，且 `rule.js` 浏览器分支裸 `fetch(path)`；挂到 `/m/duoju/` 后请求打回主站根 | 浏览器打开 `/m/duoju/drama/`，网络面板请求 `/api/...` 而非 `/m/duoju/api/...` | 已修：构建期注入 `__WY_ORIGIN__`、替换 `location.origin`、`fetch(BACKEND + path)`，并修正本机 `127.0.0.1` 的 `sameOriginBackend` 误判 |
| P1 | 详情没有分集时伪造「正片」一集，壳子点开必 404 | 对无 `episodes` 的影片取详情 | 已修：没有分集且没有直链时 `vod_play_url` 留空，体检按不可播处理 |
| P1 | PikPak 页面用 `escapeHtml` 未转义单引号，`vod_pic` 可注入 CSS/HTML | `?wd='><script>` / 恶意封面 URL | 已修：补 `'` 转义 |
| P1 | PikPak 页面链接用子服务 `Host` 拼绝对地址，手机被带到 `127.0.0.1:<子端口>` | 通过 `/m/pikpak/` 打开页面，点条目 | 已修：页面只拼同源前缀 `/m/pikpak/...` |
| P1 | duoju 列表缓存无上限，任意搜索词会持续增长 Map | 大量不同 `wd` 请求 | 已修：256 条上限 + 过期清理 |
| P1 | PikPak 详情 `ids` 扫全库；`/go` 只看第一条 URL | 详情/跳转 | 已修：`byId` O(k)；按顺序取第一条合法 `https` PikPak 链接 |
| P2 | 影院上游搜索实测为空 | `?wd=塔尔萨` / `?wd=猫` | 源声明 `searchable:false`，并在 `manifest/module/t4` 三处透传，实测 T4 `searchable=0` |
| P2 | 打包只按 `repo.json` 过滤体检行，模块源（多聚/PikPak）不在其中，首装 T4 会「有源无证据」而不出源 | 解压绿色包首启看 `/t4.json` | 已修：打包保留模块源健康行；首装 `/t4.json` 306 条，含多聚影院/剧场与聚多多长尾；开启成人后 `/t4-adult.json` 3 条，含 PikPak |
| P2 | 三个 Go 项目无顶层 LICENSE，PikPak 无 LICENSE | 分发前检查 | 未修：需作者授权或补许可证 |
| P2 | JDD 的 4 条 T4 源全部是 duoju 剧场子集，而 33 个长尾平台只在网页里 | 源池同时出现聚多多/多聚剧场；长尾平台 T4 不可用 | 已合并：4 条重复子集源摘除；新增一条 `聚多多·长尾` T4 源，只收多聚没有且实测列表/详情/播放都通的橙果、星星、薏米；其余平台保留在 `/m/jdd/` 网页 |

## 2. 优化方案与前后对比

### 2.1 进程与路由去重

| 指标 | 融合前 | 融合后 |
|---|---|---|
| Go 后端进程 | 3 个（短剧/阅听/MusicK） | 1 个（MusicK 超集） |
| Go 源码目录 | 约 10.1 MB | 约 3.5 MB |
| 路由 | 129 + 129 + 146 | 146（取并集） |
| 前端 | 三套各自独立域名 | 三套静态目录 + 一个入口页 |
| 数据目录 | 三套各自 | 一个 `data/modules/duoju` |

这不是把三份后端塞进一个包，而是只保留超集后端，删掉两份重复 Go 代码和两份重复进程。

打包侧另修了一个首装问题：模块源在运行时才由 `app.json` 登记，不在 `repo.json` 里；旧打包只按 `repo.json` 过滤 `health.json`，会把多聚/PikPak 的体检证据丢掉，首装 T4 就不出源。现在两个打包脚本都保留模块源健康行，绿色包首装 T4 实测 306 条（多聚影院/剧场与聚多多长尾在列），成人开启后 `/t4-adult.json` 3 条（PikPak 在列）。

### 2.2 duoju CMS 适配层

`src/server/routes/duoju.js` 把两套 JSON 翻成 CMS：

- 影院：`/api/cinema/home`、`/api/cinema/list`、`/api/cinema/search`、`/api/cinema/detail`。
- 剧场：`/api/theatre/platforms`、`/api/theatre/home`、`/api/theatre/search`、`/api/theatre/detail`。
- 列表分页使用上游 `total/pagecount`，不再把「当前页 20 条」当总数。
- 12 秒缓存，key 包含 `kind/category/page/wd/base`，避免不同主机/端口串 URL。
- 封面和播放地址只放行站内相对路径、`http(s)`、`magnet:`；`javascript:` 等协议直接丢弃。

实测：

| 请求 | 冷启动 | 命中缓存 |
|---|---|---|
| `/t4/<token>/1a803436?ac=list&t=cinema:CHANNEL_USK&pg=1` | 0.799 s | 0.0028–0.010 s |
| 多聚影院列表 | 上游约 1.9 s 的首屏 | 约 3 ms |

缓存命中提升约 80–285 倍，但这是「重复请求」的局部提升，不代表全站 100 倍；冷请求仍受上游接口耗时约束。

### 2.3 PikPak Node 移植

- 去掉 Python 运行时依赖，Node 标准库实现。
- 启动只读本地 `data.json`，不默认联网；`PIKPAK_REFRESH_ON_START=1` 才后台刷新。
- 加载时预计算搜索串、分类计数；`byId` 用 Map，详情 O(k)。
- `/go` 只允许 `https` + `mypikpak.com` 或其子域，避免开放重定向。
- 页面链接改为同源前缀，HTML 全字段转义；缓存损坏自动回退内置数据。

实测：`/health` 4217 条；列表 1.2–1.6 ms；详情 3 条播放链；搜索「琼明」1 条；`/go` 302 到 `mypikpak.com`；`/tvbox` 指向 `/m/pikpak/api.php/provide/vod/`。

### 2.4 代码精简的边界

本轮新增代码约 1.0k 行（适配层 + 补丁脚本 + PikPak 服务 + 测试），没有对 5.3 万行存量 Node 代码做「减少 90%」的重写。原因：

- 90% 削减要求删除大量真实功能分支，无法满足「功能 100% 保留」的硬约束。
- 三套前端约 3.5 MB 资源重复是产品选择（三套不同交互），不是死代码；统一 SPA 才能压缩，但会改变交互，超出本轮安全范围。
- 真正可量化的是后端去重：三进程 → 一进程，三份 Go 源码 → 一份超集，冬季包体不再重复带两份 Go 服务。

## 3. 重构后代码

关键文件：

| 文件 | 作用 |
|---|---|
| `vendor/projects/duoju/` | MusicK 超集后端 + 三套前端 + x64/arm64 二进制 |
| `vendor/projects/duoju/rule.go` | 三套静态目录、入口页、旧 `/rule/` 兼容跳转 |
| `scripts/patch-duoju-web.mjs` | 构建期前缀注入、`location.origin` 替换、`fetch(BACKEND + path)` 修正 |
| `scripts/build-duoju.sh` | x64/arm64 构建，先打补丁再 `gofmt/vet/build` |
| `apps/builtin/duoju/app.json` | duoju 模块声明与两条 T4 源 |
| `src/server/routes/duoju.js` | 影院/剧场 CMS 适配 |
| `vendor/projects/pikpak-t4/server.mjs` | PikPak Node T4 服务 |
| `apps/builtin/pikpak/app.json` | PikPak 应用声明，默认关闭、成人频道 |
| `src/kernel/host.js` | 成人闸门只认 `adult` 模块 |
| `src/kernel/manifest.js` / `module.js` / `src/server/t4.js` | `searchable` 透传 |
| `scripts/build-portable.sh` / `build-plugin.sh` | 模块源健康行保留、默认关闭清单、duoju arm64 分支 |

构建：

```bash
bash scripts/build-duoju.sh          # x64 + arm64
npm run pack:green                   # 完整绿色包
npm run pack:plugin:arm64            # DSPlayer arm64 服务包
```

运行态验证（测试实例 12610，token `wy-...`）：

- `/m/duoju/`、`/drama/`、`/read/`、`/music/` 均 200。
- `/m/duoju/api/cinema/home`、`/m/duoju/web/api/list` 200。
- `/m/pikpak/`、`/m/pikpak/health`、`/api.php/provide/vod/` 200。
- `/t4.json` 中多聚影院 `searchable:0`、多聚剧场 `searchable:1`。
- 成人闸门关闭时 `/m/pikpak/`、`/m/pikpak/health`、`/t4-adult.json` 均 403。

## 4. 功能对照表

| 原功能 | 现状 | 证据 |
|---|---|---|
| 多聚短剧全部路由 | 由 MusicK 超集后端提供 | 146 ⊇ 129；`/m/duoju/drama/` 200 |
| 多聚阅听全部路由 | 由 MusicK 超集后端提供 | 146 ⊇ 129；`/m/duoju/read/` 200 |
| MusicK 全部路由 | 保留 | `/m/duoju/music/` 200；音乐搜索 200 |
| 三套前端 | 保留，按 `/drama/` `/read/` `/music/` | 三个入口页均 200 |
| 旧 MusicK `/rule/` 入口 | 302 到 `/music/` | `rule.go` |
| 影院列表/详情/播放 | CMS 适配 + T4 | 影院列表 200，详情 10 集，播放 200 |
| 剧场列表/详情/播放 | CMS 适配 + T4 | 剧场列表 30 条，详情 61 集，播放 200 |
| 影院搜索 | 上游为空，源关搜索 | T4 `searchable:0` |
| 剧场搜索 | 可用 | `/api/theatre/search` 实测 |
| PikPak 列表 | 保留 | 4217 条，8 类 |
| PikPak 详情 | 保留 | `ids=6358544` 3 条播放链 |
| PikPak 搜索 | 保留 | 多语言标题 + 预计算搜索串 |
| PikPak `/go` | 保留 | 302 到 `mypikpak.com` |
| PikPak `/tvbox` | 保留 | 指向 `/m/pikpak/api.php/provide/vod/` |
| PikPak `/refresh` | 保留，支持 token 保护 | 代码路径 |
| PikPak 默认关闭 | 打包与宿主双重保证 | appOff + 出厂 `enabled:false` |
| 成人闸门 | 关闭时 403 | 闸门测试 |
| `searchable` 字段 | 从清单透传到 T4 | 多聚影院 0 / 剧场 1 |
| 首装 T4 出源 | 绿色包首启即可见多聚影院/剧场 + 聚多多长尾 | `/t4.json` 306 条，含 2 条多聚 + 1 条聚多多 |
| JDD 去重 | 摘掉 4 条重复 T4 子集源，保留网页 33 平台 | 默认 `jdd:true`；`/t4.json` 306 条，含 1 条 `聚多多·长尾`（橙果/星星/薏米 3 类） |
| 成人开启后 PikPak | `/t4-adult.json` 可见 | 3 条，含 `PikPak 网盘资源` |

未完成/不承诺：

- duoju 的小说、听书、音乐仍只有网页/API，没有各自独立的 T4 源；本轮只做了影院/剧场两个视频源。
- PikPak 播放不是直链，不能承诺「点开即播」。
- 三套前端资源仍重复约 3.5 MB，未做统一 SPA。
- JDD 的 4 条重复 T4 子集源已摘除；33 个长尾平台里只把橙果、星星、薏米 3 个「多聚没有 + 实测可播」的 class 聚合成 1 条 `聚多多·长尾` T4 源，其余平台仍在 `/m/jdd/` 网页。musicbox 仍作为主音乐前端的 provider，不是同层重复，未硬删。

## 5. 收益总结

| 指标 | 结果 |
|---|---|
| 测试 | `npm test` 338/338 |
| 语法/规范 | `npm run lint` 275 个文件 |
| 分层 | `npm run arch` 375 条跨层 import / 11 个模块 |
| 前端接线 | `npm run ui` 340 个 id / 301 处引用 / 111 条接口对 183 条路由 |
| duoju 构建 | `go vet` 通过；x64 15 MB、arm64 15 MB |
| 多聚列表缓存 | 冷 0.799 s → 热 0.0028–0.010 s（约 80–285 倍） |
| PikPak 列表 | 1.2–1.6 ms（4217 条） |
| PikPak 详情 | 全库扫描 → `byId` O(k) |
| 首装出源 | 绿色包 `/t4.json` 306 条，多聚影院/剧场与 `聚多多·长尾` 在列；成人开启 `/t4-adult.json` 3 条，PikPak 在列 |
| 修复 Bug | 成人闸门 2 个 P0、T4 缺失 1 个 P0、打包健康行丢失 1 个 P2、前端前缀/伪分集/转义/链接/缓存 6 个 P1/P2 |

## 6. 遗留风险与后续建议

1. **新模块首次出源依赖随包健康行**：本包已把多聚/PikPak 的实测健康行带入，首装 T4 可见；但如果用户自己新增模块源，仍没有自动首屏探活。建议在 `ServiceModule` 启动成功后跑一次轻量 list，把「新源自动体检」做成通用能力，而不是每次靠打包预处理。
2. **许可证**：三个 Go 项目只有 `third_party/openhongguo-fq/LICENSE`，PikPak 无 LICENSE。随绿色包分发前需要作者授权或补许可证；否则建议只保留本地构建，不公开分发二进制。
3. **成人内容合规**：PikPak 只应进 `channel=adult`，不得进纯净出口；默认关闭、需手动开启圣人出口。页面和 T4 都不要在公开文档里放直链。
4. **JDD 长尾 / musicbox 的 provider 定位**：JDD 的 4 条重复 T4 源已摘除；33 个网页平台里只有橙果、星星、薏米通过「列表→详情→播放」实测且不在 duoju 的 13 个平台内，因此只把这 3 个 class 聚合成 1 条 `聚多多·长尾`。剩余平台仍可能随时挂掉，不要为了凑数全量出源。musicbox 是主音乐前端 `/api/v1/music` 的播放链依赖，LX 是曲库，两者不是同层重复；硬删会让搜索/换源/歌词断链。
5. **100 倍与 90% 的诚实结论**：缓存命中可以做到局部 80–285 倍；冷请求受上游 1.9 s 限制，无法 100 倍。代码量削减 90% 与「功能 100% 保留」冲突，本轮只做后端去重与新增代码收敛，没有做全量重写。
6. **duoju 没有 Go 单测**：源包 `tests/` 依赖被删除的 `webassets/rule` 路径，直接保留会必然失败；本轮用 `go vet` + 真实 HTTP 验证替代。建议后续补不依赖嵌入资源的 `httptest` 用例。
7. **PikPak `/refresh` 默认无 token**：未设置 `PIKPAK_REFRESH_TOKEN` 时任何人可触发刷新；它只影响本地缓存，但建议正式环境设置 token。
