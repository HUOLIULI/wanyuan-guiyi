# 往这里丢 Node 项目

任何「能 `node 入口.js` 起来」的项目，整个目录复制到 `apps/local/<项目名>/` 就能被总服务托管，不用改它的源码，也不用为它写适配代码。

## 最短流程（三步）

1. 复制目录：`apps/local/my-app/`（里面要有 `package.json`，或直接有 `index.js` / `server.js`）。
2. 装这个项目自己的依赖：`cd apps/local/my-app && npm install --omit=dev`。
3. 管理台 → **模块** → **扫描新项目** → 找到 `my-app` → **启用**。

不想点按钮就重启主服务，启动时也会重新扫描。扫描只登记、不启动；确认入口和依赖没问题再启用，避免一扫描就拉起一堆进程。

访问地址固定为：

- `http://<主机>:7788/m/<id>/` —— 经过路径改写，项目里写的 `/static/a.js` 也能正常加载（推荐）
- `http://<主机>:7788/__<id>/` —— 原样转发，不改写路径

对外永远只有 `7788`。项目里写死 `listen(3000)` 也会被内核改到一个随机回环端口，不占用你的端口、不需要改代码。

## 没有 app.json 也能认

`src/kernel/apps.js` 会按顺序找入口：

1. `app.json` 的 `entry`
2. `package.json` 的 `scripts.start` 里的 `node xxx.js`
3. `package.json` 的 `main`

模块 id 默认取目录名（转小写、非法字符转 `-`）。有 `package.json` 的 `description` 会拿来当显示名。

## 想指定名字 / 参数 / 网页入口：加一个 app.json

```json
{
  "id": "my-app",
  "name": "我的项目",
  "entry": "server.js",
  "args": ["--port", "{port}"],
  "env": { "DATA_DIR": "{dataDir}", "NODE_ENV": "production" },
  "healthPath": "/health",
  "webEntry": "/",
  "bridgeRoots": ["static", "api", "media"],
  "autostart": false,
  "startMs": 30000,
  "tags": ["工具"],
  "outlets": [
    { "label": "网页版", "path": "/m/my-app/", "desc": "项目自带前端" }
  ],
  "apiIndex": [
    { "path": "/api/status", "desc": "健康状态" }
  ]
}
```

可用字段：

| 字段 | 说明 |
|---|---|
| `id` | 模块 id，小写字母开头，2–32 位 |
| `name` / `desc` / `tags` | 管理台显示用 |
| `dir` | 项目真实目录，相对 `app.json`；默认当前目录 |
| `entry` | 入口 JS，相对 `dir` |
| `args` | 启动参数；支持 `{port}`、`{dataDir}`、`{mainPort}` 占位符 |
| `env` | 额外环境变量；同样支持占位符；内核还会注入 `PORT` / `HOST` / `WY_APP_PORT` |
| `healthPath` | 健康检查路径，默认 `/`；返回 2xx/3xx 视为起来 |
| `startMs` | 启动超时，默认 40000 |
| `autostart` | 首次启动是否自动启用，默认 `true`；想手动开就写 `false` |
| `webEntry` | 项目自带网页入口，模块卡片的「打开」按钮直接跳这里 |
| `outlets` | 给壳子/用户看的对外地址列表 |
| `apiIndex` | 「接口」页展示的接口清单 |
| `bridgeRewrite` | 是否改写项目返回的 HTML/JS 绝对路径（默认 `false`；有前端的项目建议开） |
| `bridgeRoots` | 根路径白名单，例如 `["static","api","media"]`；只改这些一级路径，避免把前端拼接的 `/feed` 改成双前缀 |
| `rewriteUrls` | 是否改写接口 JSON 里的根路径与回环地址（默认 `false`；封面/媒体走 `/media` 的项目打开） |
| `infoRoot` | 没有网页界面时是否生成接口索引页，默认 `true` |
| `sources` | 直接声明的源数组（一般不用；能产源的用 `sourceExport`） |
| `sourceExport` | 子服务自己暴露 TVBox/T4 配置：`{ "path": "/config", "timeout": 20000 }`，启动后自动并入源表 |
| `requireDeps` | 必须存在的依赖目录/文件，例如 `["node_modules/express"]` |
| `requireArch` | 只允许某些架构，例如 `["arm64"]`；不匹配会显示「本机不支持」而不是假启动 |
| `requireBins` | 必须存在的可执行文件 |
| `shim` | 是否劫持首次 `listen` 收口端口，默认 `true` |

## 不适合直接丢进来的项目

- **需要先构建前端**：先在项目目录里 `npm run build`，再丢进来；总服务不会替你构建。
- **cluster / 多进程 / 自己再监听第二个端口**：只有第一次 `listen` 会被收口，后续端口仍会暴露在回环上，不建议。
- **非 Node 服务**：Python/Go/Java 需要自己写 `manifest.json` 的 `service` 段；安卓 arm64 二进制只能在 arm64 手机/设备上跑，x86 云主机会明确显示「本机不支持」。
- **需要写系统目录 / root 权限**：会被运行用户权限挡住，日志里能看到 EACCES。

## 出问题看哪里

管理台模块卡片 → **日志**，或：

```bash
node src/index.js module logs <id>
```

常见原因：依赖没装（`Cannot find module`）、入口写错（`MODULE_NOT_FOUND`）、端口被项目自己占用、健康检查路径 404（把 `healthPath` 改成项目真实存在的路径）。
