# API 参考

> 适用版本：**v1.3.2**。接口清单与门禁数字以仓库根目录 `metrics.json` 与本文为准。

所有接口默认监听 `127.0.0.1:7788`；手机通过局域网访问时用 `WANYUAN_HOST=0.0.0.0` 并同时设置 `WANYUAN_TOKEN`。`/api/v1` 统一返回 `{ code, msg, data }`，成功时 `code=0`。

配置了 `server.token` 后，**除首页 `/` 外**所有请求都要带以下三种之一：

| 方式 | 形态 | 用在哪 |
|---|---|---|
| 路径 | `/t4/<token>/<key>`、`/api/<token>/<key>`、`/proxy/<token>/<相对路径>` | 壳子（它会在 api 后拼 query，路径最不容易被拼坏）；播放器丢 query 时的 HLS 分片 |
| query | `?token=<token>` | 手测 |
| query 口令 | `?pwd=<token>` | 照 drpy-node 习惯配置的人/壳子 |

`/t4.json`、`/json/all.json` 生成的站点地址会自动带上 token。

## 1. 源管理

### `GET /api/v1/sources`

| 参数 | 说明 |
|---|---|
| `mediaType` | `novel` / `comic` / `audio` / `video` / `rss` |
| `engine` | `legado` / `drpy3` / `tvbox-json` / … |
| `group` | 分组过滤 |
| `detail=1` 或 `health=1` | 返回适配器描述 + 健康度（触发惰性初始化） |

```bash
curl 'http://127.0.0.1:7788/api/v1/sources?mediaType=video'
```

### `POST /api/v1/sources`

四种载荷，任选其一：

```jsonc
// 1) 直接给解析好的对象（书源数组 / TVBox 配置 / 单条书源）
{ "payload": [{ "bookSourceName": "...", "bookSourceUrl": "..." }], "origin": "manual" }

// 2) 远程地址（.js/.py 源文件、书源 JSON 数组）
{ "url": "https://example.com/spider.py", "engine": "tvbox-py" }

// 3) 本地文件（服务端可访问的路径）
{ "file": "/data/sources/xx.json" }

// 4) 裸内容
{ "raw": "var rule = {...}", "engine": "drpy2", "mediaType": "video" }
```

返回：

```json
{ "count": 1, "skipped": 0, "sources": [{ "id": "legado-xxx-1a2b3c", "name": "…", "engine": "legado", "mediaType": "novel", "t4Key": "1a2b3c4d" }] }
```

批量导入默认按「接入点」去重（同站同引擎只留先到的一条），想去重就传 `"dedupe": false`。
`engine` 可省略：注册表按内容识别（`bookSourceUrl`→legado、`rssUrl`→legado-rss、`export default`/`@header`→drpy3、`var rule=`→drpy2、`def/import`→python、`sites[]`→tvbox）。

### `POST /api/v1/sources/preview`

干跑，不写库。批量导入前先看「它被当成什么」：

```jsonc
{ "payload": [...] }          // 书源数组 / TVBox 配置
{ "urls": ["https://…/a.json", "https://…/b.xml"] }
{ "text": "名称 https://…/a.json\nhttps://…/b.xml" }   // 一行一个，可带名称，# 注释
```

返回每条的名字（带 `[书]/[画]/[听]` 后缀）、引擎、媒体类型、分组、`duplicateOf`（已存在的同接入点源）与 `warn`（风险提示），外加一份 `summary`（按引擎/类型计数、重复数、失败数）。载荷里认不出任何源时返回 400，不静默成功。

**制源输入（V1）**：`urls` 里可以直接贴已知接口形态，preview 会认成 `tvbox-json` 卡片，但不会落盘：

- 裸苹果 CMS 回包：`{ "class": [...], "list": [...] }` 或 `<class>/<list>` XML；
- 单个 TVBox 站点对象：`{ "api": "https://…/api.php/provide/vod", "name": "…", "type": 0 }`；
- TVBox 聚合配置 `{ "sites": [...] }`、Legado 书源、HTML 页面仍走原逻辑。

生成卡多一个 `generated: true`；对应 `entry` 带 `by: "ai"`、`fromUrl`（重定向后的最终地址）、`generatedAt`。接口地址会去掉 `ac/wd/pg/p/t/ids/limit` 等动作参数、保留 `token/key` 等固定参数，`?ac=list` 与不带动作参数按同一接入点判重。只贴 CMS 回包不带接口地址会返回 400，提示补完整 URL。

### `POST /api/v1/sources/batch`

与 `preview` 同样的三种载荷，`"dryRun": true` 只回预览；否则真入库，可用 `"skip": ["<id>"]` 剔除指定条目。

再给一个开关：`"probe": true` 会让每条刚入库的源当场探一次活，返回多一段统计：

```json
{ "count": 19, "duplicated": 3, "probe": { "alive": 16, "weak": 2, "dead": 1, "disabled": 1, "dropped": 0 } }
```

三档判定是刻意留的：`alive` 首屏或搜索有内容；`weak` 站能连上但首页与搜索都没内容（可能反爬或关键词太偏）；`dead` 站不可达或超时。加 `"dropDead": true` 才把 `dead` 从注册表删掉，`weak` 永远保留。`probeTimeout` 默认 8000ms。

AI 生成的源（`generated:true`）如果探活为 `dead`，默认自动停用而不是留在池里假装可用：写入 `{ enabled:false, by:"ai", reason:"probe", at }`，返回的 `probe.disabled` 计数，`sources[]` 对应条目带 `disabled`。普通导入源保持原行为；只有显式 `dropDead:true` 才删除。

不管从哪个入口进来，格式都自动识别，不用先说「这是书源还是影视源」：

