/**
 * 源质量：把「体检记录」翻译成人能理解、机器能排序的质量等级。
 *
 * 注意这里不伪造可用性：没有体检记录的源就是 untested，不会因为
 * enabled=true 就当成可用。T4 默认闸门只放行有正向体检证据的源；降级源保留，
 * 但会在管理台里标出来，避免用户把「能出源」误认为「源都好用」。
 */
export const QUALITY = {
  playable: { label: '可用', rank: 6, tone: 'ok' },
  readable: { label: '可读', rank: 5, tone: 'ok' },
  searchable: { label: '仅检索', rank: 4, tone: 'warn' },
  degraded: { label: '降级', rank: 3, tone: 'warn' },
  untested: { label: '未测', rank: 2, tone: 'muted' },
  failed: { label: '失败', rank: 1, tone: 'bad' },
  disabled: { label: '已停用', rank: 0, tone: 'off' }
};

const FAIL_ONLY_WARN = new Set(['paging', 'search', 'search-miss']);

// 「可信」不是「没被判失败」：至少要有一次正向体检证据（正文/章节/列表/播放），
// 且没被明确判失败。未测、失败、停用都不进默认 T4 / DS 配置。
// degraded 仍保留：它至少有一条链路可用，只是翻页/搜索不顺手，管理台会显示原因。
export const TRUSTED_QUALITIES = new Set(['playable', 'readable', 'searchable', 'degraded']);

function hasContent(row) {
  return Number(row?.body) > 0 ||
    Number(row?.chapters) > 0 ||
    Number(row?.items) > 0 ||
    Number(row?.lines) > 0 ||
    Number(row?.playOk) > 0 ||
    row?.play === true;
}

/**
 * 一条注册源的质量。
 * - 明确 ok=false 但有内容：仍算 failed，闸门默认不出；管理台显示失败原因。
 * - ok=true 但 fail 只有翻页/搜索：降级，仍可出源。
 * - 有正文/章节/播放：分别标可读/可用；只有列表则标仅检索。
 */
export function qualityOf(entry, row) {
  if (entry && entry.enabled === false) return 'disabled';
  if (!row) return 'untested';
  if (row.ok === false) return 'failed';
  const fail = Array.isArray(row.fail) ? row.fail.filter(Boolean) : [];
  if (row.degraded === true || (fail.length && !fail.every((x) => FAIL_ONLY_WARN.has(x)))) {
    return 'degraded';
  }
  if (fail.length) return 'degraded';
  if (Number(row.body) > 0 || Number(row.playOk) > 0 || row.play === true) return 'playable';
  if (Number(row.chapters) > 0) return 'readable';
  return 'searchable';
}

/** 直播/猫源没有统一 health 行，用它们自己的运行状态折算同一套质量词。 */
export function qualityOfStatus(status) {
  if (status === 'ok') return 'playable';
  if (status === 'bad') return 'failed';
  if (status === 'off') return 'disabled';
  if (status === 'warn') return 'degraded';
  return 'untested';
}

export function qualityMeta(id) {
  return QUALITY[id] || QUALITY.untested;
}

export function qualityLabel(id) {
  return qualityMeta(id).label;
}

export function qualityRank(id) {
  return qualityMeta(id).rank;
}

/**
 * 体检健康分：把首屏、搜索、翻页、详情、正文/播放折成 0–100。
 *
 * 只做展示和排序，不参与出口闸门；缺项不计入分母，避免「源本来没搜索」
 * 被当成扣分。分数低但 ok=true 的源，管理台能一眼看出是体验短板。
 */
