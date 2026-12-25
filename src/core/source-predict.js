/**
 * 新源入库质量预测（V35）。
 *
 * 边界先说清楚，避免把启发式分数当成模型概率：
 *   1. 没有训练模型，也没有「源失效时间序列 / 存活天数」标注，因此 score 只是
 *      入库前可得特征 + 历史存活率的**可复算启发式打分**，不是经校准的 7 天存活概率。
 *   2. 历史样本不足时直接返回 band='unknown'、score=null，不允许用 50 分之类的
 *      默认值编造一个概率；此时只输出客观结构特征与样本量。
 *   3. 本文件全部是纯函数：不读文件、不发请求、不使用 Date/Math.random，
 *      同样的 features/history 必然得到同样的输出。时间戳由调用方传入。
 *
 * 历史口径（详见交付报告）：
 *   - 仓库候选：同一 fp 只取当前候选表中的最近一次探活结论；
 *     alive/slow/repaired 计为存活，empty/timeout/dead/api-degraded 计为未存活，
 *     pending/duplicate 等没有探活结论的状态不进分母。
 *   - 体检快照：health.json 中 sources[id].ok，按「同一源 + 同一自然日」与仓库样本去重，
 *     仓库记录优先（字段更全）。
 *   - 访问日志：sourceStats 是「壳子请求成功率」，不是源探活存活率；只作为
 *     单源请求特征（需要足够请求量），不进存活率分母。
 */

export const PREDICT_VERSION = 1;
export const PREDICT_HORIZON_DAYS = 7;

export const DEFAULT_PREDICT_OPTIONS = Object.freeze({
  // 队列样本下限：低于下限的维度不单独给存活率数值。
  minEngineSamples: 10,
  minHostSamples: 5,
  minDomainSamples: 10,
  minTldSamples: 30,
  // 单源请求成功率特征的最小请求数（访问日志口径）。
  minAccessRequests: 10,
  // 访问成功率的健康线：低于它按差值给负向分（clamp 到 [-8, +3]）。
  accessGood: 0.9,
  // 分档阈值（0-100 启发式分）。
  highScore: 70,
  mediumScore: 45,
  // 探活总耗时档位（毫秒）。
  latencyFastMs: 3000,
  latencySlowMs: 8000,
  latencyBadMs: 15000,
  // 后缀风险：样本足够且存活率低于该比例时给负向信号。
  tldRiskRate: 0.5,
  // 主机维度向引擎维度融合时，主机权重的上限与增长常数。
  hostWeightCap: 0.5,
  hostWeightGrowth: 10
});

/** 探活结论里算「存活」的状态；repaired 是自动修复成功后的结论。 */
export const HEALTHY_PROBE_STATUS = Object.freeze(['alive', 'slow', 'repaired']);
/** 有明确失败/未通过结论的状态；api-degraded 表示站点有响应但接口失败。 */
export const FAILED_PROBE_STATUS = Object.freeze(['empty', 'timeout', 'dead', 'api-degraded']);

const SECOND_LEVEL_SUFFIXES = new Set([
  // 常见的二级后缀（无公共 PSL 依赖，只覆盖国内/常见场景；未命中时按最后两段算域名）。
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk',
  'co.jp', 'ne.jp', 'or.jp', 'go.jp', 'ac.jp',
  'co.kr', 'or.kr', 'go.kr', 'ne.kr',
  'com.au', 'net.au', 'org.au', 'gov.au', 'edu.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in',
  'com.br', 'net.br', 'org.br', 'gov.br',
  'com.mx', 'org.mx', 'gob.mx',
  'com.tr', 'org.tr', 'gov.tr', 'edu.tr',
  'co.za', 'org.za', 'gov.za'
]);