| 你手上的东西 | 怎么处理 |
|---|---|
| 阅读（Legado）导出的书源 `.json`（单条或数组） | 逐条识别；`bookSourceType` 决定小说/听书/漫画，没填就看名字里有没有「漫画」 |
| 阅读的订阅源 / 短剧源（`rssUrl`、`sourceUrl`） | 归 `legado-rss`，标签留空、`类型=影视` |
| TVBox 配置 `.json`（`sites[]`） | 一个配置展开成多条；`disabled:1` 跳过 |
| TVBox 配置 `.xml`（`<sites><site/>`） | 同上，解析后走同一套展开 |
| drpy2 / drpy3 的 `.js`、TVBox 的 `.py` | 按源码特征判引擎；Python 源会提示运行环境要求 |
| 一串地址（每行一个） | 逐个拉取后按内容分流；拉到 HTML 索引页会提示改用「源仓库」 |

### `PATCH /api/v1/sources/:id`

启停单个源、改展示名、改分类。`group` 只接受分类字典里的 id（`film / book / audio / comic / live / web / music / adult`），
传别的值直接 400 并把可选项写进 `msg`；传空字符串表示「按媒体类型重新判断」。改动立即生效并落到 `config/sources.runtime.json`。
手写在 `config/sources.json` 里的源只改内存，重启后回到配置文件的值。

```bash
curl -X PATCH 'http://127.0.0.1:7788/api/v1/sources/legado-po文学-ec59c6' \
  -H 'content-type: application/json' -d '{"enabled":false}'
```

```json
{ "code": 0, "msg": "ok", "data": { "id": "legado-po文学-ec59c6", "enabled": false, "group": "book", "groupLabel": "小说·书籍" } }
```

改分类：

```bash
curl -X PATCH 'http://127.0.0.1:7788/api/v1/sources/legado-po文学-ec59c6' \
  -H 'content-type: application/json' -d '{"group":"comic"}'
```

### `POST /api/v1/sources/bulk`

批量改分类 / 批量启停的对外接口。管理台已统一走 `POST /pool/bulk`；这个接口保留给脚本和旧调用方，单条失败不中断整批。

```bash
curl -X POST 'http://127.0.0.1:7788/api/v1/sources/bulk' \
  -H 'content-type: application/json' \
  -d '{"ids":["legado-a-1","legado-b-2"],"patch":{"group":"book"}}'
```

```json
{ "code": 0, "msg": "ok", "data": { "updated": 2, "ids": ["legado-a-1","legado-b-2"], "ok": ["legado-a-1","legado-b-2"], "missing": [], "failed": [], "fields": { "group": "book" } } }
```

字典外的分类整批拒掉（一条都不写）；`missing` 是找不到的 id，`ok`/`failed` 给出逐条结果，单条失败不影响其余条目，单批上限 2000 条。

### `POST /api/v1/sources/:id/test`

单源体检，管理台「测一下」用的就是它。启用 AI 助手时走完整诊断（搜索 → 详情 → 目录 → 正文），返回坏在哪一步以及归因；未启用 AI 时退化为一次搜索。

```bash
curl -X POST 'http://127.0.0.1:7788/api/v1/sources/legado-po文学-ec59c6/test' \
  -H 'content-type: application/json' -d '{"keyword":"剑来"}'
```

```json
{
  "id": "legado-po文学-ec59c6",
  "name": "PO文学",
  "status": "empty",
  "ok": false,
  "stage": "search",
  "ms": 812,
  "count": 0,
  "failing": ["search"],
  "cause": "source",
  "triage": {
    "cause": "source",
    "note": "站点搜索「剑来」能返回结果，是源规则取不到",
    "evidence": [{ "step": "home", "result": "ok", "detail": "首页 200，列表锚点 42" }],
    "failing": ["search"]
  }
}
```

`status`：`alive` / `slow` / `empty`（能连上但搜不到）/ `timeout` / `dead`。
`ok`：顶层布尔结论，与 `health.ok` 同源；只有 `alive` / `slow` 为 `true`。老字段全部保留，新增字段为 additive。
`cause`：`ok`（全通）、`site`（站点本身不可达或搜索页坏了，修源会拒绝重建）、`source`（站点正常但规则失效，可修）、`unknown`（强反爬等，需人工）。

### `DELETE /api/v1/sources/:id`

卸载并清理适配器实例。

## 2. 内容接口

| 接口 | 必填 | 可选 | 说明 |
|---|---|---|---|
| `GET /home` | `source` | — | 分类 + 推荐 + 筛选 |
| `GET /category` | `source`、`class` | `page`、`extend`(JSON) | 分类列表 |
| `GET /search` | `wd` | `source`、`page`、`limit`、`mediaType`、`engine`、`concurrency` | 不带 `source` = 聚合；默认返回 20 条，`limit=0` 返回全部；结果带 `total/count/hasMore/partial/collapsed`，同作品合并后可用 `sources[].id/itemId` 换源 |
| `GET /detail` | `source`、`id` | — | 详情（chapters 或 lines） |
| `GET /toc` | `source`、`id` | — | 只取目录 |
| `GET /content` | `source`、`id` | `index`、`title` | 正文 / 图集 / 音视频 |
| `GET /play` | `source`、`id` | `flag` | 播放地址 |
| `POST /play/fallback` | JSON：`source`、`id`、`title` | `mediaType`、`limit`、`verify` | 当前源失败时按标题跨纯净源找直链；`verify=1` 会真的探字节，返回 `fallback/sourceId/tried` |
| `GET /pool/duplicates` | — | `min`（默认 2）、`off=1` | 语义查重预览：按去除清晰度/版本噪声后的源名分组，只读不删 |
| `POST /pool/bulk` | body | `{keys[], patch}` | 源池批量启停/改分类；一次请求处理整批，返回 `ok[]` 与逐条 `failed[{id,error}]`，单条失败不中断 |
| `POST /pool/merge` | body | `{keep, ids[]}` | 合并同名源：保留主源，其余停用并记 `aliasOf`；旧 id 仍解析到主源 |
| `POST /pool/unmerge` | body | `{id}` | 撤销别名，按合并前快照重设启停 |

阅读链路：