export function healthScore(row) {
  if (!row) return 0;
  let score = 0;
  let max = 0;
  const add = (weight, rate) => {
    max += weight;
    score += weight * Math.max(0, Math.min(1, Number(rate) || 0));
  };
  add(15, row.items > 0 || row.classes > 0 ? 1 : 0);
  if (row.search !== undefined && row.search !== -1) {
    add(15, row.search > 0 ? 1 : row.search === 0 ? 0.25 : 0);
  }
  if (row.paging !== undefined) {
    const rate = row.paging === 'ok' || row.paging === 'noclass' ? 1
      : row.paging === 'single' ? 0.6
        : row.paging === 'dup' || row.paging === 'param' ? 0.2 : 0;
    add(10, rate);
  }
  add(20, row.chapters > 0 ? 1 : row.chapters === 0 && row.tocWhy === 'site' ? 0.4 : 0);
  // 影视源的「正文」在播放地址里，深检只数集数、不抓播放；把 body 算进分母
  // 会让所有正常影视源永远拿不到高分。按 mediaType 只算真正测过的项。
  if (row.mediaType !== 'video') add(25, row.body > 0 ? 1 : row.unsupported === 'webjs' ? 0.4 : 0);
  if (row.playStatus !== undefined || row.play !== undefined) {
    add(15, row.playOk > 0 || row.play === true ? 1 : row.playStatus === 'needs-parse' ? 0.55 : row.playStatus === 'needs-client' ? 0.45 : 0);
  }
  return max ? Math.round((score / max) * 100) : 0;
}

/** 仅用于生成统计/说明：是否属于「明确失败」。 */
export function isFailedQuality(id) {
  return id === 'failed';
}

/** 能否进入默认出口：证据驱动，不把 untested 冒充成可用。 */
export function isTrustedQuality(id) {
  return TRUSTED_QUALITIES.has(id);
}

/**
 * 影视/听书的播放证据。
 * `allowParse` 把「拿到 HTML 播放页，交给壳子/JX 解析」也算一条证据；
 * 只要直链真的出过字节，playOk 一定优先。
 */
export function playbackTrusted(entry, row, { allowParse = true } = {}) {
  if (!entry || !['video', 'audio'].includes(String(entry.mediaType || ''))) return true;
  if (!row) return false;
  if (Number(row.playOk) > 0 || row.play === true) return true;
  // needs-parse：拿到播放页等壳子/JX；needs-client：磁力/ed2k，等支持对应协议的客户端。
  // 两者都不是 HTTP 直链，但源本身有可用播放地址，不能按坏源整条踢掉。
  return Boolean(allowParse && (row.playStatus === 'needs-parse' || row.playStatus === 'needs-client'));
}

export { hasContent };

/**
 * 失败归因：不只告诉用户「这条源红了」，还要说清「红在哪、下一步该做什么」。
 *
 * 体检行里同时可能存在 fail 阶段、error 文本、status（脚本探活）和
 * paging/tocWhy 等细节。分类顺序是「能力边界 → 凭证 → 网络 → 脚本 → 解析」，
 * 因为一条源可能同时报 401 和正文空，先归到凭证才有可执行动作。
 */
export const FAILURE = {
  auth: { label: '需令牌/登录', tone: 'warn', action: '补凭证或登录源站' },
  webview: { label: '需 WebView', tone: 'warn', action: '改用支持 WebView 的壳子' },
  network: { label: '站点/网络异常', tone: 'bad', action: '重试或检查站点状态' },
  site: { label: '站点限制', tone: 'muted', action: '站点侧限制，自动修复不适用，保留观察或换源' },
  script: { label: '脚本/规则错误', tone: 'warn', action: '修脚本或解析规则' },
  toc: { label: '目录解析失败', tone: 'warn', action: '修目录规则' },
  paging_param: { label: '翻页参数未生效', tone: 'warn', action: '修分页参数' },
  paging_site: { label: '站点翻页不可用', tone: 'muted', action: '只能单页或换源' },
  content: { label: '正文解析失败', tone: 'warn', action: '修正文规则' },
  empty: { label: '首屏无内容', tone: 'bad', action: '站点可能已空或改版' },
  detail: { label: '详情解析失败', tone: 'warn', action: '修详情规则' },
  search: { label: '站内搜索失效', tone: 'warn', action: '修搜索规则或补搜索入口' },
  unknown: { label: '未归类', tone: 'muted', action: '看原始错误再判断' },
  other: { label: '直播/猫源异常', tone: 'muted', action: '看直播或猫源探活日志' }
};

export function failureMeta(id) {
  return FAILURE[id] || FAILURE.unknown;
}

