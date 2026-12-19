# 添加一个 Node 项目（v2.3）

目标：**不为每个项目写适配代码**。项目还是原来的项目、原来的启动方式，万源归一负责端口、进程、健康检查、反代和启停。

## 一、放进哪个目录

```text
wanyuan/
├─ apps/
│  ├─ builtin/          # 随包项目：jdd / danmu / music / musicbox / hongguo，各有 app.json
│  └─ local/            # 你自己的项目，一个项目一个目录
│     ├─ README.md
│     └─ my-app/
│        ├─ package.json
│        ├─ app.json     # 可选
│        └─ server.js
└─ vendor/projects/     # 内置项目的原包（只读，不建议改）
```

`apps/local/<目录名>` 就是模块边界。目录名会转成模块 id：小写，非字母数字转 `-`，首字母不是字母就加 `app-`。

## 二、能不能被自动识别

满足任意一条即可：

- 有 `app.json`
- 有 `package.json`，且 `main` 或 `scripts.start` 能解析出 `node <入口>`
- 直接有 `index.js` **不算**，必须有 `package.json` 或 `app.json`（避免把素材目录误认成项目）

`npm start` 支持这种形式：

```json
{ "scripts": { "start": "cross-env NODE_ENV=production node server.js --foo" } }
```

解析结果：入口 `server.js`，参数 `["--foo"]`。

## 三、装依赖

总服务不会替子项目 `npm install`。复制进来的项目先执行：

```bash
cd apps/local/my-app
npm install --omit=dev
```

`package.json` 里声明了 `requireDeps` 的，也可以先不装，模块页会显示「缺依赖」，点启用会告诉你缺哪个。

## 四、注册与启停

### 管理台

**模块 → 扫描新项目** → 列表出现新模块（默认停用）→ **启用**。

### 命令行

```bash
node src/index.js module ls
node src/index.js module enable my-app
node src/index.js module disable my-app
node src/index.js module logs my-app
```

### 重启

重启主服务也会重新扫描全部加载根；扫描是幂等的，不会重复注册。

## 五、端口与地址

- 子项目只监听 `127.0.0.1:<随机端口>`，不对外。
- 对外固定：
  - `/m/<id>/`：带 HTML/JS 路径改写，推荐给自带前端的项目
  - `/__<id>/`：原样反代
- 内核注入 `PORT`、`HOST=127.0.0.1`、`WY_APP_PORT`；同时用 `--require listen-shim.cjs` 劫持第一次 `server.listen()`，连 `listen(3000, '0.0.0.0')` 这种写死的也会被改到分配端口。
- 只改第一次监听。cluster、多进程、项目内部第二个监听端口不在收口范围。

## 六、app.json 字段

最短可用：

```json
{
  "name": "我的项目",
  "entry": "server.js",
  "healthPath": "/"
}
```

完整示例：

```json
{
  "id": "my-app",
  "name": "我的项目",
  "desc": "一句话说明",
  "dir": ".",
  "entry": "server.js",
  "args": ["--port", "{port}"],
  "env": { "DATA_DIR": "{dataDir}" },
  "healthPath": "/health",
  "startMs": 30000,
  "autostart": false,
  "webEntry": "/",
  "bridgeRewrite": true,
  "bridgeRoots": ["static", "api", "media"],
  "rewriteUrls": true,
  "infoRoot": true,
  "tags": ["工具"],
  "outlets": [{ "label": "网页版", "path": "/m/my-app/", "desc": "自带前端" }],
  "apiIndex": [{ "path": "/api/status", "desc": "状态" }],
  "requireDeps": ["node_modules/express"],
  "sourceExport": { "path": "/config", "timeout": 20000 },
  "shim": true
}
```

占位符：

| 占位符 | 值 |
|---|---|
| `{port}` | 内核分配的随机回环端口 |
| `{dataDir}` | `data/modules/<id>` |
| `{mainPort}` | 总服务端口（默认 7788） |

`sourceExport` 用于「子服务自己会吐 TVBox/T4 配置」的项目（影视网关就是这种）：启动成功后内核拉一次 `path`，把里面的站点 api 改写到 `/m/<id>/...`，按 `channel` 分纯净/成人入库；停用/卸载时按模块摘源，不残留。

## 七、自带前端的项目

1. `webEntry` 写前端入口（如 `/` 或 `/index.html`）。
2. `bridgeRewrite: true`，让 HTML/JS 里的 `/static/...`、`/api/...` 走 `/m/<id>/` 前缀。
3. 用 `bridgeRoots` 声明「哪些一级路径是站点根路径」。不写就会改写所有以 `/` 开头的字符串，容易把前端自己拼接的接口片段（如 `"/feed"`）也加上前缀，出现 `/m/x/web/api/m/x/feed` 这种双前缀。写了白名单后，只有 `/static/...`、`/api/...` 这类根路径会被改写。
4. 接口 JSON 里如果返回 `/media?url=...` 这种根路径给浏览器加载，再开 `rewriteUrls: true`，让 JSON 文本也按同一份 `bridgeRoots` 改写；只替换回环地址、不缓冲视频流。
5. 前端如果是 SPA、使用 history 路由，确保项目自己能把未知路径回落到 index.html；否则刷新子路由会 404。
6. 前端请求 WebSocket 时，路径同样要带 `/m/<id>/`；内核反代会转发 Upgrade。

`bridgeRoots` 只影响绝对路径改写，不影响相对路径；项目里 `./app.js`、`../style.css` 由 `<base href="/m/<id>/">` 兜住。

## 八、平台限制

- **Node 项目**：x86 / arm64 都能跑，只要依赖装得上。
- **Python / Go / Java**：不是 `apps/local` 的自动识别范围，需要写 `manifest.json` 的 `service` 段，指定 `entry` 和启动参数。

## 九、验证清单

```bash
# 1. 模块是否登记
curl -s localhost:7788/api/v1/modules | grep my-app

# 2. 启用
curl -s -X POST localhost:7788/api/v1/modules/my-app/enable

# 3. 健康与前端
curl -I localhost:7788/m/my-app/
curl -s localhost:7788/m/my-app/api/status

# 4. 日志
node src/index.js module logs my-app
```

打包时 `scripts/check-ui.mjs` 会检查页面按钮与后端路由是否对得上；新增前端入口后记得把入口加到 `outlets`/`webEntry`，否则模块卡片没有「打开」。