```bash
S=http://127.0.0.1:7788/api/v1
curl "$S/search?source=demo-book&wd=测试"
curl "$S/detail?source=demo-book&id=http%3A%2F%2F127.0.0.1%3A5000%2Fbook%2F1"
curl "$S/content?source=demo-book&id=http%3A%2F%2F127.0.0.1%3A5000%2Fbook%2F1%2F1"
```

影视链路：

```bash
curl "$S/search?source=demo-dr3&wd=测试"
curl "$S/detail?source=demo-dr3&id=300"
curl "$S/play?source=demo-dr3&id=http%3A%2F%2Fcdn%2F1.m3u8&flag=DR3线路"
```

### 聚合搜索响应

```json
{
  "keyword": "测试",
  "page": 1,
  "total": 13,
  "items": [{ "title": "…", "sourceId": "demo-dr3", "sourceName": "示例·drpy3 源" }],
  "sources": [{ "id": "demo-dr3", "ok": true, "ms": 12, "count": 1 }]
}
```

失败源带 `ok:false` 与 `error`，不会让整个请求失败；熔断中的源返回 `SOURCE_COOLDOWN`。

## 3. 运维接口

| 接口 | 说明 |
|---|---|
| `GET /api/v1/health` | `{ok, sources:[...], uptime, memory}`，含每源 `calls/errors/errorRate/avgMs/cooldownSeconds` |
| `GET /api/v1/metrics` | 只读运维总览：版本、运行时长、内存、源数、体检/播放统计、同步状态、模块状态；不含 Key/Token/规则 |
| `GET /api/v1/metrics/history` | 时序指标：`hours`、`limit`；每次读取/定时作业落一行，最多保留 2000 行 |
| `GET /api/v1/audit` | 审计日志：`limit`、`offset`、`action`、`actor`、`result`、`q`、`since`；返回 `total/rows/actions/actors`，记录合并、回滚、策略变更等动作，不含 Key/Token |
| `GET /api/v1/audit.csv` | 按同一组过滤导出 CSV，最多 5000 条；管理台「审计记录 → 导出 CSV」使用此接口 |
| `GET /api/v1/alerts` | 告警配置状态（webhook 脱敏）；`POST /api/v1/alerts/test` 发一条测试告警 |
| `GET/PUT /api/v1/quality/policy` | 播放闸门策略：`{requirePlayForVideo,allowNeedsParse}`，写 `config/sources.json` 的 `quality` |
| `POST /api/v1/health/play-probe` | 播放级深检：`{ids,board:"video"\|"read",limit,concurrency}`；只测基础体检通过的音视频源，返回 `{total,ok,fail,skipped,rows}`，结果写回 health 行，不覆盖基础 `ok` |
| `GET /api/v1/matrix` | 源 × 能力矩阵 |
| `GET /api/v1/engines` | 引擎清单 |
| `DELETE /api/v1/cache?source=` | 清源缓存；不带 `source` 清全部 |

### 3.1 书架备份（跨设备恢复）

| 接口 | 说明 |
|---|---|
| `GET /api/v1/shelf` | 当前服务端书架：`items`、`progress`、`updatedAt`、`stats` |
| `GET /api/v1/shelf/export` | 导出 `{format:"wanyuan-shelf",version:1,exportedAt,items,progress}`，可直接保存为 JSON |
| `POST /api/v1/shelf/import` | 导入备份；`mode:"merge"`（默认，按 `at` 取新）或 `"replace"`；校验 `format`，不匹配返回 400 |

> `/health-report` 顶层额外带 `repairQueue`：按 `toc/content/detail/search/paging/site/env/empty` 把失败源分到下一步动作，最多各 50 条，供 AI 或批处理直接消费。

## 4. 代理

### `GET /proxy?source=&url=`

- 图片：缓冲后返回，`Cache-Control: 86400`
- 音视频（`.m3u8/.mp4/.ts/...` 或 `stream=1`）：流式转发，透传 `Range` / `Content-Range`
- 只允许 `http/https`；内网/回环地址一律 403
- 自动带源的 `Referer`、`UA`、`Cookie`

## 5. T4 协议（DsPlayer / TVBox / FongMi）

同一套数据有三种地址形态，挑一种贴进壳子即可。

> 默认闸门是「有正向体检证据才出源」：`playable / readable / searchable / degraded` 进入默认 T4 / DS 配置，`untested / failed / disabled` 都不进入。排障看全量加 `?quality=all`；刚导入还没体检的源先用这条排障地址验证，再回默认地址。

| 形态 | 地址 | 适合 |
|---|---|---|
| 配置地址 | `/json/all.json`（或 `/t4.json`） | 一次性导入全部源 |
| 单源 | `/api/<key 或 源名>` | 照 drpy-node 的习惯，一个源一条 |
| 单源（旧） | `/t4/<key>` | 早期版本留下的地址，仍然有效 |

### `GET /json/all.json`

与 drpy-node 的配置输出同结构，`type` 固定 `4`（纯 HTTP，不需要插件）：

```json
{
  "sites": [
    { "key": "89321357", "name": "红叶书斋[书]", "类型": "小说", "type": 4,
      "api": "http://host/api/<token>/89321357",
      "searchable": 1, "quickSearch": 1, "filterable": 1, "ext": "" }
  ],
  "parses": [], "flags": [], "spider": "", "rule": ""
}
```

`/json/<key>.json` 只给这一条；`/json/config`、`/json/index` 与 `all` 等价。

### `GET /api/<key>`、`GET /api/<token>/<key>`

单源接口，参数语义与下面的 `/t4/<key>` **完全一致**（同一份实现）。`<key>` 可以是：

- T4 key（8 位十六进制，如 `89321357`）
- 源 id（如 `legado-红叶书斋-4b423f`）
- 源名（如 `红叶书斋`、`红叶书斋[书]`，中文要 URL 编码）

`/api/v1/*` 是管理接口，不会被这个分支吃掉。

### `GET /t4.json`

