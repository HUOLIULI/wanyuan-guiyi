/**
 * 统一错误类型。
 * 所有适配器对外抛出的错误都应带上 code，便于 /health 与日志归因。
 */
export class AppError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export const ErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  NOT_FOUND: 'NOT_FOUND',
  SOURCE_NOT_FOUND: 'SOURCE_NOT_FOUND',
  SOURCE_DISABLED: 'SOURCE_DISABLED',
  SOURCE_COOLDOWN: 'SOURCE_COOLDOWN',
  UPSTREAM_TIMEOUT: 'UPSTREAM_TIMEOUT',
  UPSTREAM_HTTP: 'UPSTREAM_HTTP',
  PARSE_ERROR: 'PARSE_ERROR',
  RULE_ERROR: 'RULE_ERROR',
  UNSUPPORTED: 'UNSUPPORTED',
  PROXY_BLOCKED: 'PROXY_BLOCKED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  // 频道闸门：圣人出口没开时用它，管理台/壳子据此区分「没开」和「没源」
  FORBIDDEN: 'FORBIDDEN',
  // 资源摘要/版本与已信任状态冲突，需要人工确认后才能变更
  CONFLICT: 'CONFLICT',
  ENGINE_ERROR: 'ENGINE_ERROR',
  INTERNAL: 'INTERNAL'
};

export function badRequest(message) {
  return new AppError(ErrorCode.BAD_REQUEST, message, 400);
}

/** 把任意异常整理成可序列化结构，避免把堆栈暴露给客户端。 */
export function toErrorPayload(err) {
  const code = err?.code || ErrorCode.INTERNAL;
  const message = err?.message || String(err);
  return { code, message, status: err?.status || 500, extra: err?.extra };
}

export function wrapError(err, code, message) {
  if (err instanceof AppError) return err;
  return new AppError(code, message ? `${message}: ${err?.message || err}` : err?.message || String(err), 502, {
    cause: String(err?.message || err)
  });
}
