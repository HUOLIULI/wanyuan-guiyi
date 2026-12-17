/**
 * 分类翻页策略。
 *
 * 各站把页码塞在哪完全没统一：`?page=2`、`/index_2.html`、`/like/2/`、
 * `/click-1/` 都见过。Legado 规则里写对了就写对了，写不对（或者干脆没写）
 * 就只能靠猜。这里把「猜」做成一张有序的策略表：体检发现某个源翻页重复，
 * 就按表逐条试，试通了把策略 id 记到源上（`source.paging = {id}`），
 * 以后这个源翻页就走这一条，不再每次瞎猜。
 */

/** 页码放 query 的常见参数名，按出现频率排。 */
const QUERY_KEYS = ['page', 'p', 'pageno', 'pageNo', 'pageNum', 'pg', 'paged', 'pageindex'];

/** 页码放路径的常见形态。 */
const PATH_FORMS = [
  { id: 'path-index-html' },
  { id: 'path-tail-num' },
  { id: 'path-inline-num' },
  { id: 'path-underscore' },
  { id: 'path-dash' },
  { id: 'path-slash' },
  { id: 'path-page-slash' }
];

/** 全部策略 id（探测顺序：query 优先，路径在后，最后是从页面推导出来的）。 */
export const PAGING_IDS = [
  ...QUERY_KEYS.map((k) => `query:${k}`),
  ...PATH_FORMS.map((f) => f.id)
];

export const PAGING_LABELS = {
  'query:page': '?page=N',
  'query:p': '?p=N',
  'query:pageno': '?pageno=N',
  'query:pageNo': '?pageNo=N',
  'query:pageNum': '?pageNum=N',
  'query:pg': '?pg=N',
  'query:paged': '?paged=N',
  'query:pageindex': '?pageindex=N',
  'path-index-html': 'index_N.html',
  'path-tail-num': '路径末尾数字换页',
  'path-inline-num': '路径里最后一个数字换页',
  'path-underscore': '_N',
  'path-dash': '-N',
  'path-slash': '/N/',
  'path-page-slash': '/page/N/',
  'nth-num': '按页面里的「下一页」推导'
};

/**
 * 按策略把地址改到第 n 页。改不出来（地址结构和策略不匹配）返回空串。
 * 不做「路径纯数字段直接替换」——那多半是分类 id，替换了会跳错分类。
 */
/** 把地址里第 nth 个（1 起）连续数字串换成页码。 */
export function applyNthNum(rawUrl, n, nth) {
  const k = Number(nth) || 0;
  if (k < 1) return '';
  let seen = 0;
  return String(rawUrl).replace(/\d+/g, (digits) => {
    seen += 1;
    return seen === k ? String(Math.max(1, Number(n) || 1)) : digits;
  });
}

/** 比较两个地址，只有一个数字串不同时返回它是第几个（1 起），否则 0。 */
export function diffNthNum(a, b) {
  const na = String(a).match(/\d+/g) || [];
  const nb = String(b).match(/\d+/g) || [];
  if (na.length !== nb.length || !na.length) return 0;
  const changed = [];
  for (let i = 0; i < na.length; i += 1) if (na[i] !== nb[i]) changed.push(i + 1);
  return changed.length === 1 ? changed[0] : 0;
}

export function applyPaging(rawUrl, n, strategyId, opts = {}) {
  const pageNo = Math.max(1, Number(n) || 1);
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return '';
  }
  if (strategyId === 'nth-num') {
    return applyNthNum(rawUrl, pageNo, opts.nth);
  }
  if (strategyId?.startsWith('query:')) {
    const key = strategyId.slice('query:'.length);
    u.searchParams.set(key, String(pageNo));
    return u.toString();
  }
  const form = PATH_FORMS.find((f) => f.id === strategyId);
  if (!form) return '';
  const p = u.pathname;

  if (strategyId === 'path-index-html') {
    if (!/index_\d+\.s?html?$/i.test(p)) return '';
    return setPath(u, p.replace(/index_\d+(?=\.s?html?$)/i, `index_${pageNo}`));
  }
  // `/fenlei/xuanhuan/1/` 这种把页码当末段数字的写法。
  // 平时不敢动（末段也可能是分类 id），但探测阶段就是要试——试完拿第二页
  // 的内容比对，不一样才算猜对，猜错不会写到源上。
  if (strategyId === 'path-tail-num') {
    const m = p.match(/^(.*\/)(\d+)(\/?)$/);
    if (!m) return '';
    return setPath(u, `${m[1]}${pageNo}${m[3] || ''}`);
  }
  if (strategyId === 'path-inline-num') {
    // `/list1/`、`/index2.html` 这种数字和字母连在一起的
    const m = p.match(/^(.*?)(\d+)([^\d/]*\/?)$/);
    if (!m) return '';
    return setPath(u, `${m[1]}${pageNo}${m[3]}`);
  }
  if (strategyId === 'path-underscore' || strategyId === 'path-dash') {
    const sep = strategyId === 'path-underscore' ? '_' : '-';
    const m = p.match(/^(.*?)([_-])(\d+)(\/?)$/);
    if (m) return setPath(u, `${m[1]}${sep}${pageNo}${m[4] || ''}`);
    // 路径里没有现成的页码段：追加一段，`/list/` → `/list/_2/`
    return setPath(u, `${p.replace(/\/?$/, '/')}${sep}${pageNo}/`);
  }
  if (strategyId === 'path-slash') {
    return setPath(u, `${p.replace(/\/?$/, '/')}${pageNo}/`);
  }
  if (strategyId === 'path-page-slash') {
    return setPath(u, `${p.replace(/\/?$/, '/')}page/${pageNo}/`);
  }
  return '';
}

/** 内部：写回 pathname，返回完整地址。 */
function setPath(u, pathname) {
  const next = new URL(u.toString());
  next.pathname = pathname;
  return next.toString();
}

/** 给管理台/日志看的一句话描述。 */
export function describePaging(paging) {
  if (!paging?.id) return '自动推断';
  return PAGING_LABELS[paging.id] || paging.id;
}
