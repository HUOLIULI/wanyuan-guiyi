/**
 * 判断 TVBox/CMS 回包里的「假成功」。
 * 正常空结果也会带 msg（如「数据列表」），只有明确失败词才算错误。
 */
const FAIL_RE = /失败|超时|错误|异常|禁止|拒绝|限制|error|timeout|failed/i;

export function tvboxErrorMessage(data = {}) {
  const list = data.list || data.data?.list || data.videos || [];
  if (list.length) return '';
  const msg = String(data.msg ?? data.message ?? '');
  return msg && FAIL_RE.test(msg) ? msg : '';
}