function normKey(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function pct(rate) {
  // 展示用整数百分比；评分内部仍使用未取整的 rate。
  return `${Math.round(rate * 100)}%`;
}

/**
 * 解析主机/域名/后缀。只做 URL 解析与常见二级后缀识别，不做完整 PSL 匹配。
 * @returns {{host:string, domain:string, tld:string, isIp:boolean}}
 */
export function parseHost(input) {
  const empty = { host: '', domain: '', tld: '', isIp: false };
  let raw = String(input || '').trim();
  if (!raw || /^inline:/i.test(raw)) return empty;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return empty;
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return empty;
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':');
  if (isIp) return { host, domain: host, tld: '', isIp: true };
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return { host, domain: host, tld: '', isIp: false };
  const tld = labels[labels.length - 1];
  const lastTwo = labels.slice(-2).join('.');
  const domain = SECOND_LEVEL_SUFFIXES.has(lastTwo) && labels.length >= 3
    ? labels.slice(-3).join('.')
    : lastTwo;
  return { host, domain, tld, isIp: false };
}

/** 状态是否进入存活率分母；pending/duplicate 等未实测状态不进。 */
export function isMeasuredStatus(status) {
  const s = normKey(status);
  return HEALTHY_PROBE_STATUS.includes(s) || FAILED_PROBE_STATUS.includes(s);
}

export function isHealthyStatus(status) {
  return HEALTHY_PROBE_STATUS.includes(normKey(status));
}

/**
 * 把一条候选记录转成历史样本。
 * 字段口径：fp/sourceId 用于去重与访问日志关联；at 为探活/最近可见时间（ms）。
 */
export function sampleFromCandidate(rec = {}, options = {}) {
  const status = normKey(rec.status || rec.probe?.status);
  const entry = rec.entry && typeof rec.entry === 'object' ? rec.entry : {};
  const hostInfo = parseHost(
    options.host
      || rec.host
      || entry.site
      || entry.url
      || rec.endpoint
      || rec.url
      || rec.probe?.homeUrl
      || ''
  );
  const at = toFiniteNumber(options.at)
    ?? toFiniteNumber(rec.lastChecked)
    ?? Date.parse(rec.lastSeen || rec.lastSeenAt || rec.firstSeen)
    ?? 0;
  return {
    fp: String(rec.fp || ''),
    sourceId: String(rec.sourceId || rec.id || ''),
    engine: normKey(rec.engine || entry.engine),
    host: hostInfo.host,
    domain: hostInfo.domain,
    tld: hostInfo.tld,
    status,
    alive: isHealthyStatus(status),
    degraded: status === 'api-degraded',
    ms: toFiniteNumber(rec.probe?.ms ?? rec.ms) || 0,
    at: Number.isFinite(at) ? at : 0,
    source: 'repo'
  };
}

/** 体检快照行转历史样本；host 通常由调用方通过 registry 映射后传入。 */
export function sampleFromHealth(row = {}, options = {}) {
  const status = row.ok === true ? 'alive' : (row.timeout ? 'timeout' : 'dead');
  const hostInfo = parseHost(options.host || row.url || row.site || '');
  return {
    fp: String(row.id || ''),
    sourceId: String(row.id || ''),
    engine: normKey(row.engine || options.engine),
    host: hostInfo.host,
    domain: hostInfo.domain,
    tld: hostInfo.tld,
    status,
    alive: row.ok === true,
    degraded: false,
    ms: toFiniteNumber(row.ms) || 0,
    at: toFiniteNumber(row.at) || 0,
    source: 'health'
  };
}

function makeCohort() {
  return { samples: 0, alive: 0, failed: 0, degraded: 0, rate: null };
}

function addToCohort(cohort, sample) {
  cohort.samples += 1;
  if (sample.alive) cohort.alive += 1;
  else {
    cohort.failed += 1;
    if (sample.degraded) cohort.degraded += 1;
  }
  cohort.rate = cohort.samples ? cohort.alive / cohort.samples : null;
}

/**
 * 聚合引擎/主机/域名/后缀存活率。
 * @param {Array} samples 已去重的样本（见 mergeDailySamples）
 * @param {object} options 阈值；与 predictSourceQuality 的 options 同源
 */