```json
{
  "spider": "",
  "sites": [
    { "key": "da771c92", "name": "示例·CSS 书源", "type": 4, "api": "http://host/t4/da771c92",
      "searchable": 1, "quickSearch": 0, "filterable": 0, "wanyuanId": "demo-book", "mediaType": "novel" }
  ],
  "parses": [], "lives": [], "wallpaper": "", "flag": ["youku", "..."]
}
```

把 `/t4.json` 填进壳子的配置地址即可；`wanyuanId` / `mediaType` 是非标准字段，标准壳子会忽略。

`/t4.json` 与 `/export/t4.json` 共用以下排序参数（`/export/t4.json` 同样透传）：

| 参数 | 语义 |
|---|---|
| `order=registry`（默认） | 注册表原顺序；与 1.3.0 的默认输出逐条一致 |
| `order=health` | 按既有体检快照排序：可用（`playable / readable / searchable`）→ `degraded` → 其余；同层 `healthScore` 降序，同分按最近延迟升序；缺失/非法延迟排最后，原注册顺序兜底 |

健康排序只读 `/t4.json` 已经加载的体检快照，**不会在请求时触发实时体检**；缓存键包含 `healthStamp` 与 `order`，体检文件更新或参数切换会自然重建。排序是 additive 的：站点条数、字段、`key`/`api` 都不变，只改变 `sites[]` 顺序；`degraded` 仍可用，只是排在健康源之后。未知 `order` 返回 400，不静默降级。

### `GET /t4/<key>`

| 参数 | 语义 |
|---|---|
| 无 | 首页：`{class, filters, list}` |
| `filter=1` | 同上（兼容 T4 的 filter 请求） |
| `ac=list` / `ac=category` / `t=` | 分类列表，`pg` 页码，`ext` 为 base64(JSON) |
| `wd=`、`pg=` | 搜索 |
| `ac=detail` / `ids=` | 详情，返回 `list[0]` 含 `vod_play_from/vod_play_url` |
| `play=<id>`、`flag=` | 播放 / 阅读 / 看图 |

分页口径：`pagecount` 不虚报。搜索类源没有真分页，`pagecount` 就报当前页；某页返回空时会把 `pagecount` 退回到上一页 —— 否则壳子会一直往后翻，用户看到"列表空了但还有下一页"。

阅读类在 `play` 时由网关翻译：

- 小说/文章：`novel://{"title":"第1章","content":"正文…"}`
- 漫画：`pics://http://img1&&http://img2`
- 听书：直接返回音频地址（带 `header`）

## 6. CMS 采集兼容

### `GET /api.php/provide/vod`

| 参数 | 说明 |
|---|---|
| `ac=list` | 分类列表；`source` 为空时聚合所有影视源，`type_id` 形如 `源id::分类id` |
| `ac=detail&t=&pg=` | 分类列表 |
| `ac=detail&ids=` | 详情；聚合模式下 `vod_id` 为 `源id::影片id` |
| `ac=detail&wd=` | 搜索；聚合模式 `vod_id` 同样带源前缀 |
| `source=` | 指定单源，此时 id 不带前缀 |

## 7. 管理台

`GET /` 返回一个无前端依赖的单页控制台，手机上可直接用：

- **源管理**：列表 / 筛选 / 启用开关 / 删除 / 「测一下」（调 `POST /sources/:id/test`）/ T4 链接；
- **导入**：粘贴 JSON、远程地址、本地文件（JSON 自动识别书源数组与 TVBox 配置，非 JSON 的 `.js`/`.py` 按脚本源登记）；
- **源仓库**：上游增删、单上游同步、后台同步与状态轮询、候选池入库/修复/忽略；
- **AI 助手**：造源（`/ai/make`）、批量体检（`/ai/self-check`，可勾选归因）；
- 底部「操作输出」保留每次调用的完整 JSON，排障时不用开控制台。

配置了 `server.token`（或 `WANYUAN_TOKEN`）时，用 `http://host:7788/?token=xxx` 打开；页面会把 token 存进 localStorage 并自动带到后续请求，接口页里的链接也会自动补 token。页面本身不做登录，token 就是唯一凭据。

## 7.1 IPTV 直播源（`/api/v1/iptv` + `/tv/*`）

直播是唯一**不做转换**的源类型：列表本身就是 txt/m3u 文本，播放器直接读。
这一层只做三件事——把多个上游合成一份、逐条测速、按速度排好顺序。

### 管理接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/iptv/sources` | 上游清单：`{id,name,url,enabled,kind,lastSync,checkedAt,error,failCount,nextRetryAt,backoff,history,channels,lines,alive,probed,bestKbps,bestTtfb}`；`checkedAt` 是最近一次确认上游没变的时间；`history` 只留最近 3 次（`changed/unchanged/failed`），`backoff` 为真时表示仍在失败退避窗口 |
| POST | `/iptv/sources` | `{url, name?, kind?}` 添加上游并立即拉取；**同地址重复添加 = 刷新** |
| POST | `/iptv/sources/:id` | `{"enabled":false}` 启停；`{"action":"refresh"}` 重拉列表；支持 ETag/Last-Modified，304 或内容未变返回 `notModified:true` 且不覆盖频道；上游从 ≥20 条骤减到不足 20% 时返回 502 并保留旧表 |
| DELETE | `/iptv/sources/:id` | 删除上游，其频道立即从出口消失 |
| POST | `/iptv/refresh` | 重拉全部启用的上游 |
| POST | `/iptv/probe` | `{ids?, force?, background?, limit?, concurrency?}` 测速；默认只测超过 6 小时或没测过的 |
| GET | `/iptv/probe/status` | 后台测速进度：`{running,total,done,ok,dead,startedAt}` |
| GET | `/iptv/channels` | 合并后的频道表，`source`/`group`/`q`/`only=ok` 可筛；`hidden=1` 连同已隐藏频道一起返回；每条带 `key`/`lines[].probe`/`fastest`/`manual`（是否手动排序）/`tvgId`/`catchup:{type,days,playable}` |
| POST | `/iptv/channels` | 频道编排：单条 `{key,name?,group?,logo?,order?,hidden?}`，`{key,action:"reset"}` 清覆盖；批量 `{keys:[...],group?/logo?/hidden?}` 或 `{keys,action:"top"|"untop"|"reset"}`。批量不改名、不接 `order`，先校验全部 key 再一次性写入；`top` 会把未选中的旧置顶整体顺延，返回 `reordered`。只改展示层，不碰上游 `items` |
| POST | `/iptv/channels/catchup` | 按节目起止构造回看地址：`{key,start,end}`（毫秒时间戳），成功 `{key,name,start,end,days,url}`；无 catchup 声明、模板含 `${offset}` 等不支持变量、超出声明天数或 URL 构造失败返回 400 与后端原话 |
| POST | `/iptv/channels/order` | 手动排序：`{key,beforeKey}` 把频道插到 `beforeKey` 前（`beforeKey` 为空表示末尾）；`{action:"auto"}` 清除全部手动顺序。置顶频道固定最前，不能拖拽也不能作为目标；返回 `{action:"move",moved,from,to,updated}` 或 `{action:"auto",cleared}` |
| GET | `/iptv/groups` | 分组及计数 |
| GET | `/iptv/preview` | 出口前若干行预览 |

