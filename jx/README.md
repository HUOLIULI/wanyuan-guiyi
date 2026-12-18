# JX 解析规则

这里是 `/parse/<规则名>` 的规则目录，兼容 drpy-node 的 `jx/*.js` 形态。

- 文件名就是解析器名字：`web1.js` → `/parse/web1?url=<播放页>`
- `_` 或 `.` 开头的文件不注册，可放私有工具
- 用户规则放 `config/jx/`，同名优先于本目录
- 也支持不写代码的 `*.json` 规则（见 `example.json`）

## JS 规则

```js
const jx = {
  type: 0,                       // 0=跳网页解析，1=请求 JSON 接口，2/3=多接口
  ext: { flag: ['qq', 'qiyi'] }, // 让壳子知道这条解析器适配哪些平台
  header: { 'User-Agent': MOBILE_UA },
  // 写了 url 时，T4 的 parses 会像 drpy-node 一样直接暴露这个地址；
  // 不写则下发 /parse/<name>?url=
  url: 'https://your-parser.example/player?url='
};

async function lazy(input, params) {
  // input 是播放页；params 是 /parse 的 query
  return 'redirect://' + jx.url + encodeURIComponent(input);
}
```

沙箱提供：`request` / `requestJson` / `req` / `pjfh` / `pdfh` / `batchExecute` /
`getParsesDict` / `getHtml` / `axios` / `qs` / `randomUa` / `MOBILE_UA` / `PC_UA` / `CryptoJS` / `log`，以及
`$.require('./_lib.request.js')`、`$.require('./_lib.random.js')` 兼容层。

## JSON 规则

```json
{
  "name": "json1",
  "type": 1,
  "url": "https://your-parser.example/json?url=",
  "jsonPath": "$.data.url",
  "header": { "User-Agent": "Mozilla/5.0" },
  "ext": { "flag": ["youku"] }
}
```

`type=0` 直接 302 到 `url + 播放页`；`type=1/2/3` 请求接口后按 `jsonPath` 取直链。
接口返回 `{ "url": "..." }` 时可省略 `jsonPath`，默认就是 `$.url`。

## 接口

```text
GET /parse/<规则名>?url=<播放页>
GET /parse/<token>/<规则名>?url=<播放页>   # 配了访问口令时用路径 token
```

返回语义与 drpy-node 对齐：`redirect://` 直接 302，其他返回
`{code,url,msg,cost}`。规则不存在 404，执行异常 500。

管理接口（需要访问口令）：

```text
GET    /api/v1/jx
POST   /api/v1/jx          {name,type,url,jsonPath,header,ext}
DELETE /api/v1/jx/<name>
POST   /api/v1/jx/reload
POST   /api/v1/jx/test     {name,url}
```

T4 / DSPlayer 配置会自动把启用的规则写进 `parses`；没有规则时保持空数组。
播放页嗅探失败后，服务端会按 URL 平台和 `ext.flag` 排序尝试规则，只有拿到
`.m3u8/.mp4/...` 直链才替换，网页跳转不会被误当成媒体。

## 安全

JX 脚本和导入的 drpy 源同级，都是本机配置代码，只应放可信文件。
网络请求默认拒绝内网/回环地址；自建局域网解析服务时在
`config/sources.json` 里设 `"jx": { "allowPrivate": true }`。