export function aggregateHistory(samples = [], options = {}) {
  const opts = { ...DEFAULT_PREDICT_OPTIONS, ...options };
  const dims = {
    engine: {},
    host: {},
    domain: {},
    tld: {}
  };
  const global = makeCohort();
  const statusCounts = {};
  let excluded = 0;

  for (const raw of samples) {
    const s = raw || {};
    if (!isMeasuredStatus(s.status)) {
      excluded += 1;
      continue;
    }
    addToCohort(global, s);
    statusCounts[s.status] = (statusCounts[s.status] || 0) + 1;
    for (const dim of ['engine', 'host', 'domain', 'tld']) {
      const key = normKey(s[dim]);
      if (!key) continue;
      if (!dims[dim][key]) dims[dim][key] = makeCohort();
      addToCohort(dims[dim][key], s);
    }
  }

  const markReliable = (cohort, min) => {
    cohort.reliable = cohort.samples >= min;
    cohort.minSamples = min;
    return cohort;
  };
  markReliable(global, opts.minGlobalSamples);
  for (const [key, c] of Object.entries(dims.engine)) markReliable(c, opts.minEngineSamples);
  for (const [key, c] of Object.entries(dims.host)) markReliable(c, opts.minHostSamples);
  for (const [key, c] of Object.entries(dims.domain)) markReliable(c, opts.minDomainSamples);
  for (const [key, c] of Object.entries(dims.tld)) markReliable(c, opts.minTldSamples);

  return {
    version: PREDICT_VERSION,
    total: samples.length,
    eligible: global.samples,
    excluded,
    global,
    engine: dims.engine,
    host: dims.host,
    domain: dims.domain,
    tld: dims.tld,
    statusCounts,
    thresholds: {
      engine: opts.minEngineSamples,
      host: opts.minHostSamples,
      domain: opts.minDomainSamples,
      tld: opts.minTldSamples,
      global: opts.minGlobalSamples,
      accessRequests: opts.minAccessRequests
    }
  };
}

function dayKey(ms) {
  const d = new Date(Number(ms) || 0);
  if (Number.isNaN(d.getTime())) return 'na';
  return d.toISOString().slice(0, 10);
}

/**
 * 仓库样本与体检样本按「同一源 + 同一自然日」去重。
 * 仓库记录优先（字段更全，且包含 api-degraded 等细分状态）；
 * 时间缺失的样本不与任何记录合并，避免把不同检查误删。
 */
export function mergeDailySamples(repoSamples = [], healthSamples = []) {
  const seen = new Map();
  let duplicates = 0;
  const push = (sample, prefer) => {
    const key = sample.at
      ? `${sample.sourceId || sample.fp || ''}|${dayKey(sample.at)}`
      : `${sample.fp || sample.sourceId || ''}|no-at-${seen.size}`;
    const existing = seen.get(key);
    if (existing) {
      duplicates += 1;
      if (prefer && existing.source !== 'repo') seen.set(key, sample);
      return;
    }
    seen.set(key, sample);
  };
  for (const s of repoSamples) push(s, true);
  for (const s of healthSamples) push(s, false);
  return { samples: [...seen.values()], duplicates };
}

function cloneCohorts(history) {
  const copy = { ...history };
  for (const dim of ['engine', 'host', 'domain', 'tld']) {
    copy[dim] = {};
    for (const [key, c] of Object.entries(history[dim] || {})) {
      copy[dim][key] = { ...c };
    }
  }
  copy.global = { ...(history.global || makeCohort()) };
  copy.statusCounts = { ...(history.statusCounts || {}) };
  return copy;
}

/**
 * 从聚合结果中扣除一条候选自身，避免「用自己的结论预测自己」。
 * 未进入分母（pending 等）时原样返回。
 */
