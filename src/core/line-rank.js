/**
 * 影视详情线路级评分、稳定排序、同站同前缀合并与只读探测缓存。
 *
 * 设计边界：
 *   1. 没有速度/连续失败等强证据时，只保留上游原序；未测线路不会因为“没测过”被后置。
 *   2. 探测缓存未命中时，T4 详情先按同步可得证据输出，后台补测结果只影响下一次详情。
 *   3. 连续失败线路只降权，不删除；合并也会避开仍有失败证据的线路，避免把故障藏进合并名。
 *   4. 合并只接受同源（忽略 http/https 与默认端口）且首集 path 目录前缀相同、
 *      集名集合高度重合的线路。不同 host/端口或只是镜像域名的线路不自动合并。
 *   5. 评分只写进非标准元数据，绝不拼进线路名；线路名的唯一例外是真实合并时追加来源标注。
 */
import { fetchPrefix } from './safe-fetch.js';
import { playScheme } from './play-url.js';

export const DEFAULT_LINE_RANK_CONFIG = Object.freeze({
  enabled: true,
  merge: true,
  // 同一条线路的探测结果默认保留 10 分钟。
  ttlMs: 10 * 60 * 1000,
  // 保守并发：一次详情最多同时发 2 个首包请求。
  concurrency: 2,
  // 后台补测的总等待预算；未开始的请求在预算耗尽后不再发起。
  budgetMs: 1500,
  // 单个首包请求的超时；实际剩余预算更短时会进一步缩短。
  probeTimeoutMs: 1000,
  // 连续失败达到该次数才允许把线路硬降到末尾。
  failureThreshold: 2,
  // 两个都有速度证据的线路，评分差达到该值才改变顺序，避免毫秒级抖动导致壳子记忆失效。
  scoreGap: 10,
  latencyGapMs: 300,
  latencyRatio: 1.25,
  // 合并要求集名集合重合度至少 60%，且两边集数规模不能差超过一半。
  episodeOverlap: 0.6,
  episodeLengthRatio: 0.5
});

const NON_FAILURE_PROBE_STATUS = new Set([
  'needs-parse',
  'needs-client',
  'unsupported',
  'skipped',
  'client'
]);

function positiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function booleanConfig(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return !['false', '0', 'off', 'no'].includes(String(value).trim().toLowerCase());
}

/**
 * 同时接受 `config.t4`、`config.repo` 与直接传入的扁平参数。
 * 显式 `lineRank:false` 时关闭全部新增行为，输出与旧版本一致。
 */