export function failureLabel(id) {
  return failureMeta(id).label;
}

/**
 * 处置分流：失败原因回答「红在哪」，处置回答「下一步谁来做」。
 *
 * 这两层不能混：
 *   - 原因会随着站点改版变化，适合排障；
 *   - 处置是工作队列，决定这条源该进「修规则」「补凭证」「等重试」还是「换源」。
 * 一条 auth 源即使同时有正文空，也先归到补凭证，避免把 121 条凭证问题
 * 混进只有 32 条的规则修复队列。
 */
export const DISPOSITION = {
  fix_rule: { label: '可修规则', tone: 'warn', action: '改解析规则后复测', rank: 1 },
  credential: { label: '补凭证', tone: 'warn', action: '登录或填 token', rank: 2 },
  retry: { label: '待重试', tone: 'bad', action: '重试体检或等站点恢复', rank: 3 },
  site: { label: '站点侧', tone: 'muted', action: '换源或保留观察', rank: 4 },
  review: { label: '待复核', tone: 'muted', action: '人工看站点与原始日志', rank: 5 },
  capability: { label: '壳子不支持', tone: 'muted', action: '换支持 WebView 的壳子', rank: 6 }
};

const FAILURE_DISPOSITION = {
  auth: 'credential',
  webview: 'capability',
  network: 'retry',
  site: 'site',
  script: 'fix_rule',
  toc: 'fix_rule',
  paging_param: 'fix_rule',
  content: 'fix_rule',
  detail: 'fix_rule',
  search: 'fix_rule',
  paging_site: 'site',
  empty: 'review',
  unknown: 'review',
  other: 'review'
};

export function dispositionOf(failureId) {
  return FAILURE_DISPOSITION[failureId] || 'review';
}

export function dispositionMeta(id) {
  return DISPOSITION[id] || DISPOSITION.review;
}

export function dispositionLabel(id) {
  return dispositionMeta(id).label;
}

/**
 * 凭证子类：同样叫 auth，下一步并不一样。
 * 已有 token 还 401 是失效；有登录页可以走账号密码；两者都没有只能手填。
 */
export const REMEDY = {
  login: { label: '可登录', action: '保存源站账号密码' },
  token: { label: '需手填令牌', action: '粘贴站点 token / cookie' },
  expired: { label: '凭证失效', action: '重新登录或更换 token' }
};

export function authRemedy({ loginReady = false, hasCredential = false } = {}) {
  if (hasCredential) return 'expired';
  if (loginReady) return 'login';
  return 'token';
}

export function remedyMeta(id) {
  return REMEDY[id] || REMEDY.token;
}

export function remedyLabel(id) {
  return remedyMeta(id).label;
}

function failureText(row) {
  return [
    row?.error,
    row?.status,
    row?.stage,
    Array.isArray(row?.fail) ? row.fail.join(' ') : row?.fail,
    row?.bodyNote,
    row?.searchError,
    row?.searchNote,
    row?.siteNote,
    row?.tocWhy,
    row?.paging
  ].filter(Boolean).join(' ');
}

