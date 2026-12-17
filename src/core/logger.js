/**
 * 轻量结构化日志。
 * LOG_FORMAT=json 输出 JSON Lines；默认 pretty 便于本地调试。
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const envLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();
const threshold = LEVELS[envLevel] ?? LEVELS.info;
const format = (process.env.LOG_FORMAT || 'pretty').toLowerCase();

function emit(level, scope, msg, fields) {
  if (LEVELS[level] < threshold) return;
  const ts = new Date().toISOString();
  if (format === 'json') {
    process.stdout.write(JSON.stringify({ ts, level, scope, msg, ...fields }) + '\n');
    return;
  }
  const extra = fields && Object.keys(fields).length ? ' ' + JSON.stringify(fields) : '';
  process.stdout.write(`${ts.slice(11, 23)} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}${extra}\n`);
}

export function createLogger(scope = 'app') {
  return {
    debug: (msg, fields) => emit('debug', scope, msg, fields),
    info: (msg, fields) => emit('info', scope, msg, fields),
    warn: (msg, fields) => emit('warn', scope, msg, fields),
    error: (msg, fields) => emit('error', scope, msg, fields),
    child: (sub) => createLogger(`${scope}/${sub}`)
  };
}

export const logger = createLogger('wanyuan');
