/**
 * 路由共用的小校验。
 *
 * 以前 sources.js 和 query.js 各有一份一模一样的 requireSource，
 * 报错文案还差点走偏；参数约定只该有一处。
 */
import { AppError, ErrorCode } from '../../core/errors.js';

/** 取 ?source= / ?src=，缺了直接 400——接口不猜用户要哪个源。 */
export function requireSource(q) {
  const id = q.source || q.src || '';
  if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 source 参数', 400);
  return id;
}