管理台的频道行「预览」不新增业务接口：它把 `fastest.url` 拼成 `/proxy?url=<encodeURIComponent(url)>&token=<token>`，由既有代理改写 HLS 清单里的相对分片；播放器脚本固定从 `/admin/hls.min.js` 同源加载（免 token 静态资源，CSP 走页面 nonce）。

### 节目单与 EPG

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/iptv/epg` | 节目单源列表与合计：每源带 `priority`（数组顺序即优先级）、`channels`、`programmes`、`checkedAt`、`ageHours`、`stale`、`failCount`、`nextRetryAt`、`backoff`、`history`；顶层带 `enabled`/`stale`/`channels`/`programmes` |
| POST | `/iptv/epg` | 导入 XMLTV：`{url,name?}`；只接受 http(s)，内网地址被 SSRF 拦截；同一 URL 重复导入等于刷新 |
| POST | `/iptv/epg/:id` | `{action:"refresh"}` 重拉，支持 ETag/Last-Modified，304 或内容未变返回 `notModified:true` 且不重解析；`{enabled:true/false}` 启停；`{action:"up"\|"down"}` 调整优先级，返回 `{id,moved,from,to,sources}` |
| DELETE | `/iptv/epg/:id` | 删除源与缓存，频道上的节目单立即消失 |
| GET | `/iptv/epg/guide` | `name` / `epgId` / `tvgId` 至少一个；返回 `channelId`/`channelName`/`sourceId`/`sourceName`/`candidates`/`programmes`/`now`/`next`/`total` |

刷新口径：`checkedAt` 记录最近一次确认上游没变的时间，`stale` 与「N 小时前」都按它算；304 不会把旧节目数据伪装成刚更新。连续失败按 12h→24h→48h→72h 写 `nextRetryAt`，自动作业跳过 `backoff=true` 的源并报「退避 N」；手动刷新不受限制，成功即清零。

优先级口径：手工 `epgId` 最优先，其次 M3U 的 `tvg-id`，最后按台名归一匹配；同一频道只用「排在最前、且真有节目」的一个源，不在多源间拼接节目表。前面的源没有这个台、或缓存超过 48 小时过期时，才回退后面的新鲜源；全部过期才用旧数据。

### 播放器出口

| 路径 | 内容 |
|---|---|
| `/tv/all.txt` | 全部频道，DIYP / TVBox 口径（`分组,#genre#` + `频道名,地址`） |
| `/tv/all.m3u` | 全部频道，Kodi / PotPlayer 口径（`#EXTM3U` + `#EXTINF` + `tvg-logo`）；源里有的 `tvg-id`/`catchup`/`catchup-days`/`catchup-source` 原样写回 |
| `/tv/<源id>.txt` / `.m3u` | 单个上游 |
| `/tv/` | 自带样式的目录页：两个总入口 + 每个上游的频道/线路/可用/速度 |

- 默认**组内按实测速度降序**（快的在前）；加 `?order=name` 回到上游列表的原始台序。
- 同一条频道有多条线路时会连着写多行同名，播放器会把它们当同一频道的多线路，取第一条（最快的）。
- `/tv/*` 不需要 token：播放器拉列表时不带 token，加了反而谁都填不进去。

### 测速口径

- 只看播放列表不够：列表 TTFB 20ms 而分片 404 的源满大街。HLS 会再取一层——列表里第一个真实分片（`#EXT-X-MAP` 的 URI 也算），用它的字节数算真实码率，TTFB 取两跳相加。
- **不发 `Range`**：部分服务器对列表回 206 只吐几百字节，拿到的是残列表，按它拼的分片地址全 404。改成读到 256KB 就掐断。
- 分片不通 = `ok:false`，不是「能用但慢」。这类源点了必黑屏，不能算可用。
- 排序三档：**已测通 > 没测过（保持原序）> 测过但不通**，同档内码率降序、再 TTFB 升序。没测过的不许和失败的一起沉底。
- 探针结果按 url 存，TTL 6 小时；删源时同步清理。

### 挂进壳子

`/t4.json` 与 `/json/all.json` 都会输出：

```json
"lives": [{ "name": "万源归一", "type": 0, "url": "http://host:7788/tv/all.txt", "playerType": 1 }]
```

`type=0` 是 txt 口径，`playerType=1` 表示播放器直连（不经网关代理——直播流过网关会一直占着连接，还多一跳）。

