/** 版本比较：只比较数字段，`v` 前缀和 `-beta` 之类后缀不参与排序。 */
export function cleanVersion(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

export function compareVersions(a, b) {
  const pa = cleanVersion(a).split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = cleanVersion(b).split(/[.+-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}