export function withoutSample(history, sample) {
  if (!history || !isMeasuredStatus(sample?.status)) return history;
  const next = cloneCohorts(history);
  const decrement = (dim, key) => {
    const k = normKey(key);
    const cohort = next[dim]?.[k];
    if (!cohort || cohort.samples <= 0) return;
    cohort.samples -= 1;
    if (sample.alive) cohort.alive = Math.max(0, cohort.alive - 1);
    else {
      cohort.failed = Math.max(0, cohort.failed - 1);
      if (sample.degraded) cohort.degraded = Math.max(0, cohort.degraded - 1);
    }
    cohort.rate = cohort.samples ? cohort.alive / cohort.samples : null;
    cohort.reliable = cohort.samples >= (cohort.minSamples || 0);
    if (cohort.samples === 0) delete next[dim][k];
  };
  // global 是单个 cohort，不是按 key 分桶，单独扣减。
  next.global.samples = Math.max(0, next.global.samples - 1);
  if (sample.alive) next.global.alive = Math.max(0, next.global.alive - 1);
  else {
    next.global.failed = Math.max(0, next.global.failed - 1);
    if (sample.degraded) next.global.degraded = Math.max(0, next.global.degraded - 1);
  }
  next.global.rate = next.global.samples ? next.global.alive / next.global.samples : null;
  if (sample.status) {
    next.statusCounts[sample.status] = Math.max(0, (next.statusCounts[sample.status] || 1) - 1);
  }
  decrement('engine', sample.engine);
  decrement('host', sample.host);
  decrement('domain', sample.domain);
  decrement('tld', sample.tld);
  return next;
}

/**
 * 从候选/体检/访问统计中提取入库前可得特征。
 * @param {object} rec 候选记录（listCandidates 后 entry 被裁剪也没关系，
 *   登录标记在同步时扁平化到 requiresLogin）
 * @param {{accessById?:object, healthById?:object}} evidence
 *   accessById 键为注册表源 id，值是 AccessLog.sourceStats().sources[i]
 */
export function featuresFromCandidate(rec = {}, evidence = {}) {
  const entry = rec.entry && typeof rec.entry === 'object' ? rec.entry : {};
  const raw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
  const hostInfo = parseHost(
    rec.host
      || entry.site
      || entry.url
      || rec.endpoint
      || rec.url
      || raw.bookSourceUrl
      || raw.api
      || ''
  );
  const caps = rec.probe?.caps && typeof rec.probe.caps === 'object' ? rec.probe.caps : (rec.caps || {});
  const timings = rec.probe?.timings && typeof rec.probe.timings === 'object'
    ? rec.probe.timings
    : (rec.timings || {});

  const loginEvidence = Boolean(
    rec.requiresLogin === true
    || entry.requiresLogin === true
    || raw.loginUrl
    || raw.loginPage
    || raw.loginCheckJs
    || entry.loginUrl
  );

  const sourceId = String(rec.sourceId || rec.id || '');
  const access = evidence.accessById?.[sourceId]
    || evidence.accessById?.[String(rec.fp || '')]
    || null;
  const health = evidence.healthById?.[sourceId]
    || evidence.healthById?.[String(rec.fp || '')]
    || null;

  const accessRate = toFiniteNumber(access?.successRate);
  return {
    engine: normKey(rec.engine || entry.engine),
    host: hostInfo.host,
    domain: hostInfo.domain,
    tld: hostInfo.tld,
    isIp: hostInfo.isIp,
    // 没有实测 caps 时给 null（未知），不能把「没探到」当成「没有能力」。
    hasSearch: caps.search === true ? true : (caps.search === false ? false : null),
    hasDetail: caps.detail === true ? true : (caps.detail === false ? false : null),
    hasToc: caps.toc === true ? true : (caps.toc === false ? false : null),
    initMs: toFiniteNumber(timings.init),
    searchMs: toFiniteNumber(timings.search),
    homeMs: toFiniteNumber(timings.home),
    categoryMs: toFiniteNumber(timings.category),
    detailMs: toFiniteNumber(timings.detail),
    tocMs: toFiniteNumber(timings.toc),
    totalMs: toFiniteNumber(rec.probe?.ms ?? rec.ms),
    searchCount: toFiniteNumber(rec.probe?.searchCount ?? rec.searchCount),
    itemCount: toFiniteNumber(rec.probe?.count ?? rec.count),
    requiresLogin: loginEvidence ? true : null,
    accessSuccessRate: accessRate === null ? null : accessRate > 1 ? accessRate / 100 : accessRate,
    accessSamples: toFiniteNumber(access?.total),
    accessAvgMs: toFiniteNumber(access?.avgMs),
    healthOk: health && typeof health.ok === 'boolean' ? health.ok : null,
    healthMs: toFiniteNumber(health?.ms),
    status: normKey(rec.status || rec.probe?.status),
    imported: rec.imported === true
  };
}