## 8. 源仓库（`/api/v1/repo`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/repo` | 总览：上游清单、候选数、已入库数、AI 状态 |
| GET | `/repo/upstreams` | 上游清单 |
| POST | `/repo/upstreams` | 新增：`{url,name,kind,enabled}` |
| POST | `/repo/upstreams/:id` | 修改（改名、启停、换地址） |
| DELETE | `/repo/upstreams/:id?removeSources=1` | 删除，可顺带卸载其入库的源 |
| POST | `/repo/sync` | 同步：`{id,force,deep,dryRun,keyword,concurrency,repair,background}`；`repair:true` 时对「站点好的坏源」自动修复；`background:true` 立即返回 `{started}` |
| GET | `/repo/sync/status` | `{syncing,lastReport}`；后台同步完成前 `lastReport` 可能为 `null` |
| POST | `/repo/sync/diff` | 同步预览：参数同 `/repo/sync`，强制 `dryRun`、不导入；返回 `diff:{new,changed,wouldImport,unchanged}` |
| POST | `/repo/sync/rollback` | 回滚同步：`{at?}`；不传 at 回滚最近一次，传 at 回滚到指定版本，并摘掉目标之后新增的源 |
| POST | `/repo/sync`（staging） | 暂存模式：`{staging:true}` 只探活落 `config/repo-staging.json`，不直接入库 |
| GET | `/repo/staging` | 当前暂存批次：`{id,at,total,wantImport,rows}` |
| POST | `/repo/staging/apply` | 勾选入库：`{fps?}`；不传 fps 入全部可入库条目 |
| POST | `/repo/staging/discard` | 丢弃整批暂存，不动候选和已入库源 |
| GET | `/repo/journal` | 最近一次同步留痕：新增源 id、前后候选数、历史 10 条 |
| GET | `/repo/candidates` | 候选池：`?status=dead&imported=0&upstream=&cause=site&limit=`；不返回完整规则，避免响应过大 |
| POST | `/repo/candidates/:fp/import` | 手动入库（`status` 非 alive/slow 会拒绝） |
| POST | `/repo/candidates/:fp/repair` | 修候选：`{keyword,dryRun}`；站点侧故障返回 `cause=site` 且不入库 |
| POST | `/repo/candidates/:fp/ignore` | 忽略候选 |
| POST | `/repo/probe` | 已注册源批量探活：`{deep,keyword,concurrency}` |

```bash
curl -X POST 'http://127.0.0.1:7788/api/v1/repo/upstreams' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/sources.json","name":"我的上游"}'

curl -X POST 'http://127.0.0.1:7788/api/v1/repo/sync' \
  -H 'Content-Type: application/json' -d '{"deep":false,"keyword":"测试"}'
```

同步返回体：

```jsonc
{
  "pulled": 3, "duplicated": 1, "dead": 1, "imported": 1, "failed": 0, "ms": 330,
  "items": [{ "name": "Mock 自检源", "engine": "legado", "status": "alive", "imported": true, "sourceId": "legado-mock-自检源-259358" }],
  "upstreams": [{ "id": "up-626a08ec", "ok": true, "pulled": 3, "imported": 1 }]
}
```

## 9. AI 助手（`/api/v1/ai`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/ai` | 是否接了大模型、技能统计；`skills.builtin` 为内置技能统计，`builtinSkills` 为摘要列表；Key 只回显 `hasKey` 与末四位 |
| GET | `/ai/builtin-skills` | 内置技能列表：`{items:[{id,name,title,version,refs,refsCount,chars,guideChars,sha1,preview}]}` |
| GET | `/ai/builtin-skills/:id` | 内置技能详情：`{item:{...元数据,content,guide,refs}}`；`content` 为 SKILL.md 全文，`guide` 为运行提示 |
| PUT | `/ai/config` | 保存模型配置：`{baseUrl,model,apiKey}`；`apiKey` 省略或空表示保留原值，保存后立即生效 |
| POST | `/ai/test` | 测试连接：同样字段；只发一条最小 JSON 请求，不落盘 |

`GET /ai` 的 `llm.keySource` 为 `config` / `env` / `none`，用于区分 Key 来自本机配置还是环境变量。`/ai/test` 返回 `{ok,ms,error,message}`，失败时 `error` 会带 HTTP 状态或底层错误码（如 `ECONNREFUSED`）。`baseUrl` 必须带主机名；误填到 `/chat/completions` 会返回 400 并提示只填到 `/v1`。`apiKey` 可带 `Bearer ` 前缀，服务端会去掉。保存时配置文件按 `0600` 落盘；`apiKey` 省略或空字符串表示保留原值。
| POST | `/ai/make` | 造源：`{url,searchUrl,name,mediaType,keyword,register,dryRun,engine}`；`engine` 为 `drpy3`（JS）/ `json-rule`（JSON）/ `python`（BaseSpider），三者都从 T4 出口对外；都真实跑 search→detail，JS / Python 再验 play 后才入库；`legado` 仍兼容 |
| POST | `/ai/fix` | 修源：`{id,keyword,dryRun}`；返回 `cause`（`site` 表示站点侧故障、未重建）+ `triage.evidence` |
| POST | `/ai/diagnose` | 只诊断不修：`{id,keyword}`；返回 `failing` + `cause` + `triage` |
| POST | `/ai/self-check` | 全量体检：`{mediaType,engine,keyword,triage,concurrency}`；`triage:true` 附 `cause/note`，默认并发 4 |
| GET | `/ai/skills` | 技能库：`?kind=&host=&limit=` |
| POST | `/ai/skills/distill` | 压缩去重 |

`cause` 取值：`ok`（源可用）、`source`（站点正常、规则失效，已/可重建）、`site`（站点侧故障，只报告）、`unknown`（证据不足，保守不动）。

```bash
# 造源但不入库，先看规则
curl -X POST 'http://127.0.0.1:7788/api/v1/ai/make' \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/","keyword":"测试","register":false}'
```

返回体要点：`ok`（自检是否通过）、`source`（生成的 bookSource）、`report.verify.steps`（search/detail/toc/content 各步数量）、`entry.id`（入库后）。

修源返回体：

```jsonc
{
  "ok": true, "changed": true, "usedAI": false,
  "before": { "status": "empty", "failing": ["search"] },
  "after": { "ok": true, "steps": { "search": 2, "detail": 2, "toc": 2, "content": 13 } },
  "patch": { "ruleSearch": { "bookList": "@css:table.grid tr" } }
}
```


