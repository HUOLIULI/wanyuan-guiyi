/**
 * Catvod（猫源宿主/bundle/适配器）失败的修源判定。
 *
 * V2 裁决：猫源的可修复面只在「宿主进程、bundle 下载与信任、站点表刷新、
 * 已声明的 find/replace 补丁」这一层。绝不生成或改写猫源业务代码，也不把
 * DNS/超时/502 这类网络故障包装成「已修复」；网络类走退避复测，连续失败
 * 由调用方执行停用/隔离并给出可行动说明。
 *
 * 本文件只有纯判定与记录工厂：不 import catvod 宿主（架构上 ai 不能依赖
 * server/catvod），真正的动作由 src/repair/catvod-host.js 执行并注入。
 */
import { Cause, networkCode } from './triage.js';

export const CATVOD_ENGINE = 'catvod';

/** 宿主级动作白名单。除此之外的任何「改代码/改解析规则」都不允许。 */
export const HOST_ACTIONS = Object.freeze({
  REDOWNLOAD: 'redownload-bundle',
  REFRESH_SITES: 'refresh-sites',
  RESTART: 'restart-host',
  REAPPLY_PATCHES: 'reapply-known-patches'
});

export const CATVOD_KINDS = Object.freeze({
  NETWORK: 'network',
  TRANSPORT_DIGEST: 'transport-digest',
  TRUST_DIGEST: 'trust-digest',
  HOST_START: 'host-start-failed',
  EMPTY_SITES: 'empty-sites',
  CONFIG: 'config-error',
  ADAPTER: 'adapter-error',
  UPSTREAM_DATA: 'upstream-data-error',
  UNKNOWN: 'unknown'
});

const NETWORK_RE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|UND_ERR|fetch failed|socket hang up|超时|timeout|timed?\s*out|502|503|504|429|DNS|域名解析|连接被拒|网络/i;
const START_RE = /猫源启动失败|启动超时|进程退出（code|进程退出码|EADDRINUSE|address already in use|spawn\s+\w+\s+EAGAIN|宿主(启动|进程)/i;
const DIGEST_MD5_RE = /传输校验失败|CAT_MD5_MISMATCH|同源 md5/i;
const DIGEST_TRUST_RE = /执行摘要与首次信任不一致|摘要不一致|CAT_TRUST_MISMATCH|信任闸|未放行/i;
const EMPTY_SITES_RE = /站点表(为空|没有)|站点列表(为空|没有)|没有解析出站点|解析到\s*0\s*个站点|站点数为\s*0|no sites|sites?\s*(is\s*)?empty/i;
const CONFIG_RE = /缺少 hostId|缺少 key|宿主未初始化|猫源已禁用|缺少分类|缺少搜索关键词|缺少播放 id|缺少影片 id/i;
const ADAPTER_RE = /未找到影片|未找到播放|未返回播放地址|播放地址为空|parse|解析失败|JSON/i;

/** 猫源条目判定：engine 精确为 catvod（历史别名/大小写在注册时已归一）。 */
export function isCatvodEntry(entry) {
  return String(entry?.engine || '').toLowerCase() === CATVOD_ENGINE;
}

export function hostIdOf(entry) {
  const raw = entry?.raw && typeof entry.raw === 'object' ? entry.raw : {};
  return String(raw.hostId || raw.host || entry?.hostId || '');
}

function errorText(input = {}) {
  const parts = [
    input.error,
    input.message,
    input.probe?.error,
    input.probe?.lastError,
    input.healthRow?.error,
    input.healthRow?.playError,
    input.extra?.message
  ];
  return parts.filter(Boolean).map((x) => String(x)).join('\n');
}

function hasCode(input, code) {
  return input.code === code || input.extra?.code === code;
}

/**
 * 把一次猫源失败归到具体宿主级原因。
 * @param {object} input {entry, probe, error, code, extra, healthRow, host, attempts}
 * @returns {{kind:string, cause:string, network:boolean, title:string, detail:string,
 *            actions:string[], recommendation:object|null, evidence:string[]}}
 */
