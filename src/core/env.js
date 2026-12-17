/**
 * `.env` 读取（drpy-node 同款习惯：改 .env 就改配置，不用碰 JSON）。
 *
 * 规则简单，不引依赖：
 *   - 一行一个 KEY=VALUE；`#` 开头是注释；允许 `export ` 前缀
 *   - 值两边的引号（' " `）会去掉
 *   - **不覆盖**已存在的环境变量：命令行 `WANYUAN_PORT=1 node …` 永远优先
 *
 * 只认白名单前缀 WANYUAN_ 与 PORT/HOST，避免把用户 .env 里别的服务的变量吃进来。
 */
import fs from 'node:fs';
import path from 'node:path';

const ALLOW = /^(WANYUAN_[A-Z0-9_]+|PORT|HOST)$/;

export function parseEnv(text = '') {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/** 依次尝试这些路径，第一个存在的生效。返回实际读到的文件（没读到 = ''）。 */
export function loadEnvFile(candidates = [], env = process.env) {
  for (const file of candidates) {
    if (!file) continue;
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseEnv(text);
    for (const [key, val] of Object.entries(parsed)) {
      if (!ALLOW.test(key)) continue;
      if (env[key] !== undefined && env[key] !== '') continue;
      env[key] = val;
    }
    return file;
  }
  return '';
}

/**
 * 默认查找顺序：显式指定 → 配置目录 → 工程根。
 *
 * 跑单测时直接返回空：仓库里可能有开发用的 `.env`（口令/端口），
 * 它一旦被测试读到，boot 出来的 token 就和用例写死的值对不上 —— 37 个用例一起红。
 * 显式 `WANYUAN_NO_ENV=1` 也可以关掉。
 */
export function envPathOrder({ configDir = '', root = '' } = {}) {
  return [
    process.env.WANYUAN_ENV_FILE || '',
    configDir ? path.join(configDir, '.env') : '',
    root ? path.join(root, '.env') : ''
  ];
}

export function isUnderTest() {
  return (
    process.env.WANYUAN_NO_ENV === '1' ||
    process.env.NODE_ENV === 'test' ||
    // `node --test` 跑测试文件时，子进程的 execArgv 是空的（--test 属于 CLI 参数），
    // 以前只查 execArgv 查不到，于是测试照样读了项目根的 .env：
    // .env 里配了 WANYUAN_TOKEN，测试用的 test-token 就被顶掉，满屏 401。
    // 测试必须跑在自己的配置上，不能吃真实部署的 .env。
    process.env.NODE_TEST_CONTEXT !== undefined ||
    process.argv.some((a) => /(^|\/)\.?[\w.-]*\.test\.(js|mjs|cjs)$/.test(a)) ||
    process.execArgv.some((a) => a === '--test' || a.startsWith('--test-'))
  );
}

export function defaultEnvPaths(opts = {}) {
  return isUnderTest() ? [] : envPathOrder(opts);
}