## 10. 源修复（`/api/v1/sources/:id/...`）

修源分两级，前端「修复」按钮按这个顺序走，命令行/脚本也可以直接调：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/sources/:id/repair-toc` | 确定性修目录：抓详情页 → 试常见容器 → 抓首章正文验真 → 写回 → 复核章数；复核不过**自动回滚**。`{dryRun:true}` 只探测 |
| POST | `/sources/:id/rules` | 直接改规则并立即回测：`{"rules":{"ruleToc.chapterList":"dl dd a"}}`，值为 `null` 表示删字段 |
| POST | `/sources/:id/rollback` | 回滚上一次修复：优先还原 `config/repairs/<id>.json` 整份快照，其次还原 `repaired.backup` 里的字段 |

`repair-toc` 返回体：

```jsonc
{
  "ok": true,
  "selector": "a[href*=".html"]",
  "chapters": 6909,          // 写回后用真实 detail 复核出来的章数
  "contentChars": 1832,      // 验真时抓到的首章正文字数
  "candidates": [{ "selector": "#list dd a", "count": 6909, "named": 6909 }],
  "applied": ["ruleToc.chapterList", "ruleToc.chapterName", "ruleToc.chapterUrl"]
}
```

失败时 `ok:false` + `reason`；写过又没过会带 `rolledBack:true`。`repair-toc` 只对 `engine=legado` 的源生效——其它引擎的目录不在 HTML 里，靠试选择器没有意义。

`/sources/:id/rules` 与 `/ai/fix` 的分工：前者是「我知道要改哪个字段」，后者是「让模型看着诊断结果给出补丁」。两者都会在返回体里带 `steps`（home/search/category/paging/detail/content 真实结果），改没改好看 `steps`，不看返回的 `ok`。

## 11. 计费与限流

没有内置限流中间件。要限流请在前面挂 Nginx/CDN；单源侧已有 `concurrentRate`（Legado 源自带）与熔断保护。

## 12. 应用内自更新与音乐音源（`/api/v1/system/update`、`/api/v1/music/sources`）

两个接口组都需要管理台 token。完整流程与安全边界见 [19-应用内更新与星澜音源](19-应用内更新与星澜音源.md)。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/system/update` | 当前版本、安装形态、最新 Release、任务进度、开关、最近结果 |
| POST | `/system/update/check` | 检查固定仓库 `HUOLIULI/wanyuan-guiyi` 的 latest Release |
| POST | `/system/update/apply` | 下载并校验当前形态的包，交给独立进程替换；返回 `{accepted,job}` |
| PATCH | `/system/update/options` | `{autoCheck,autoApply}`，两个都是布尔值 |
| GET | `/system/update/log?lines=120` | 最近更新日志，`lines` 限制 20–400 |
| GET | `/music/sources` | 随包音源列表：版本、平台、启停、上游状态、备份 |
| POST | `/music/sources/check` | `{id}` 可选；不带 id 检查全部有上游的音源 |
| POST | `/music/sources/:id/update` | 下载上游资产，校验 SHA256/大小/LX 语法后原子替换 |
| POST | `/music/sources/:id/rollback` | 回滚到该音源最近一次备份 |
| PATCH | `/music/sources/:id` | `{enabled:boolean}`，只改启停，不改文件 |

`GET /system/update` 返回体要点：

```jsonc
{
  "currentVersion": "1.1.0",
  "flavor": "green",
  "updateAvailable": true,
  "latest": { "version": "1.1.1", "assetName": "wanyuan-1.1.1-green.zip", "digest": "sha256:…" },
  "job": {
    "phase": "downloading",
    "progress": 42,
    "message": "正在通过 gh-proxy.com 下载 48.0 MB / 109.9 MB",
    "accelerator": "gh-proxy.com",
    "probe": [
      { "line": "gh-proxy.com", "ms": 820, "kbps": 640, "error": "" },
      { "line": "GitHub 直连", "ms": 1600, "kbps": 328, "error": "" }
    ]
  }
}
```

下载前会先用 512 KB Range 请求给内置线路测速，`job.accelerator` 是实际选中的线路，`job.probe` 是各线路的测速结果；失败会自动换下一条。

`job.phase`：`idle / checking / downloading / verifying / extracting / ready / restarting / done / error`。`ready` 表示已下载校验完成、但当前运行方式没有自动重启入口；`restarting` 表示已交给独立替换进程。

## 13. 音乐 MV（`/api/v1/music/mv`）

MV 是聚合源，不是单一 iTunes 试看：

1. **网易云完整 MV**：`/api/cloudsearch/pc?type=1004` 搜索，`/api/mv/detail?id=` 取 240/480/720/1080 的完整 MP4。
2. **B站完整 MV**：搜索 HTML 卡片，`/x/web-interface/view` 取 `cid`，`/x/player/playurl?qn=80&fnval=1` 取完整 MP4；匿名权限下可能是 360P，登录态才稳定 720P/1080P。
3. **iTunes 官方试看**：只有前两个源没有结果时兜底，约 30 秒，`preview=true`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/music/mv/search?q=&limit=&country=` | 按歌手/歌名搜 MV；`limit` 默认 24，最大 50；三源并行，完整源优先 |
| GET | `/music/mv/feed?limit=&country=` | 首屏 feed，多组种子并行后轮转去重 |
| GET | `/music/mv/play?id=&quality=` | 现取现用完整播放地址；`id` 为 `netease-<id>` 或 `bili-<BV>` |

返回体（完整源）：

```jsonc
{
  "code": 0,
  "data": {
    "query": "周杰伦",
    "songs": [{
      "id": "bili-BV1PK4y1b7dt",
      "title": "Mojito",
      "artist": "周杰伦",
      "cover": "https://i0.hdslb.com/...jpg",
      "duration": 189,
      "pageUrl": "https://www.bilibili.com/video/BV1PK4y1b7dt/",
      "source": "B站",
      "kind": "mv",
      "mode": "play",
      "playId": "BV1PK4y1b7dt",
      "full": true,
      "preview": false,
      "quality": "720P"
    }],
    "sources": { "netease": 7, "bilibili": 9, "itunes": 0 }
  }
}
```

播放时前端先调 `/music/mv/play` 取 `url`，再套本机代理：

```text
/proxy?url=<encodeURIComponent(url)>&token=<token>
```

代理按目标域名补防盗链头：B站补 `User-Agent` + `Referer: https://www.bilibili.com/`，网易云补 `Referer`；两者都支持 `Range`。实测 `bytes=0-1023` 均返回 `206 Partial Content`：