export function normalizeLineRankConfig(input = {}) {
  const t4 = input.t4 && typeof input.t4 === 'object' ? input.t4 : {};
  const repo = input.repo && typeof input.repo === 'object' ? input.repo : {};
  const pick = (keys, fallback) => {
    const names = Array.isArray(keys) ? keys : [keys];
    for (const key of names) {
      if (input[key] !== undefined) return input[key];
      if (t4[key] !== undefined) return t4[key];
      if (repo[key] !== undefined) return repo[key];
    }
    return fallback;
  };

  const enabled = booleanConfig(pick('lineRank', DEFAULT_LINE_RANK_CONFIG.enabled), true);
  if (!enabled) {
    return { ...DEFAULT_LINE_RANK_CONFIG, enabled: false, merge: false };
  }

  return {
    ...DEFAULT_LINE_RANK_CONFIG,
    enabled: true,
    merge: booleanConfig(pick('lineMerge', DEFAULT_LINE_RANK_CONFIG.merge), true),
    ttlMs: positiveInt(pick(['lineProbeTtlMs', 'ttlMs'], DEFAULT_LINE_RANK_CONFIG.ttlMs), DEFAULT_LINE_RANK_CONFIG.ttlMs, 1),
    // 保守硬上限：即使显式配置更大并发，也不允许超过 2。
    concurrency: positiveInt(pick(['lineProbeConcurrency', 'concurrency'], DEFAULT_LINE_RANK_CONFIG.concurrency), DEFAULT_LINE_RANK_CONFIG.concurrency, 1, 2),
    budgetMs: positiveInt(pick(['lineProbeBudgetMs', 'budgetMs'], DEFAULT_LINE_RANK_CONFIG.budgetMs), DEFAULT_LINE_RANK_CONFIG.budgetMs, 50, 1500),
    probeTimeoutMs: positiveInt(pick(['lineProbeTimeoutMs', 'probeTimeoutMs'], DEFAULT_LINE_RANK_CONFIG.probeTimeoutMs), DEFAULT_LINE_RANK_CONFIG.probeTimeoutMs, 50, 1500),
    failureThreshold: positiveInt(pick(['lineFailureThreshold', 'failureThreshold'], DEFAULT_LINE_RANK_CONFIG.failureThreshold), DEFAULT_LINE_RANK_CONFIG.failureThreshold, 1, 10),
    scoreGap: positiveInt(pick(['lineScoreGap', 'scoreGap'], DEFAULT_LINE_RANK_CONFIG.scoreGap), DEFAULT_LINE_RANK_CONFIG.scoreGap, 1, 100),
    latencyGapMs: positiveInt(pick(['lineLatencyGapMs', 'latencyGapMs'], DEFAULT_LINE_RANK_CONFIG.latencyGapMs), DEFAULT_LINE_RANK_CONFIG.latencyGapMs, 1, 10_000),
    latencyRatio: Number.isFinite(Number(pick(['lineLatencyRatio', 'latencyRatio'], DEFAULT_LINE_RANK_CONFIG.latencyRatio)))
      ? Math.max(1, Number(pick(['lineLatencyRatio', 'latencyRatio'], DEFAULT_LINE_RANK_CONFIG.latencyRatio)))
      : DEFAULT_LINE_RANK_CONFIG.latencyRatio,
    episodeOverlap: Number.isFinite(Number(pick(['lineEpisodeOverlap', 'episodeOverlap'], DEFAULT_LINE_RANK_CONFIG.episodeOverlap)))
      ? Math.min(1, Math.max(0, Number(pick(['lineEpisodeOverlap', 'episodeOverlap'], DEFAULT_LINE_RANK_CONFIG.episodeOverlap))))
      : DEFAULT_LINE_RANK_CONFIG.episodeOverlap,
    episodeLengthRatio: Number.isFinite(Number(pick(['lineEpisodeLengthRatio', 'episodeLengthRatio'], DEFAULT_LINE_RANK_CONFIG.episodeLengthRatio)))
      ? Math.min(1, Math.max(0, Number(pick(['lineEpisodeLengthRatio', 'episodeLengthRatio'], DEFAULT_LINE_RANK_CONFIG.episodeLengthRatio))))
      : DEFAULT_LINE_RANK_CONFIG.episodeLengthRatio
  };
}

