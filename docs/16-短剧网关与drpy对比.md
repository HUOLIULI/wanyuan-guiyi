# 短剧网关接入与 drpy-node 能力对照

## 一、五个短剧项目的处置结论

| 项目 | 形态 | 许可证 | 能否内置 | 处置 |
| --- | --- | --- | --- | --- |
| `mariotong/hongguo-multi-tv-openapi` | Go 单文件服务，OpenAPI 3.1.1，可自托管 | Apache-2.0 | 能 | 已接为 `hongguo` 模块，默认只开抖音模式 |
| `DramaAPI/dramaapi` | JS/Python SDK + 远程 SaaS `dramaapi.live` | MIT | 不能 | 仅适合做“用户自备 `X-API-Key`”的可选 provider，当前不内置内容 |
| `dramabosapi/dramabos-api` | README-only SaaS | 未确认 | 不能 | 不接：没有服务端源码，也没有可确认的许可证 |
| `beranalpa/dramabox-asia-api` | 远程 API + VIP 账号托管 | 有 LICENSE 文件 | 不宜 | 不内置：付费解锁、账号托管和版权风险高；最多做可选 key provider |
| `Sansekai/SekaiDrama` | Next.js 16 完整短剧站 | MIT | 不宜 | 不塞进模块：依赖 `api.sansekai.my.id`，体量大；只作为 UI/字段参考或独立 `apps/local` 项目 |

### 为什么选 hongguo

- 五个里唯一能离线自托管、许可证允许随包分发、且有真实可播链路的聚合网关。
- 实测 `douyin`：`feed → detail → POST /v1/play → /v1/media/.../stream.mp4` 全链路可用，媒体支持 Range/206。
- `bili` 详情能出线路，但匿名播放返回 503；`renren` 详情 episodes 为空、播放 501；`hongguo` 需要上游 `HONGGUO_API_KEY`；`tvbox` 需要先加订阅。以上都不登记成默认源，避免壳子里出现“点开就报错”的假源。

## 二、万源里的落地方式

- 模块：`apps/builtin/hongguo/app.json`
  - `bin: hongguo-multi-tv-openapi`，独立进程，端口由内核分配。
  - `MULTI_TV_EXTERNAL_BASE_URL=/m/hongguo`，封面/媒体地址统一落到模块前缀。
  - `MULTI_TV_DISABLE_MODES=youtube,tiktok`，不带签名器和海外代理时不暴露这两个模式。
  - `headers.Authorization` 由模块声明，桥接层注入固定 Bearer；外部仍走万源口令。
- CMS 适配：`src/server/routes/hongguo.js`
  - `/hg/cms?ac=list`：`feed` / `search` → `vod_*`，带频道分类。
  - `/hg/cms?ac=detail&ids=douyin:<id>`：`detail` → `vod_play_from` / `vod_play_url`。
  - `/hg/play`：`POST /v1/play` 拿 `streamUrl`，302 到 `/m/hongguo/v1/media/...`。
- T4：`app.json` 的 `sources` 登记一条 `tvbox-json` 源：
  `http://127.0.0.1:{mainPort}/hg/cms?mode=douyin`。
- 上游更新：`app.json` 的 `repo` 已绑定 GitHub，`autoCheck: true`、`autoApply: false`；管理台可检查、人工确认后更新，不自动覆盖本地适配。

## 三、与 drpy-node 的差距

drpy-node 的强项集中在“单源 JS 运行时 + 源级代理 + 现成工具链”；万源的强项在“多引擎统一 + 模块宿主 + 源仓库治理 + 双出口”。

| 能力 | drpy-node | 万源当前 | 差距/建议 |
| --- | --- | --- | --- |
| 源级反代 | `/proxy/:module/*`，源规则可用 `proxy_rule` 改写页面资源 | 只有 `/proxy?source=&url=` 通用代理 + HLS 改写，没有按源命名的路径和 `proxy_rule` | **P1**：补 `/proxy/<源key>/<path>` 命名空间，并把 drpy 的 `proxy_rule` 接进适配器 |
| 媒体加速 | `/mediaProxy` 支持内存/磁盘 chunk 缓存、线程数、随机 UA、header 透传 | 流式转发 + Range/206，无 chunk 缓存 | **P1**：加可选 chunk 缓存层；先做内存 LRU，磁盘缓存做成开关 |
| VIP/播放解析 | `/parse/:jx`、`/jx` 命名解析规则 | 播放页直链嗅探 `resolvePlayPage`，没有规则注册表 | **P1**：加 `parses` 规则表，T4 的 `parses` 字段已有位置，可直接接 |
| T4 别名/扩展 | `sites-map`、`config/map.txt` 给同一 JS 源生成多条带 `ext` 的 site | 一条源一个 API，T4 输出 `ext:''` | **P2**：支持源级 `aliases[]`（name/ext/group），一条源展开多条 T4 site |
| 订阅过滤 | `docs/sub.md`：include/exclude/rename/group | 订阅只负责定时拉取、导入、去重 | **P2**：在 `SubscriptionManager` 增加规则对象，导入前过滤/改名 |
| 代码加解密/授权码 | `/admin/encoder`、`/decoder`、`/authcoder` | 只做 base64(gzip) 解包，无编码器/授权码工具 | **P2**：管理台补“源脚本打包/解包”，授权码按业务需要再加 |
| HTTP 测试/压测 | `/http`、`/httpTest`、`/req/*` 任意请求与并发测试 | 有体检、探活、诊断、搜索实测，没有任意请求 Playground | **P2**：体检页加“自定义请求”和并发压测，复用现有安全拉取 |
| 猫影视 DS | `/cat/index.html` | 已有 `/cat`、`/cat/all.json`、`/cat/sites`、猫源宿主 | 基本对齐，不列为缺口 |
| 源生态 | 自带大量 `js` / `js_dr2` 源与解析库 | 300+ 源，强调导入、去重、体检、AI 修源/造源 | 路线不同：不追求预置数量，继续做“导入即可用”的治理 |
| AI | `/ai` 只是转发外部 GPT 接口 | 内置 AI 分类、修源、造源，和源仓库闭环 | 万源更强，不列为缺口 |

### 优先级建议

1. **P1：源级反代 + `proxy_rule`**。这是 drpy 源能直接迁过来的关键；没有它，带自定义资源代理的 JS 源只能改规则。
2. **P1：JX 解析规则表**。现在短剧/影视源遇到加密播放页只能靠嗅探，命中率不如 drpy 的命名解析。
3. **P1：媒体 chunk 缓存**。弱网拖动和多人同时看同一部剧时，收益最直接。
4. **P2：T4 别名/ext、订阅过滤、编码器、HTTP 测试**。这些是工具链完整度，不影响主链路。

## 四、当前验证结果

- `npm test`：166/166。
- `npm run lint`：181 个文件通过。
- `npm run arch`：278 条跨层 import，10 个模块清单正常。
- `npm run ui`：264 个 id / 240 处引用 / 81 条接口调用 / 133 条路由。
- 实测：
  - `/m/hongguo/health` 返回 `ok:true`，模式 `tvbox,bili,hongguo,renren,douyin`。
  - `/hg/cms?ac=list&mode=douyin` 返回 8 条，封面走 `/m/hongguo/api/v1/image`，200 JPEG。
  - `/hg/cms?ac=detail&ids=douyin:7690527624610778411` 返回 `全1集`，播放线 `抖音`。
  - `/hg/play` 302 到 `/m/hongguo/v1/media/.../stream.mp4`，Range 请求返回 206。
  - T4 单源 `f16c6147` 列表/详情/播放均可用。