- 网易云《Lover》1080P：`content-range: bytes 0-1023/106599001`
- B站《稻香》720P：`content-range: bytes 0-1023/35355325`

`full=false / preview=true` 才是 iTunes 官方试看。B站条目是公开投稿，不能保证每条都是版权方官方账号；前端只标「完整」，不标「官方」。

## 14. 自动化与模块（`/api/v1/automation`、`/api/v1/modules`、`/api/v1/patrol`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/automation` | `summary` + `jobs`，并返回 `quarantined[]`（`id/name/enabled/at/reason`）：被自动隔离作业停用的源清单，放行前用它展示“会放行哪几条” |
| POST | `/automation/restore` | 放行 `quarantined && enabled=false` 的源，清隔离标记与连续失败计数；人工停用的源不动 |
| GET | `/modules` | 模块树 + `trash[]`（`id/name/trash/dir/origin/uninstalledAt`）：卸载时移入回收站、仍可重装的包 |
| POST | `/modules/install` | 从回收站重装：`{id}`；也支持 `{path}` 从目录安装。重装后自动启用，源包需再走 `import-pack` |
| POST | `/patrol/once` | `{dryRun:true}` 作为 Patrol 原生参数传给 `runOnce`，**不停用、不清巡检名单、不清连败、不自愈、不删除任何源**；管理台按钮为「试跑巡检（不改源）」。省略或 `false` 才按规则执行 |

`GET /automation` 的 `quarantined` 包含仍带 `quarantined` 标记的条目（含手动启用后残留的旧标记），`enabled` 区分是否仍处于停用状态；放行按钮只处理 `enabled=false` 的条目。

## 15. HLS 代理三模式契约（`/tv/hls.m3u8`）

`GET /tv/hls.m3u8?u=<上游 m3u8>&m=direct|rewrite|full&cache=1|0&e=&s=`

| 模式 | 改写范围 | 带宽 | 分片缓存 | 典型用途 |
|---|---|---|---|---|
| `direct` | 全部 URI 给上游绝对地址，不生成任何代理地址 | 不占服务带宽 | 不生效 | 上游无防盗链、客户端能直连 |
| `rewrite`（默认） | **只**把子播放列表改写成本机代理（`m=rewrite`）；分片 / KEY / MAP / 字幕给绝对地址 | 只过清单 | 不生效 | 多级 m3u8 需要继续改写，又不希望回源分片 |
| `full` | 清单里 **所有** URI 都改写成本机代理（`m=full`） | 全部分片回源 | **仅此模式生效**（`cache=1` / `segmentCache`） | 上游有防盗链/跨域限制，必须由服务端代取 |

契约由 `test/hls-contract.test.js` 守护（改语义即 test 红）。响应头：

- `x-wanyuan-hls-mode`：本次实际生效的模式（请求 `m=` 优先，否则用 `GET/POST /api/v1/iptv/proxy` 的全局 `mode`）
- `x-wanyuan-hls-cache`：`HIT` / `MISS`，只在 `full` 且开启缓存时可能 `HIT`
- 这两个头由 `src/server/iptv.js` 产出、`src/server/app.js` 的 `/tv` 分支透传（此前被丢弃，V49 修）

签名与安全：配置了 `proxySecret` 时，改写出的地址带 `e`（过期秒）与 `s`（HMAC）；非白名单扩展名、私网地址（除显式 `allowPrivate`）、非法协议一律 403，错误消息带 `[host=… reason=…]`。

## 16. CORS 策略（`server.cors` / `cors`）

| 配置值 | 行为 |
|---|---|
| 省略 / `"*"` | 默认。所有响应带 `Access-Control-Allow-Origin: *`，保持 DSPlayer/TVBox/网页播放器既有一致行为 |
| `["https://a.example", "http://127.0.0.1:7788"]` | 命中白名单才回显该来源并加 `Vary: Origin`；未命中不下发 ACAO（浏览器按同源拦）。不回 `Allow-Credentials` |
| `false` / `"off"` | 完全不下发 CORS 头（只保留预检方法表），供纯同源/反代统一加头场景 |

实现：`src/server/http.js` 的 `normalizeCorsPolicy / configureCors / corsHeaders`；装配在 `src/server/app.js:74`（`server.cors` 优先，回退顶层 `cors`）。测试 `test/cors-policy.test.js`。

## 17. 刷新失败的 4xx 退避策略（订阅 / IPTV / EPG 共用）

| 状态 | 分类 | 连续失败计数 | 下次重试 |
|---|---|---|---|
| `404` / `410` | `gone` | **不计** | 不设退避（按 12h 轮次再试一次即可），历史标 `result:"gone"` |
| `401` / `403` / `429` | `transient` | 计 | **30 分钟短退避**（`SHORT_RETRY_MS`），不升级到 72h |
| 其它 `4xx`（400/405/422…） | `blocked` | **不计** | 不设退避，等配置修正 |
| `5xx` / 网络类（状态 0） | 服务故障 | 计 | 12h → 24h → 48h → 72h 封顶 |

4xx 一律**不发**订阅失败告警（`src/core/alerts.js:147` 按 `httpStatus` 拦成 `reason:"client-error"`）。实现：`src/core/refresh-history.js` 的 `clientStatusKind / noteRefresh`；测试 `test/refresh-backoff-4xx.test.js`。