export function isHttpUrl(url = '') {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function safeDecode(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/**
 * 站点归一化：忽略协议和默认端口，但保留非默认端口。
 * 不同端口通常代表不同服务/网关，不按同一站点自动合并。
 */
export function lineSiteKey(url = '') {
  if (!isHttpUrl(url)) return '';
  const u = new URL(String(url));
  const host = u.hostname.toLowerCase();
  const port = u.port && !['80', '443'].includes(u.port) ? `:${u.port}` : '';
  return `${host}${port}`;
}

/**
 * 首集 URL 的目录前缀。
 *
 * 例：
 *   https://cdn.example.com/a/b/123.m3u8 -> /a/b
 *   https://play.example.com/play?url=x  -> /play
 *   https://cdn.example.com/               -> null（只有根路径，不把整个 host 当同一前缀）
 *
 * query/hash 不参与判定：签名参数和播放页参数经常变化，但 path 前缀仍能说明是否同一套 CMS/CDN 目录。
 */
export function linePathPrefix(url = '') {
  if (!isHttpUrl(url)) return '';
  const u = new URL(String(url));
  const decoded = safeDecode(u.pathname);
  const segments = decoded.split('/').filter(Boolean);
  if (!segments.length) return '';

  if (decoded.endsWith('/')) return `/${segments.join('/')}`;
  if (segments.length === 1) return `/${segments[0]}`;
  return `/${segments.slice(0, -1).join('/')}`;
}

/** 合并分组键：同一 host:port 且首集目录前缀相同。 */
export function lineGroupKey(url = '') {
  const site = lineSiteKey(url);
  const prefix = linePathPrefix(url);
  if (!site || !prefix) return '';
  return `${site}\u0000${prefix}`;
}

export function episodeIdentity(episode, index = 0) {
  const raw = String(episode?.name ?? '').trim() || `第${index + 1}集`;
  // 与 T4 渲染层 sanitizeName 的分隔符规则保持一致，避免同名但带 #/$ 的集在合并时被误判成两条。
  return raw.replace(/[#$]/g, ' ').trim() || `第${index + 1}集`;
}

function finiteNonNegative(value) {
  // Number(null) === 0，但“没有延迟字段”不能被当成 0ms 测速结果。
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function integerNonNegative(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function normalizeSniff(value) {
  const s = String(value || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'm3u8' || s === 'media' || s === 'playable') return 'playable';
  if (s === 'page' || s === 'needs-parse' || s === 'parse') return 'page';
  if (s === 'error' || s === 'timeout') return s;
  if (s === 'client' || s === 'needs-client' || s === 'unsupported') return s;
  return s;
}

const DIRECT_HISTORY_KEYS = [
  'latencyMs', 'ms', 'playMs', 'ttfbMs', 'durationMs',
  'failures', 'failCount', 'consecutiveFailures', 'playFailCount', 'errorCount',
  'sniff', 'sniffResult', 'sniffKind', 'error', 'lastError', 'ok', 'status'
];

function readHistory(line = {}, history, index = 0, keys = []) {
  if (!history) return {};

  // 调用方也可能直接把“当前线路的历史行”传进来；只有明确带证据字段时才按行数据处理，
  // 避免把 `{ 线路名: { ... } }` 这种映射误当成一条历史。
  if (
    typeof history === 'object'
    && !Array.isArray(history)
    && !(history instanceof Map)
    && DIRECT_HISTORY_KEYS.some((key) => history[key] !== undefined)
  ) {
    return history;
  }

  const candidates = [
    ...keys,
    line?.lineKey,
    line?.stateKey,
    line?.cacheKey,
    line?.key,
    line?.name,
    line?.originalName,
    line?.firstUrl,
    line?.url,
    String(index)
  ].filter((x) => x !== undefined && x !== null && x !== '');

  if (typeof history === 'function') {
    try {
      const result = history({ line, index, sourceId: line?.sourceId, vodId: line?.vodId });
      return result && typeof result === 'object' ? result : {};
    } catch {
      return {};
    }
  }

  if (history instanceof Map) {
    for (const key of candidates) {
      const value = history.get(key);
      if (value && typeof value === 'object') return value;
    }
    return {};
  }

  if (Array.isArray(history)) {
    return history[index] && typeof history[index] === 'object' ? history[index] : {};
  }

  if (typeof history === 'object') {
    for (const key of candidates) {
      const value = history[key];
      if (value && typeof value === 'object') return value;
    }
  }
  return {};
}

function probeFor(probes, keys = []) {
  if (!probes) return null;
  const candidates = keys.filter(Boolean);
  if (probes instanceof Map) {
    for (const key of candidates) {
      const value = probes.get(key);
      if (value && typeof value === 'object') return value;
    }
    return null;
  }
  if (typeof probes === 'object') {
    for (const key of candidates) {
      const value = probes[key];
      if (value && typeof value === 'object') return value;
    }
  }
  return null;
}

function sniffFromProbe(probe) {
  if (!probe) return '';
  if (probe.kind) return normalizeSniff(probe.kind);
  if (probe.ok === true && probe.contentType) {
    const ct = String(probe.contentType).toLowerCase();
    if (/mpegurl|m3u8/.test(ct)) return 'playable';
    if (/^video\/|^audio\/|octet-stream/.test(ct)) return 'playable';
    if (/text\/html|xhtml/.test(ct)) return 'page';
  }
  if (probe.ok === false && NON_FAILURE_PROBE_STATUS.has(String(probe.status || ''))) {
    return normalizeSniff(probe.status);
  }
  return '';
}

/**
 * 把原始线路归一化为评分输入。
 * 不读取线路名之外的业务敏感字段；URL 只用于协议、host/path 和缓存键。
 */
export function buildLineEvidence(line, index = 0, context = {}) {
  const episodes = Array.isArray(line?.episodes) ? line.episodes : [];
  const firstUrl = String(
    line?.firstUrl
      ?? line?.episodes?.[0]?.url
      ?? line?.url
      ?? ''
  ).trim();
  const sourceId = String(context.sourceId || line?.sourceId || '');
  const vodId = String(context.vodId || line?.vodId || '');
  const site = lineSiteKey(firstUrl);
  const prefix = linePathPrefix(firstUrl);
  const groupKey = lineGroupKey(firstUrl);
  const name = String(line?.name || `线路${index + 1}`);
  const originalName = String(line?.originalName || line?.name || name);
  const stateKey = [sourceId, site, prefix, originalName].join('\u0000');
  const cacheKey = firstUrl || `line:${sourceId}:${vodId}:${index}:${originalName}`;

  const history = readHistory(line, context.history, index, [stateKey, cacheKey, groupKey]);
  const probe = probeFor(context.probes, [cacheKey, stateKey, firstUrl, groupKey]);

  const latencyMs = finiteNonNegative(
    history.latencyMs ?? history.ms ?? history.playMs ?? history.ttfbMs
      ?? line?.latencyMs ?? line?.ms ?? line?.playMs ?? line?.ttfbMs
      ?? probe?.ms
  );

  const explicitFailures = integerNonNegative(
    history.failures ?? history.failCount ?? history.consecutiveFailures
      ?? history.playFailCount ?? history.errorCount
      ?? line?.failures ?? line?.failCount ?? line?.consecutiveFailures
      ?? line?.playFailCount
  );

  const probeFailure = Boolean(
    probe && probe.ok === false && !NON_FAILURE_PROBE_STATUS.has(String(probe.status || ''))
  );
  const inlineFailure = line?.ok === false
    && !NON_FAILURE_PROBE_STATUS.has(String(line.status || line.errorKind || ''))
    ? 1
    : 0;
  const failureCount = Math.max(
    explicitFailures,
    probeFailure ? integerNonNegative(probe.failStreak || 1) : 0,
    inlineFailure
  );

  const sniff = normalizeSniff(
    line?.sniff ?? line?.sniffResult ?? line?.sniffKind
      ?? history.sniff ?? history.sniffResult
      ?? sniffFromProbe(probe)
  );

  const episodeCount = episodes.length || integerNonNegative(line?.episodeCount);
  const protocol = isHttpUrl(firstUrl)
    ? new URL(firstUrl).protocol.replace(':', '')
    : playScheme(firstUrl);

  const evidence = {
    index,
    sourceId,
    vodId,
    name,
    originalName,
    firstUrl,
    cacheKey,
    stateKey,
    groupKey,
    site,
    pathPrefix: prefix,
    protocol,
    episodeCount,
    latencyMs,
    failures: failureCount,
    sniff,
    probe: probe ? {
      ok: probe.ok !== false,
      status: probe.status || '',
      ms: finiteNonNegative(probe.ms),
      bytes: integerNonNegative(probe.bytes),
      kind: probe.kind || '',
      error: String(probe.error || '')
    } : null,
    lastError: String(history.lastError ?? history.error ?? line?.error ?? probe?.error ?? '')
  };

  const score = scoreLineEvidence(evidence, context.config);
  return { ...evidence, ...score };
}

/**
 * 单条线路评分。分数越高越靠前；它只表达测速/失败/弱证据，不改变线路名。
 */
export function scoreLineEvidence(evidence = {}, config = {}) {
  const threshold = positiveInt(config.failureThreshold, DEFAULT_LINE_RANK_CONFIG.failureThreshold, 1, 10);
  const latency = finiteNonNegative(evidence.latencyMs);
  const failures = integerNonNegative(evidence.failures);
  const episodes = integerNonNegative(evidence.episodeCount);
  const sniff = normalizeSniff(evidence.sniff);

  let score = 0;
  const reasons = [];

  if (latency !== null) {
    // 0ms 给 100 分，5s 及以上给 0 分；线性映射但只用于排序，不对外宣称真实带宽。
    const speedScore = Math.round(100 * (1 - Math.min(latency, 5000) / 5000) * 10) / 10;
    score += speedScore;
    reasons.push(`首包约${Math.round(latency)}ms`);
  } else {
    reasons.push('无首包延迟证据');
  }

  if (failures > 0) {
    const failurePenalty = Math.min(failures, 4) * 25;
    score -= failurePenalty;
    reasons.push(`连续失败${failures}次`);
  } else if (evidence.probe?.ok === true) {
    reasons.push('首包可达');
  }

  if (sniff) {
    if (sniff === 'playable') {
      score += 3;
      reasons.push('嗅探为可播媒体');
    } else if (sniff === 'page') {
      score -= 2;
      reasons.push('首包/嗅探为播放页，仍可能需要解析');
    } else if (sniff === 'error' || sniff === 'timeout') {
      score -= 1;
      reasons.push(`嗅探${sniff === 'timeout' ? '超时' : '失败'}`);
    } else if (sniff === 'unsupported' || sniff === 'client' || sniff === 'needs-client') {
      reasons.push('需专用客户端或解析，不计为网络故障');
    } else {
      reasons.push(`嗅探结果${sniff}`);
    }
  }

  // 集数只给很小的权重，避免“集数多”被误当成“播放更快”；它主要在其它分数完全相同时参与展示。
  const episodeBonus = Math.min(episodes, 100) * 0.02;
  score += episodeBonus;
  if (episodes > 0) reasons.push(`集数${episodes}`);
  if (evidence.protocol) reasons.push(`协议${evidence.protocol}`);

  const hasSpeed = latency !== null;
  const hasFailure = failures > 0;
  const unavailable = failures >= threshold;
  const strongProbe = Boolean(
    evidence.probe?.ok === true
      && (evidence.probe.bytes > 0 || evidence.probe.status === 206 || evidence.probe.status === 200)
  );

  let confidence = 'low';
  if (unavailable || (hasSpeed && strongProbe)) confidence = 'high';
  else if (hasSpeed || hasFailure || sniff) confidence = 'medium';

  return {
    score: Math.round(score * 10) / 10,
    reason: reasons.join('；'),
    confidence,
    latencyMs: latency,
    failures,
    episodeCount: episodes,
    sniff,
    rankable: hasSpeed || hasFailure,
    unavailable,
    failureThreshold: threshold
  };
}

function compareByLatency(a, b, config) {
  const aMs = finiteNonNegative(a.latencyMs);
  const bMs = finiteNonNegative(b.latencyMs);
  if (aMs === null || bMs === null) return 0;
  const faster = aMs <= bMs ? aMs : bMs;
  const slower = aMs <= bMs ? bMs : aMs;
  const gap = slower - faster;
  if (gap < config.latencyGapMs) return 0;
  if (slower / Math.max(1, faster) < config.latencyRatio) return 0;
  return aMs <= bMs ? -1 : 1;
}

/**
 * 稳定排序。
 *
 * 关键保守规则：
 * - 连续失败达到阈值的线路固定后置；
 * - 双方都没有速度/失败证据时保持原序；
 * - 只有一方有速度证据时，不把“没测过”的一方当作慢线路压后；
 * - 延迟差异不明显或总分差低于阈值时，也保持原序，减少壳子记忆与播放 flag 抖动。
 */
export function rankLineEvidence(evidences = [], config = {}) {
  const cfg = normalizeLineRankConfig({ ...config, t4: undefined, repo: undefined });
  const indexed = evidences.map((evidence, index) => ({
    ...evidence,
    index: Number.isInteger(evidence.index) ? evidence.index : index
  }));

  indexed.sort((a, b) => {
    if (a.index === b.index) return 0;

    if (a.unavailable !== b.unavailable) {
      return a.unavailable ? 1 : -1;
    }

    if (!a.rankable && !b.rankable) return a.index - b.index;

    // 未测线路不因为“缺证据”而被系统性后置；只有明确失败阈值已经在上面处理。
    if (a.rankable !== b.rankable) return a.index - b.index;

    const latencyOrder = compareByLatency(a, b, cfg);
    if (latencyOrder) return latencyOrder;

    if (Math.abs(a.score - b.score) >= cfg.scoreGap) {
      return b.score - a.score;
    }
    return a.index - b.index;
  });

  const decisions = indexed.map((evidence, to) => ({
    index: evidence.index,
    to,
    from: evidence.index,
    changed: evidence.index !== to,
    score: evidence.score,
    reason: evidence.reason,
    unavailable: evidence.unavailable
  }));

  return {
    lines: indexed,
    decisions,
    changed: decisions.some((d) => d.changed)
  };
}

function episodeSet(line) {
  const episodes = Array.isArray(line?.episodes) ? line.episodes : [];
  return new Set(episodes.map((ep, i) => episodeIdentity(ep, i)));
}

function episodeSimilarity(a, b, config) {
  const aNames = episodeSet(a);
  const bNames = episodeSet(b);
  if (!aNames.size || !bNames.size) return 0;

  let overlap = 0;
  for (const name of bNames) if (aNames.has(name)) overlap += 1;
  const union = aNames.size + bNames.size - overlap;
  const lengthRatio = Math.min(aNames.size, bNames.size) / Math.max(aNames.size, bNames.size);
  const overlapRatio = overlap / Math.max(aNames.size, bNames.size);

  if (overlapRatio < config.episodeOverlap) return 0;
  if (lengthRatio < config.episodeLengthRatio) return 0;
  // Jaccard 也检查，防止两个大集合只是共享少量常见集名。
  if (union && overlap / union < config.episodeOverlap * 0.5) return 0;
  return overlapRatio;
}

function originalLineName(line) {
  return String(line?.originalName || line?.name || '').trim();
}

/**
 * 猫源等适配器的播放 flag 可能是线路名，也可能由源数据显式提供。
 * 合并前的每一集都要记住自己来自哪条源线路；不能只保留合并后的展示名。
 */
function sourceLineFlag(line, episode = {}) {
  return String(
    episode?.playFlag
      ?? episode?.flag
      ?? line?.playFlag
      ?? line?.flag
      ?? originalLineName(line)
  ).trim();
}

function mergeLineName(baseName, otherNames) {
  const safe = (name) => String(name || '').replace(/[#$]/g, ' ').replace(/\s+/g, ' ').trim();
  const base = safe(baseName) || '线路';
  if (!otherNames.length) return base;
  const labels = otherNames.map(safe).filter(Boolean);
  if (!labels.length) return base;
  return `${base}（合并：${labels.join('、')}）`;
}

function mergeEpisodeList(lines, indexes, evidences) {
  const episodes = [];
  const exactKeys = new Set();
  let exactDuplicates = 0;
  let sameNameAlternativeUrls = 0;
  const names = new Map();

  // 强线路的集数顺序作为主顺序；其它线路的独有地址继续追加。
  const ordered = indexes.slice().sort((a, b) => {
    const scoreDiff = (evidences[b]?.score || 0) - (evidences[a]?.score || 0);
    return scoreDiff || a - b;
  });

  for (const lineIndex of ordered) {
    const line = lines[lineIndex];
    const sourceEpisodes = Array.isArray(line?.episodes) ? line.episodes : [];
    sourceEpisodes.forEach((episode, episodeIndex) => {
      const name = episodeIdentity(episode, episodeIndex);
      const url = String(episode?.url ?? '');
      const exactKey = `${name}\u0000${url}`;
      if (exactKeys.has(exactKey)) {
        exactDuplicates += 1;
        return;
      }

      exactKeys.add(exactKey);
      if (names.has(name)) sameNameAlternativeUrls += 1;
      names.set(name, (names.get(name) || 0) + 1);
      const sourceFlag = sourceLineFlag(line, episode);
      episodes.push({
        ...episode,
        name,
        url,
        // 合并后线路名会变成“A（合并：B）”，但生成 play 端点时仍要保留每集来源 flag，
        // 否则猫源/解析型源会把 B 的集地址错误地按 A 的线路标识请求。
        flag: sourceFlag,
        playFlag: sourceFlag,
        sourceIndex: lineIndex
      });
    });
  }

  return {
    episodes,
    exactDuplicates,
    sameNameAlternativeUrls
  };
}

/**
 * 合并同站点、同 path 前缀且集名集合高度重合的线路。
 * 有失败证据的线路不参与自动合并，确保故障线路仍作为独立条目留在末尾。
 */
export function mergeLineGroups(lines = [], evidences = [], config = {}) {
  const cfg = normalizeLineRankConfig({ ...config, t4: undefined, repo: undefined });
  if (!cfg.merge) {
    return { lines: lines.map((line) => ({ line, evidence: null })), groups: [] };
  }

  const byGroup = new Map();
  lines.forEach((line, index) => {
    const ev = evidences[index];
    if (!ev?.groupKey) return;
    if (ev.failures > 0 || ev.unavailable) return;
    if (!byGroup.has(ev.groupKey)) byGroup.set(ev.groupKey, []);
    byGroup.get(ev.groupKey).push(index);
  });

  const groups = [];
  const mergedIndexes = new Set();

  for (const [groupKey, indexes] of byGroup) {
    if (indexes.length < 2) continue;

    const parent = new Map(indexes.map((i) => [i, i]));
    const find = (x) => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = x;
      while (parent.get(cur) !== root) {
        const next = parent.get(cur);
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    const union = (a, b) => parent.set(find(a), find(b));

    for (let i = 0; i < indexes.length; i += 1) {
      for (let j = i + 1; j < indexes.length; j += 1) {
        const a = indexes[i];
        const b = indexes[j];
        if (episodeSimilarity(lines[a], lines[b], cfg) > 0) union(a, b);
      }
    }

    const clusters = new Map();
    for (const index of indexes) {
      const root = find(index);
      if (!clusters.has(root)) clusters.set(root, []);
      clusters.get(root).push(index);
    }

    for (const cluster of clusters.values()) {
      if (cluster.length < 2) continue;
      cluster.forEach((i) => mergedIndexes.add(i));
      const bestIndex = cluster.slice().sort((a, b) => {
        const scoreDiff = (evidences[b]?.score || 0) - (evidences[a]?.score || 0);
        return scoreDiff || a - b;
      })[0];
      const base = lines[bestIndex];
      const names = cluster.map((i) => originalLineName(lines[i]));
      const otherNames = cluster.filter((i) => i !== bestIndex).map((i) => originalLineName(lines[i]));
      const { episodes, exactDuplicates, sameNameAlternativeUrls } = mergeEpisodeList(lines, cluster, evidences);
      const mergedName = mergeLineName(originalLineName(base), otherNames);
      const baseFlag = sourceLineFlag(base);
      const mergedLine = {
        ...base,
        name: mergedName,
        originalName: originalLineName(base),
        flag: baseFlag,
        playFlag: baseFlag,
        episodes,
        mergedFrom: names,
        mergedIndexes: cluster,
        mergeStats: {
          exactDuplicates,
          sameNameAlternativeUrls,
          episodeCount: episodes.length
        }
      };
      groups.push({
        groupKey,
        indexes: cluster,
        name: mergedName,
        fromNames: names,
        episodeCount: episodes.length,
        exactDuplicates,
        sameNameAlternativeUrls
      });
      lines[bestIndex] = mergedLine;
      for (const index of cluster) {
        if (index !== bestIndex) lines[index] = null;
      }
    }
  }

  const output = [];
  lines.forEach((line, index) => {
    if (!line) return;
    const isMerged = Boolean(line.mergedFrom);
    output.push({
      line,
      evidence: isMerged
        ? {
            ...evidences[index],
            name: line.name,
            originalName: line.originalName,
            episodeCount: line.episodes.length,
            mergedFrom: line.mergedFrom,
            score: Math.max(...line.mergedIndexes.map((i) => evidences[i]?.score || 0)),
            reason: `同站同路径前缀合并${line.mergedIndexes.length}条；${evidences[line.mergedIndexes[0]]?.reason || ''}`
          }
        : evidences[index]
    });
  });

  return { lines: output, groups };
}

/**
 * 详情线路规划的统一入口：构造证据 → 同站合并 → 稳定排序。
 * 不做网络等待；后台探测由 LineRankCache.schedule 单独执行。
 */
export function planT4Lines(rawLines = [], context = {}) {
  const config = normalizeLineRankConfig(context.config || {});
  const rawEvidences = rawLines.map((line, index) => buildLineEvidence(line, index, { ...context, config }));

  const mergeResult = mergeLineGroups(rawLines.map((line) => ({ ...line })), rawEvidences, config);
  const units = mergeResult.lines;
  const ranked = rankLineEvidence(units.map((unit) => unit.evidence), config);

  const lineByOriginalIndex = new Map();
  units.forEach((unit) => {
    if (unit.evidence) lineByOriginalIndex.set(unit.evidence.index, unit.line);
  });

  const orderedLines = ranked.lines.map((evidence) => lineByOriginalIndex.get(evidence.index)).filter(Boolean);
  const changed = ranked.changed || mergeResult.groups.length > 0;

  return {
    config,
    lines: orderedLines,
    evidences: ranked.lines,
    rawEvidences,
    mergeGroups: mergeResult.groups,
    rank: { changed: ranked.changed, decisions: ranked.decisions },
    changed
  };
}

function classifyProbeError(error) {
  const message = String(error?.message || error || 'probe failed');
  if (/abort|timeout|timed out|超时/i.test(message)) return 'timeout';
  const httpMatch = /HTTP\s+(\d{3})/i.exec(message);
  if (httpMatch) return `http_${httpMatch[1]}`;
  return 'error';
}

function classifyPacket(status, contentType, text, bytes) {
  const ct = String(contentType || '').toLowerCase();
  if (/mpegurl|m3u8/i.test(ct) || /^\s*#EXTM3U/i.test(String(text || ''))) return 'm3u8';
  if (/text\/html|xhtml/i.test(ct) || /^\s*<(!doctype|html|head|body)/i.test(String(text || ''))) return 'page';
  if (/^video\/|^audio\/|octet-stream/i.test(ct) || bytes > 0) return 'media';
  return 'empty';
}

/**
 * 只取首包：复用 safe-fetch 的 SSRF、手动重定向、字节上限和本机回环例外。
 * 不下载完整视频；m3u8 也只读取前 4KB，不继续拉分片。
 */
export async function probeFirstPacket(url, { timeout = 1000, maxBytes = 4096 } = {}) {
  const started = Date.now();
  const target = String(url || '');
  try {
    const result = await fetchPrefix(target, {
      timeout,
      maxBytes,
      maxRedirects: 4,
      acceptHttpErrors: true,
      trustedPrivate: true
    });
    const ok = result.status >= 200 && result.status < 300;
    return {
      ok,
      status: result.status,
      ms: Date.now() - started,
      bytes: result.bytes || 0,
      contentType: result.contentType || '',
      kind: classifyPacket(result.status, result.contentType, result.text, result.bytes),
      url: result.url,
      error: ok ? '' : `HTTP ${result.status}`
    };
  } catch (error) {
    return {
      ok: false,
      status: classifyProbeError(error),
      ms: Date.now() - started,
      bytes: 0,
      contentType: '',
      kind: '',
      url: target,
      error: String(error?.message || error)
    };
  }
}

/**
 * 进程内线路探测缓存。
 * TTL、并发、总预算和单请求超时都来自保守配置；缓存未命中不阻塞详情响应。
 */
export class LineRankCache {
  constructor(options = {}) {
    this.config = normalizeLineRankConfig(options);
    this.ttlMs = this.config.ttlMs;
    this.concurrency = this.config.concurrency;
    this.budgetMs = this.config.budgetMs;
    this.probeTimeoutMs = this.config.probeTimeoutMs;
    this.now = options.now || Date.now;
    this.probe = options.probe || probeFirstPacket;
    this.entries = new Map();
    this.inflight = new Map();
    this.idle = Promise.resolve();
  }

  freshEntry(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  snapshot() {
    const result = new Map();
    for (const [key, entry] of this.entries) {
      if (this.freshEntry(key)) result.set(key, { ...entry });
    }
    return result;
  }

  async probeEvidence(evidence, { timeout = this.probeTimeoutMs } = {}) {
    const key = evidence.cacheKey;
    const fresh = this.freshEntry(key);
    if (fresh) return fresh;

    const existing = this.inflight.get(key);
    if (existing) return existing;

    const task = (async () => {
      const started = this.now();
      const result = await this.probe(evidence.firstUrl, { timeout, maxBytes: 4096 });
      const previous = this.entries.get(key);
      const previousFresh = previous && this.now() - previous.at < this.ttlMs;
      const failureStatus = !result.ok
        && !NON_FAILURE_PROBE_STATUS.has(String(result.status || ''));
      const failStreak = result.ok
        ? 0
        : failureStatus
          ? (previousFresh ? integerNonNegative(previous.failStreak) + 1 : 1)
          : (previousFresh ? integerNonNegative(previous.failStreak) : 0);

      const entry = {
        ...result,
        at: this.now(),
        failStreak,
        lineKey: evidence.stateKey || '',
        groupKey: evidence.groupKey || ''
      };
      this.entries.set(key, entry);
      this.inflight.delete(key);
      return entry;
    })();

    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }

  async probeAll(evidences = []) {
    const candidates = evidences.filter((evidence) => {
      if (!evidence?.firstUrl || !isHttpUrl(evidence.firstUrl)) return false;
      if (this.freshEntry(evidence.cacheKey)) return false;
      if (this.inflight.has(evidence.cacheKey)) return false;
      return true;
    });

    if (!candidates.length) return [];
    const started = this.now();
    let cursor = 0;

    const worker = async () => {
      while (cursor < candidates.length) {
        const elapsed = this.now() - started;
        if (elapsed >= this.budgetMs) return;
        const evidence = candidates[cursor++];
        const remaining = this.budgetMs - elapsed;
        // 剩余预算不足 50ms 时也不要人为抬高到 50ms；1ms 超时只用于尽快放弃。
        const timeout = Math.max(1, Math.min(this.probeTimeoutMs, remaining));
        await this.probeEvidence(evidence, { timeout }).catch(() => null);
      }
    };

    const workerCount = Math.min(this.concurrency, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, worker));
    return candidates;
  }

  /** 后台补测：调用方不 await；任何探测异常都不能影响 T4 详情。 */
  schedule(evidences = []) {
    const task = this.probeAll(evidences).catch(() => []);
    this.idle = this.idle.then(() => task).catch(() => {});
    return task;
  }

  whenIdle() {
    return this.idle;
  }

  clear() {
    this.entries.clear();
    this.inflight.clear();
    this.idle = Promise.resolve();
  }
}