export function classifyCatvodFailure(input = {}) {
  const text = errorText(input);
  const evidence = [];
  const add = (label, value) => evidence.push(`${label}: ${String(value).slice(0, 220)}`);
  if (input.probe?.stage) add('stage', input.probe.stage);
  if (input.probe?.status) add('status', input.probe.status);
  if (input.healthRow?.at) add('healthAt', input.healthRow.at);
  if (input.attempts) add('attempts', input.attempts);

  const host = input.host && typeof input.host === 'object' ? input.host : null;
  const patchCount = Array.isArray(host?.patch) ? host.patch.length : 0;
  if (patchCount) add('knownPatches', patchCount);

  // 1) 信任/传输摘要：必须最先判，否则启动超时/网络字样会把它吞成网络故障。
  if (hasCode(input, 'CAT_TRUST_MISMATCH') || DIGEST_TRUST_RE.test(text)) {
    const rawChanged = input.extra?.rawChanged;
    const patchNote = rawChanged === false && patchCount
      ? `上游本体未变、差异来自本机已声明的 ${patchCount} 条 find/replace 补丁；重下会重新应用补丁，但摘要仍需人工放行（信任闸不能自动绕过）。`
      : '猫源 bundle 摘要与首次信任不一致，可能是作者更新、本地补丁或缓存被改动；未放行前不会覆盖缓存或重启进程。';
    return {
      kind: CATVOD_KINDS.TRUST_DIGEST,
      cause: Cause.SOURCE,
      network: false,
      title: '猫源 bundle 摘要不符，需要人工确认放行',
      detail: `${text.slice(0, 400)}\n${patchNote}`.trim(),
      // 允许尝试「重新应用已知补丁」这一宿主动作；真正写盘仍被信任闸拦住，
      // 执行结果会是 blocked-approval，而不是伪装成功。
      actions: patchCount ? [HOST_ACTIONS.REAPPLY_PATCHES] : [],
      recommendation: {
        type: 'approve-bundle',
        label: '去猫源管理填写原因并放行新版本',
        method: 'POST',
        path: `/api/v1/cat/hosts/${encodeURIComponent(hostIdOf(input.entry) || input.extra?.hostId || '')}/trust/approve`,
        body: { reason: '', by: 'admin' }
      },
      evidence
    };
  }

  if (hasCode(input, 'CAT_MD5_MISMATCH') || DIGEST_MD5_RE.test(text)) {
    return {
      kind: CATVOD_KINDS.TRANSPORT_DIGEST,
      cause: Cause.SITE,
      network: false,
      title: '猫源下载摘要不符（传输损坏或源站异常）',
      detail: `${text.slice(0, 400)}\n可尝试强制重下一次；若仍不一致，需检查源地址、网络链路或源站是否被替换。`,
      actions: [HOST_ACTIONS.REDOWNLOAD],
      recommendation: {
        type: 'retry-download',
        label: '强制重新下载 bundle',
        method: 'POST',
        path: `/api/v1/sources/${encodeURIComponent(input.entry?.id || '')}/repair-catvod`,
        body: { action: HOST_ACTIONS.REDOWNLOAD }
      },
      evidence
    };
  }

  // 2) 宿主进程启动失败（端口占用、runner 崩溃、启动超时）。
  if (START_RE.test(text)) {
    return {
      kind: CATVOD_KINDS.HOST_START,
      cause: Cause.UNKNOWN,
      network: false,
      title: '猫源宿主进程启动失败',
      detail: `${text.slice(0, 400)}\n已允许的宿主级动作只有「重启进程」；重启仍失败时，请查看宿主日志与端口占用，不能通过改写站点代码解决。`,
      actions: [HOST_ACTIONS.RESTART],
      recommendation: {
        type: 'restart-host',
        label: '重启猫源宿主进程',
        method: 'POST',
        path: `/api/v1/sources/${encodeURIComponent(input.entry?.id || '')}/repair-catvod`,
        body: { action: HOST_ACTIONS.RESTART }
      },
      evidence
    };
  }

  // 3) 站点表为空：先强制刷新 /config，再考虑重下与重启（顺序由执行器控制）。
  const emptySites = EMPTY_SITES_RE.test(text)
    || Number(input.probe?.sites ?? input.hostStatus?.sites) === 0;
  if (emptySites) {
    return {
      kind: CATVOD_KINDS.EMPTY_SITES,
      cause: Cause.SOURCE,
      network: false,
      title: '猫源站点表为空或未解析出站点',
      detail: `${text.slice(0, 400)}\n先显式刷新站点表；仍为空时再重下 bundle 并重启。若上游本身下线或需要 App 注入环境，宿主修复也无法保证恢复。`,
      actions: [HOST_ACTIONS.REFRESH_SITES, HOST_ACTIONS.REDOWNLOAD, HOST_ACTIONS.RESTART],
      recommendation: {
        type: 'refresh-sites',
        label: '刷新猫源站点表（必要时重下/重启）',
        method: 'POST',
        path: `/api/v1/sources/${encodeURIComponent(input.entry?.id || '')}/repair-catvod`,
        body: { action: HOST_ACTIONS.REFRESH_SITES }
      },
      evidence
    };
  }

  // 4) 网络类：DNS/超时/502 等。不做任何「修复规则」尝试，按连续失败决定隔离。
  const netCode = networkCode(input.error || input.probe?.error || {}) || '';
  const isNetwork = NETWORK_RE.test(text)
    || /^(UPSTREAM_TIMEOUT|UPSTREAM_HTTP)$/.test(String(input.code || input.extra?.code || ''))
    || ['ENOTFOUND', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ECONNRESET'].includes(netCode);
  if (isNetwork) {
    const dnsLike = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|getaddrinfo|DNS|域名解析/i.test(text) || netCode === 'ENOTFOUND';
    return {
      kind: CATVOD_KINDS.NETWORK,
      cause: dnsLike ? Cause.SITE : Cause.UNKNOWN,
      network: true,
      title: '猫源网络不可达或超时',
      detail: `${text.slice(0, 400)}\n这是网络/源站侧故障，重下 bundle、重启进程或改解析规则都不能保证恢复；首次失败先退避复测，连续两次仍失败会自动隔离停用并保留原因。`,
      actions: [],
      recommendation: {
        type: 'isolate-after-retry',
        label: '退避后复测；连续失败则隔离停用',
        method: 'POST',
        path: `/api/v1/sources/${encodeURIComponent(input.entry?.id || '')}/repair-catvod`,
        body: { isolate: true }
      },
      evidence
    };
  }

  // 5) 猫源配置缺失（hostId/key/宿主未注册）：宿主动作修不了配置错误。
  if (CONFIG_RE.test(text)) {
    return {
      kind: CATVOD_KINDS.CONFIG,
      cause: Cause.SOURCE,
      network: false,
      title: '猫源条目配置不完整或宿主被禁用',
      detail: `${text.slice(0, 400)}\n需要重新导入该猫源站点或在猫源管理中启用对应宿主；不允许 AI 凭空补 hostId/key。`,
      actions: [],
      recommendation: { type: 'manual-config', label: '重新导入猫源或启用宿主', path: '/#tvbox', method: 'GET' },
      evidence
    };
  }

  // 6) 适配器/站点数据错误：例如详情/播放为空、站点下架。V2 不做参数级自愈。
  if (ADAPTER_RE.test(text) || input.probe?.stage === 'play' || input.probe?.stage === 'detail') {
    return {
      kind: CATVOD_KINDS.ADAPTER,
      cause: Cause.SOURCE,
      network: false,
      title: '猫源适配器或上游返回异常',
      detail: `${text.slice(0, 400)}\n宿主进程与 bundle 可能正常，但站点接口/播放数据已变化；按当前裁决不做参数级自动改写，可尝试刷新站点表/重下 bundle 后复测，仍失败需人工更新源或移除。`,
      actions: [HOST_ACTIONS.REFRESH_SITES],
      recommendation: {
        type: 'retest-or-update',
        label: '刷新站点表并复测；无效则人工更新/移除',
        method: 'POST',
        path: `/api/v1/sources/${encodeURIComponent(input.entry?.id || '')}/repair-catvod`,
        body: { action: HOST_ACTIONS.REFRESH_SITES }
      },
      evidence
    };
  }

  return {
    kind: CATVOD_KINDS.UNKNOWN,
    cause: Cause.UNKNOWN,
    network: false,
    title: '猫源失败原因不足，保守不自动改宿主',
    detail: `未匹配到可执行的宿主级动作：${text.slice(0, 300) || '（无错误详情）'}`,
    actions: [],
    recommendation: { type: 'retest', label: '先重测并保留错误详情', method: 'POST', path: `/api/v1/sources/${encodeURIComponent(input.entry?.id || '')}/test` },
    evidence
  };
}

/**
 * 网络故障是否达到「停用/隔离」阈值。
 * 第一次可能只是瞬时抖动，退避后第二次仍失败才自动隔离；显式 forceIsolate
 * （用户点「立即隔离」或测试）不受次数限制。
 */
export function isolationDecision({ classification = {}, attempts = 1, force = false } = {}) {
  if (classification.kind !== CATVOD_KINDS.NETWORK) return { isolate: false, reason: '', note: '' };
  const n = Math.max(1, Number(attempts) || 1);
  if (!force && n < 2) {
    return {
      isolate: false,
      reason: '',
      note: `第 ${n} 次网络失败，先退避复测；连续 2 次仍不可达再隔离`
    };
  }
  return {
    isolate: true,
    reason: 'quarantine',
    by: 'ai-repair',
    note: force
      ? '人工确认网络故障，立即隔离'
      : `连续 ${n} 次宿主修复判定网络不可达，自动隔离停用`
  };
}

/** 执行器结果归一为历史记录的最终状态。 */
export function normalizeRunResult(executorResult = {}, { isolated = false, verified = false } = {}) {
  if (isolated) return 'isolated-network';
  if (executorResult.result === 'approval') return 'blocked-approval';
  if (executorResult.result === 'network') return 'network';
  if (executorResult.result === 'failed') return 'failed';
  if (verified) return 'verified';
  if (executorResult.ok) return 'repaired';
  if (executorResult.result === 'no-action') return 'skipped';
  return 'failed';
}

/**
 * 组装写入 AI 队列 runs[] 的结构化记录。字段固定，前端与测试按这份契约读取。
 * 耗时由调用方传入；任何一步异常都要进 error，不允许吞掉。
 */
export function buildCatvodRun(input = {}) {
  const {
    entry = {},
    classification = {},
    actions = [],
    startedAt = Date.now(),
    finishedAt = Date.now(),
    result = 'unknown',
    before = null,
    after = null,
    error = '',
    recommendation = null,
    isolated = false,
    verified = false,
    dryRun = false
  } = input;
  const at = new Date(startedAt).toISOString();
  return {
    at,
    durationMs: Math.max(0, Number(finishedAt) - Number(startedAt) || 0),
    engine: CATVOD_ENGINE,
    repairKind: 'host',
    sourceId: String(entry.id || ''),
    sourceName: String(entry.name || ''),
    hostId: hostIdOf(entry),
    key: String(entry.raw?.key || ''),
    cause: classification.cause || Cause.UNKNOWN,
    kind: classification.kind || CATVOD_KINDS.UNKNOWN,
    title: classification.title || '',
    detail: classification.detail || '',
    evidence: Array.isArray(classification.evidence) ? classification.evidence : [],
    actions: actions.map((a) => ({
      name: a.name || a.action || '',
      label: a.label || HOST_ACTION_LABELS[a.name || a.action] || a.name || '',
      at: a.at || '',
      ms: Number(a.ms) || 0,
      ok: Boolean(a.ok),
      detail: String(a.detail || '').slice(0, 500),
      errorCode: a.errorCode || ''
    })),
    before: before ? {
      status: before.status || '',
      stage: before.stage || '',
      error: String(before.error || '').slice(0, 500),
      sites: Number(before.sites) || 0,
      enabled: before.enabled !== false,
      reason: before.reason || ''
    } : null,
    after: after ? {
      status: after.status || '',
      stage: after.stage || '',
      error: String(after.error || '').slice(0, 500),
      sites: Number(after.sites) || 0,
      // enabled 只表示「源」状态；猫源宿主进程开关另存 hostEnabled，二者不能互相顶替。
      enabled: after.enabled !== false,
      reason: after.reason || '',
      bundle: after.bundle || null,
      ...(after.hostEnabled === undefined ? {} : { hostEnabled: after.hostEnabled === true })
    } : null,
    result,
    verified: Boolean(verified),
    isolated: Boolean(isolated),
    dryRun: Boolean(dryRun),
    error: String(error || '').slice(0, 800),
    recommendation: recommendation || classification.recommendation || null,
    rollbackable: false,
    rollbackNote: '猫源宿主修复不修改采集规则；bundle 版本回退请走猫源信任历史/重新放行'
  };
}

export const HOST_ACTION_LABELS = Object.freeze({
  [HOST_ACTIONS.REDOWNLOAD]: '重新下载 bundle',
  [HOST_ACTIONS.REFRESH_SITES]: '强制刷新站点表',
  [HOST_ACTIONS.RESTART]: '重启宿主进程',
  [HOST_ACTIONS.REAPPLY_PATCHES]: '重新应用已知补丁'
});