/** 纯函数：给一条体检行归因。无失败证据时返回空串；paging 软失败在 ok=true 时也会归因。 */
export function classifyFailure(row) {
  if (!row) return '';
  // 深度体检会把「站点只给一页」记成 paging 软失败：ok 仍为 true（不让 T4 掉源），
  // 但报告要能看到它，所以这里也接受 deepFail/fail 里明确列出的失败步骤。
  const rawFail = Array.isArray(row.deepFail) && row.deepFail.length ? row.deepFail : row.fail;
  const fail = Array.isArray(rawFail) ? rawFail.filter(Boolean) : [];
  // 搜索 0 条也是失败证据：以前 ok=true 且没有 error 时直接返回空串，
  // 报告上只剩一个「搜不到」，看起来像没体检，实际是搜索能力坏了。
  const searchMiss = Number(row.items) > 0 && Number(row.search) === 0;
  if (row.ok !== false && !fail.length && !row.searchError && !searchMiss) return '';
  const text = failureText(row);

  // 能力边界优先：这类源不是“坏了”，是 Node 侧永远跑不了。
  if (row.needsWebview || row.unsupported === 'webjs' || /webjs|webview/i.test(text)) return 'webview';
  // 验证码/人机验证是站点侧限制，修规则修不好，必须单独报出来，不能混进 search 队列。
  if (/验证码|captcha|challenge|人机验证|滑块|访问验证|cf-challenge/i.test(text)) return 'site';
  // 凭证问题在错误文本里非常明确；先归到这一类，别把人引去修解析规则。
  if (/令牌|token|unauthor|401|403|登录|cookie|认证|鉴权|凭证|会员|vip/i.test(text)) return 'auth';
  // 站点/网络：超时、5xx、连接被关、非法 URL 都属于“不是解析规则能救”的。
  if (/超时|timeout|timed?\s*out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|503|502|504|429|closed|请求失败|上游请求失败|上游返回非 JSON|非法 URL|DNS/i.test(text)) return 'network';
  // 搜索失败是独立能力：站点首页可开、搜索接口报错时，不该被后面的“规则”关键词吞掉。
  if (row.searchError && row.ok !== false) return 'search';
  if (fail.includes('search') || searchMiss) return 'search';
  // 脚本/规则：Python 执行失败、drpy 脚本异常、变量未定义、JSON 解析失败。
  if (/Python 源执行失败|脚本无法执行|is not defined|SyntaxError|JSONDecodeError|TypeError|AttributeError|未找到html_match|规则/i.test(text)) return 'script';
  if (fail.includes('toc') || row.tocWhy === 'rule') return 'toc';
  // 硬失败优先于「站点只给一页」：一条源同时翻页+详情失败时，
  // 报告应该告诉用户详情坏了，而不是用 paging 把真正的问题盖掉。
  if (fail.includes('content') || row.body === 0) return 'content';
  if (fail.includes('detail') || row.detailFail) return 'detail';
  if (fail.includes('paging')) return row.paging === 'param' ? 'paging_param' : 'paging_site';
  if (fail.includes('home') || (!row.items && !row.classes)) return 'empty';
  if (row.status === 'timeout') return 'network';
  if (row.status === 'empty') return 'empty';
  if (row.status === 'dead') return 'network';
  return 'unknown';
}

/**
 * 探活结果是否需要进修复队列。
 * 搜索能力存在但回搜仍 0 条，和 status 非 alive 一样算坏点；
 * 不用单个关键词 0 条判定，probeEntry 已经用首页真实标题回搜过。
 */
export function probeNeedsRepair(probe = {}) {
  if (!['alive', 'slow'].includes(probe.status)) return true;
  if (probe.searchError) return true;
  return Boolean(probe.caps?.search && Number(probe.count) > 0 && !Number(probe.searchCount));
}