function cohortOf(dim, key) {
  const k = normKey(key);
  if (!k || !dim || !dim[k]) return null;
  return dim[k];
}

function engineReason(engine, c) {
  return `同引擎「${engine || '未知'}」历史存活率 ${pct(c.rate)}（${c.alive}/${c.samples}）`;
}
function hostReason(host, c) {
  return `同站点主机「${host}」历史存活率 ${pct(c.rate)}（${c.alive}/${c.samples}）`;
}

/**
 * 核心预测入口。
 * @param {object} features featuresFromCandidate 的输出，或同构的手工特征
 * @param {object} history aggregateHistory 的输出（也接受 {cohorts: aggregateOutput}）
 * @returns {{score:number|null, band:string, reasons:string[], confidence:string,
 *   review:{suggested:boolean,action:string,reasonCodes:string[]}, version:number,
 *   horizonDays:number, features:object, cohorts:object}}
 */
export function predictSourceQuality(features = {}, history = {}) {
  const f = features || {};
  const opts = { ...DEFAULT_PREDICT_OPTIONS, ...(history.options || {}) };
  const cohorts = history.cohorts && typeof history.cohorts === 'object' ? history.cohorts : history;
  const reasons = [];
  const reasonCodes = [];
  const echoCohorts = { engine: null, host: null, domain: null, tld: null };

  const engineCohort = cohortOf(cohorts.engine, f.engine);
  const hostCohort = cohortOf(cohorts.host, f.host);
  const domainCohort = cohortOf(cohorts.domain, f.domain);
  const tldCohort = cohortOf(cohorts.tld, f.tld);

  const engineReady = engineCohort && engineCohort.samples >= opts.minEngineSamples;
  const hostReady = hostCohort && hostCohort.samples >= opts.minHostSamples;
  const domainReady = domainCohort && domainCohort.samples >= opts.minDomainSamples;

  // 样本不足：不输出任何概率数字，只说清缺多少样本、有哪些客观特征。
  if (!engineReady && !hostReady && !domainReady) {
    const need = [];
    if (!engineReady) {
      need.push(`引擎「${f.engine || '未知'}」${engineCohort ? engineCohort.samples : 0}/${opts.minEngineSamples}`);
    }
    if (!hostReady) {
      need.push(`主机「${f.host || '未知'}」${hostCohort ? hostCohort.samples : 0}/${opts.minHostSamples}`);
    }
    if (!domainReady) {
      need.push(`域名「${f.domain || '未知'}」${domainCohort ? domainCohort.samples : 0}/${opts.minDomainSamples}`);
    }
    reasons.push(`历史样本不足，无法估计存活率（${need.join('；')}）；当前分数为空，不编造概率`);
    reasonCodes.push('insufficient-history');

    const caps = [];
    if (f.hasSearch === true) caps.push('搜索');
    if (f.hasDetail === true) caps.push('详情');
    if (f.hasToc === true) caps.push('目录');
    if (caps.length) reasons.push(`适配器声明能力：${caps.join('、')}（仅代表可调用，不代表本次成功）`);
    if (f.requiresLogin === true) reasons.push('配置了登录入口，登录态/风控可能影响长期可用');
    if (f.itemCount != null) reasons.push(`最近一次探活返回 ${f.itemCount} 条`);
    if (f.accessSuccessRate != null && f.accessSamples >= opts.minAccessRequests) {
      reasons.push(`近 7 天该源出口请求成功率 ${pct(f.accessSuccessRate)}（${f.accessSamples} 次）`);
    }
    reasons.push('建议先观察或人工确认；该结论不自动拦截入库，也不改变晋级阈值');

    return {
      score: null,
      band: 'unknown',
      reasons,
      confidence: 'insufficient',
      review: { suggested: true, action: 'manual-review', reasonCodes: ['insufficient-history'] },
      version: PREDICT_VERSION,
      horizonDays: PREDICT_HORIZON_DAYS,
      features: f,
      cohorts: echoCohorts
    };
  }

  // 基础存活率：主机样本足够时与引擎融合；否则按 引擎→主机→域名 的优先级。
  let baseRate = null;
  let baseSource = '';
  if (engineReady && hostReady) {
    const w = Math.min(
      opts.hostWeightCap,
      hostCohort.samples / (hostCohort.samples + opts.hostWeightGrowth)
    );
    baseRate = engineCohort.rate * (1 - w) + hostCohort.rate * w;
    baseSource = 'engine+host';
    reasons.push(engineReason(f.engine, engineCohort));
    reasons.push(hostReason(f.host, hostCohort));
    reasons.push(`主机样本融合权重 ${pct(w)}（主机样本越多权重越高，上限 ${pct(opts.hostWeightCap)}）`);
    echoCohorts.engine = { ...engineCohort };
    echoCohorts.host = { ...hostCohort };
  } else if (engineReady) {
    baseRate = engineCohort.rate;
    baseSource = 'engine';
    reasons.push(engineReason(f.engine, engineCohort));
    echoCohorts.engine = { ...engineCohort };
  } else if (hostReady) {
    baseRate = hostCohort.rate;
    baseSource = 'host';
    reasons.push(hostReason(f.host, hostCohort));
    if (engineCohort) {
      reasons.push(`引擎样本 ${engineCohort.samples}/${opts.minEngineSamples} 不足，本次仅用主机口径`);
    } else {
      reasons.push('缺少引擎维度样本，本次仅用主机口径');
    }
    echoCohorts.host = { ...hostCohort };
  } else {
    baseRate = domainCohort.rate;
    baseSource = 'domain';
    reasons.push(`同域名「${f.domain}」历史存活率 ${pct(domainCohort.rate)}（${domainCohort.alive}/${domainCohort.samples}）`);
    echoCohorts.domain = { ...domainCohort };
  }

  const adjustments = [];
  const add = (delta, text, code) => {
    if (!delta || !text) return;
    adjustments.push({ delta, text, code });
  };

  // 最近一次探活结论：当前状态是比群体统计更强的个体信号。
  const STATUS_SIGNAL = {
    alive: [8, '最近探活成功（alive），+8'],
    slow: [5, '最近探活成功但耗时偏高（slow），+5'],
    repaired: [6, '自动修复后恢复（repaired），+6'],
    empty: [-6, '最近探活列表为空（empty），-6'],
    timeout: [-5, '最近探活超时（timeout），-5'],
    'api-degraded': [-10, '站点可达但接口失败（api-degraded：HTTP 有响应，适配器未取得可用内容），-10'],
    dead: [-15, '最近探活判定不可用（dead），-15']
  };
  if (STATUS_SIGNAL[f.status]) {
    const [delta, text] = STATUS_SIGNAL[f.status];
    add(delta, text, `status:${f.status}`);
  }

  const capNames = [];
  if (f.hasSearch === true) capNames.push('搜索');
  if (f.hasDetail === true) capNames.push('详情');
  if (f.hasToc === true) capNames.push('目录');
  if (capNames.length) {
    add(capNames.length * 1, `适配器声明${capNames.join('、')}能力（+${capNames.length}，仅代表可调用）`, 'caps');
  }

  if (f.totalMs != null && f.totalMs > 0) {
    if (f.totalMs < opts.latencyFastMs) {
      add(2, `探活总耗时 ${f.totalMs}ms，低于 ${opts.latencyFastMs}ms（+2）`, 'latency-fast');
    } else if (f.totalMs > opts.latencyBadMs) {
      add(-6, `探活总耗时 ${f.totalMs}ms，高于 ${opts.latencyBadMs}ms（-6）`, 'latency-bad');
    } else if (f.totalMs > opts.latencySlowMs) {
      add(-3, `探活总耗时 ${f.totalMs}ms，高于 ${opts.latencySlowMs}ms（-3）`, 'latency-slow');
    }
  }

  if (f.itemCount != null && f.itemCount >= 20) {
    add(2, `最近返回 ${f.itemCount} 条内容（≥20，+2）`, 'count-rich');
  } else if (f.itemCount != null && f.itemCount >= 1) {
    add(1, `最近返回 ${f.itemCount} 条内容（+1）`, 'count-some');
  }

  if (f.requiresLogin === true) {
    add(-4, '源配置了登录入口，登录态失效/风控可能导致不可用（-4）', 'login');
  }

  if (f.accessSuccessRate != null && f.accessSamples >= opts.minAccessRequests) {
    const delta = Math.max(-8, Math.min(3, (f.accessSuccessRate - opts.accessGood) * 20));
    if (Math.abs(delta) >= 0.5) {
      add(
        Math.round(delta),
        `近 7 天该源出口请求成功率 ${pct(f.accessSuccessRate)}（${f.accessSamples} 次，${delta >= 0 ? '+' : ''}${Math.round(delta)}）`,
        'access-rate'
      );
    } else {
      reasons.push(`近 7 天出口请求成功率 ${pct(f.accessSuccessRate)}（${f.accessSamples} 次），接近阈值不调整`);
    }
  }

  if (tldCohort && tldCohort.samples >= opts.minTldSamples && tldCohort.rate < opts.tldRiskRate) {
    add(
      -4,
      `后缀「.${f.tld}」历史存活率仅 ${pct(tldCohort.rate)}（${tldCohort.alive}/${tldCohort.samples}，-4）`,
      'tld-risk'
    );
  }

  for (const a of adjustments) reasons.push(a.text);

  const rawScore = baseRate * 100 + adjustments.reduce((sum, a) => sum + a.delta, 0);
  const score = Math.max(0, Math.min(100, Math.round(rawScore)));
  const band = score >= opts.highScore ? 'high' : score >= opts.mediumScore ? 'medium' : 'low';

  const primarySamples = baseSource === 'engine+host'
    ? Math.max(engineCohort.samples, hostCohort.samples)
    : (baseSource === 'engine' ? engineCohort.samples : baseSource === 'host' ? hostCohort.samples : domainCohort.samples);
  const confidence = primarySamples >= 50 ? 'high' : primarySamples >= 10 ? 'medium' : 'low';

  reasons.push(
    `评分由历史存活率 ${pct(baseRate)} 与上述特征加减分得到（${baseSource} 口径）；`
    + '它是入库前启发式当前可用性分，不是经标注训练/校准的 7 天存活概率，'
    + '缺少失效时间序列，不能解释为精确的存活天数概率。'
  );

  const reviewCodes = [];
  if (band === 'low') reviewCodes.push('low-heuristic-score');
  if (f.status === 'api-degraded') reviewCodes.push('api-degraded');
  const suggested = band === 'low' || f.status === 'api-degraded';

  return {
    score,
    band,
    reasons,
    confidence,
    review: {
      suggested,
      action: suggested ? 'manual-review' : 'none',
      reasonCodes: reviewCodes
    },
    version: PREDICT_VERSION,
    horizonDays: PREDICT_HORIZON_DAYS,
    features: f,
    cohorts: echoCohorts
  };
}

/** 给管理台的分档中文名（不参与计算，仅展示）。 */
export const BAND_LABELS = Object.freeze({
  high: '较高',
  medium: '一般',
  low: '偏低',
  unknown: '样本不足'
});
