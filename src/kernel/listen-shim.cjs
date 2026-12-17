/**
 * 端口收口 shim（--require 预加载，CJS）。
 *
 * 外部 Node 项目经常把端口写死在代码里（listen(3000)、listen(8080)）：改源码等于 fork，
 * 不改就只能占别人的端口。这里劫持 net.Server.prototype.listen，把「第一次监听」的
 * 端口换成主服务分配的 WY_APP_PORT、主机强制 127.0.0.1。
 *
 * 只改第一次：一个项目起第二个内部服务（metrics、调试口）时保持原样，不把两件事搅在一起。
 * unix socket（listen('/tmp/x.sock')）不动。
 */
const net = require('node:net');

const forced = Number(process.env.WY_APP_PORT || 0);
const enabled = process.env.WY_SHIM !== '0' && Number.isInteger(forced) && forced > 0;

if (enabled) {
  const original = net.Server.prototype.listen;
  let used = false;

  net.Server.prototype.listen = function patchedListen(...args) {
    if (used) return original.apply(this, args);
    // unix socket / 句柄：不是「端口」，不接管
    if (typeof args[0] === 'string') return original.apply(this, args);
    const callback = args.find((a) => typeof a === 'function');
    let options = {};
    if (args[0] && typeof args[0] === 'object') {
      options = { ...args[0] };
    } else {
      options.port = Number(args[0]) || 0;
      if (typeof args[1] === 'string') options.host = args[1];
    }
    used = true;
    options.port = forced;
    options.host = '127.0.0.1';
    if (process.env.WY_SHIM_DEBUG) {
      process.stderr.write(`[listen-shim] ${JSON.stringify(args[0])} -> 127.0.0.1:${forced}\n`);
    }
    return original.call(this, options, callback);
  };
}