/** 体检报告用：把失败行聚合成「原因 → 数量」，按数量倒序。 */
export function summarizeFailures(rows) {
  const counts = {};
  for (const row of Object.values(rows || {})) {
    if (!row) continue;
    const id = classifyFailure(row);
    if (!id) continue;
    counts[id] = (counts[id] || 0) + 1;
  }
  return Object.entries(counts)
    .map(([id, count]) => ({ id, count, label: failureLabel(id), action: failureMeta(id).action, tone: failureMeta(id).tone }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
}

/** 体检报告用：把失败行压成「处置 → 数量」，按工作优先级排序。 */
export function summarizeDispositions(rows) {
  const counts = {};
  for (const row of Object.values(rows || {})) {
    const fail = Array.isArray(row?.fail) ? row.fail : [];
    const searchMiss = Number(row?.items) > 0 && Number(row?.search) === 0;
    if (!row || (row.ok !== false && !row.searchError && !fail.includes('search') && !searchMiss)) continue;
    const id = dispositionOf(classifyFailure(row) || 'unknown');
    counts[id] = (counts[id] || 0) + 1;
  }
  return Object.entries(counts)
    .map(([id, count]) => ({ id, count, label: dispositionLabel(id), action: dispositionMeta(id).action, tone: dispositionMeta(id).tone, rank: dispositionMeta(id).rank }))
    .sort((a, b) => a.rank - b.rank || b.count - a.count);
}

const REPAIR_GROUP = {
  toc: 'toc',
  content: 'content',
  detail: 'detail',
  search: 'search',
  script: 'script',
  auth: 'auth',
  network: 'network',
  site: 'site',
  webview: 'webview',
  empty: 'empty',
  paging_site: 'paging',
  paging_param: 'paging',
  unknown: 'other'
};

/**
 * 体检报告用：把失败源按「下一步该做什么」分组，直接给出 source id。
 *
 * 这是给修源队列/管理台用的，不是再算一遍统计：同一份 health.json，
 * 运维需要的是「哪几条能按目录结构修、哪几条只能换源」，而不是只有数量。
 */
export function summarizeRepairGroups(rows, { limit = 50 } = {}) {
  const groups = { toc: [], content: [], detail: [], search: [], script: [], auth: [], network: [], site: [], webview: [], empty: [], paging: [], other: [] };
  const counts = {};
  const cap = Math.max(1, Math.min(500, Number(limit) || 50));
  for (const [id, row] of Object.entries(rows || {})) {
    const kind = classifyFailure(row);
    if (!kind) continue;
    const group = REPAIR_GROUP[kind] || 'other';
    counts[group] = (counts[group] || 0) + 1;
    if (groups[group].length < cap) groups[group].push(id);
  }
  return {
    total: Object.values(counts).reduce((n, x) => n + x, 0),
    counts,
    groups
  };
}

const REPAIR_META = {
  toc: { label: '目录', action: '修目录规则', autoFixable: true, priority: 'high', mode: 'ai' },
  content: { label: '正文', action: '修正文规则', autoFixable: true, priority: 'high', mode: 'ai' },
  detail: { label: '详情', action: '修详情规则', autoFixable: true, priority: 'high', mode: 'ai' },
  search: { label: '搜索', action: '修搜索规则/入口', autoFixable: true, priority: 'normal', mode: 'ai' },
  script: { label: '脚本', action: '修脚本/解析规则', autoFixable: true, priority: 'normal', mode: 'ai' },
  paging: { label: '翻页', action: '修分页参数或换源', autoFixable: false, priority: 'low', mode: 'dedicated' },
  auth: { label: '凭证', action: '补令牌/登录源站', autoFixable: false, priority: 'normal', mode: 'manual' },
  network: { label: '站点/网络', action: '等待站点恢复或换源', autoFixable: false, priority: 'low', mode: 'manual' },
  site: { label: '站点限制', action: '验证码/人机验证，自动修复不适用，保留观察或换源', autoFixable: false, priority: 'low', mode: 'manual' },
  webview: { label: '需 WebView', action: '换支持 WebView 的壳子', autoFixable: false, priority: 'low', mode: 'manual' },
  empty: { label: '首屏空', action: '确认站点是否改版/关站', autoFixable: false, priority: 'normal', mode: 'manual' },
  other: { label: '未归类', action: '看证据再判断', autoFixable: false, priority: 'low', mode: 'manual' }
};

/**
 * 给体检报告生成「修复计划」：每组带数量、源 id、是否适合 AI 修、优先级。
 * 队列只消费 autoFixable=true 的组；auth/network/webview 不烧模型额度。
 */
export function summarizeRepairPlan(rows, { limit = 50 } = {}) {
  const base = summarizeRepairGroups(rows, { limit });
  const plan = Object.keys(base.groups)
    .filter((group) => base.counts[group])
    .map((group) => ({
      group,
      count: base.counts[group],
      ids: base.groups[group],
      ...(REPAIR_META[group] || REPAIR_META.other)
    }))
    .sort((a, b) => {
      const rank = { high: 0, normal: 1, low: 2 };
      return (rank[a.priority] ?? 2) - (rank[b.priority] ?? 2) || b.count - a.count;
    });
  const auto = plan.filter((x) => x.autoFixable);
  return {
    ...base,
    plan,
    autoFixable: auto,
    autoFixableCount: auto.reduce((n, x) => n + x.count, 0),
    autoFixableIds: [...new Set(auto.flatMap((x) => x.ids))]
  };
}
