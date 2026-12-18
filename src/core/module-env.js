/**
 * 模块子进程的环境变量边界。
 *
 * 主服务自己会读 WANYUAN_TOKEN、AI Key、代理地址；这些不是模块运行必需的。
 * 子进程默认继承整个 process.env 会把管理口令和上游凭证一并交出去，所以这里
 * 做一层“默认剥离、manifest 显式补回”的收口。
 */

const PRIVATE_NAME = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|COOKIE|API_?KEY)(?:_|$)/i;
const PRIVATE_EXACT = new Set([
  'WANYUAN_PROXY',
  'WANYUAN_AI_KEY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NPM_CONFIG__AUTH',
  'NPM_CONFIG__AUTHTOKEN'
]);

function privateKey(key) {
  const name = String(key || '');
  return PRIVATE_EXACT.has(name.toUpperCase()) || PRIVATE_NAME.test(name);
}

/**
 * @param {Record<string, string|undefined>} [base] 通常是 process.env
 * @param {Record<string, string|undefined>} [extra] manifest 明确声明的环境变量
 */
export function moduleChildEnv(base = process.env, extra = {}) {
  const out = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (value === undefined || privateKey(key)) continue;
    out[key] = value;
  }
  // 显式传入的值优先，允许模块维护者在 manifest 里声明自己确实需要的变量。
  for (const [key, value] of Object.entries(extra || {})) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
