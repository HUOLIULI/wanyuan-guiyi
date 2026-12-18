/**
 * 猫源（CatVod/T3）bundle 的运行载体。
 *
 * 这些 `index.js.md5` 背后其实是一个能让猫影视/猫爪跑起来的 Node bundle：
 * 导出 `{ start, stop }`，start 之后在本地起一个 HTTP 服务，对外提供
 *   GET  /config                     → 站点配置（video/read/comic/music/pan）
 *   POST /spider/<key>/3/<action>    → home / category / detail / play / search
 *
 * 但它原本寄生在 App 里，实例化时要求宿主提供 `catServerFactory`（App 用 Dart 的
 * HTTP 服务顶掉 Node 的）。这里补一个等价的桩，让它能独立跑在纯 Node 上。
 *
 * 用法：node runner.cjs <bundle.cjs> <port>
 * 就绪后向 stdout 打一行 `CAT_READY <port>`。
 */
const http = require('http');

// 主进程传进来的可能是 `config/catvod/xx.cjs` 这样的相对路径。
// `require('config/catvod/xx.cjs')` 会被 Node 当成包名去 node_modules 找，
// 结果所有猫源都以 code 3（Cannot find module）退出。
const path = require('path');
const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : '';
const port = Number(process.argv[3] || 0);

if (!bundlePath) {
  console.error('[cat-runner] 缺少 bundle 路径');
  process.exit(2);
}

process.env.DEV_HTTP_PORT = String(port);
// 别让 bundle 自己去 listen 一份，端口必须由我们指定
process.env.CATVOD_DISABLE_AUTOSTART = '1';
process.env.CATVOD_RUNNER = '1';

// 宿主桩：bundle 内部会把它交给 fastify 的 serverFactory
globalThis.catServerFactory = (handler) => {
  const server = http.createServer(handler);
  server.on('clientError', (_err, socket) => socket.destroy());
  return server;
};

// 猫影视 App 里，Dart 侧会先起一个 HTTP 服务，再把端口以全局变量的形式交给 bundle。
// 部分源（雪乃 / Lmentor / 豆儿 / 沐辰）在模块顶层直接读 `catDartServerPort`，
// 没有这个全局就 `ReferenceError: catDartServerPort is not defined`，整源起不来。
// 这里补成同一个端口：bundle 自己的 fastify 就挂在它上面，语义等价。
// 数字和函数两种写法都兼容；只给数字会在 douer、沐辰上抛
// `catDartServerPort is not a function`，源能启动但取配置直接失败。
const { callablePort } = require('./port.cjs');
globalThis.catDartServerPort = callablePort(port);
globalThis.catServerPort = port;
globalThis.catDartServerHost = '127.0.0.1';

const say = (msg) => {
  try {
    process.send?.({ type: 'log', message: msg });
  } catch {
    /* 没走 IPC 就算了 */
  }
};

process.on('unhandledRejection', (err) => {
  console.error('[cat-runner] unhandledRejection', err && (err.stack || err.message));
});
process.on('uncaughtException', (err) => {
  console.error('[cat-runner] uncaughtException', err && (err.stack || err.message));
});

(async () => {
  let mod;
  try {
    mod = require(bundlePath);
  } catch (err) {
    console.error('[cat-runner] bundle 加载失败', err && (err.stack || err.message));
    process.exit(3);
  }
  if (!mod || typeof mod.start !== 'function') {
    console.error('[cat-runner] bundle 没有导出 start()');
    process.exit(4);
  }
  try {
    await mod.start({});
  } catch (err) {
    const msg = String((err && err.message) || err);
    // 少数 bundle 的 start 内部已经 listen 成功，只是收尾时抛错，不能一刀切判死
    console.error('[cat-runner] start 抛错', msg);
    if (/EADDRINUSE/.test(msg)) process.exit(5);
  }
  // 给 bundle 一点时间把路由挂完
  await new Promise((r) => setTimeout(r, 400));
  console.log(`CAT_READY ${port}`);
  say(`ready ${port}`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await mod.stop?.();
    } catch {
      /* 忽略 */
    }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('message', (m) => {
    if (m && m.type === 'stop') shutdown();
  });
})();
