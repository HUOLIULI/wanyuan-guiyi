/**
 * AI 修源：
 *   诊断（探活深检，定位坏在哪一步）
 *   → 重建/补丁（结构启发式为主，可选叠加 LLM）
 *   → 回归验证（新规则必须真跑通，否则不写回）
 *   → 落盘入库（registry + gateway 失效重建）
 *   → 沉淀技能（SkillBook 记录本次补丁，供同站/同类站点复用）
 */
import { hostLabel } from '../core/http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { probeEntry } from '../repo/probe.js';
import { generateSource, verifySource } from './generator.js';
import { chatJsonResult, aiSettings, AI_SYSTEM_PROMPT } from './provider.js';
import { triageFailure, Cause } from './triage.js';

const RULE_KEYS = ['ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent'];

/** 深检一个源，并推断坏在哪个能力上。 */
export async function diagnoseSource(entry, { config = {}, keyword = '测试', logger = null, deep = true } = {}) {
  const probe = await probeEntry(entry, { config, keyword, deep, logger });
  const failing = [];
  if (probe.status !== 'alive' && probe.status !== 'slow') {
    failing.push(probe.stage === 'init' ? 'init' : 'search');
  } else if (probe.detail) {
    const caps = probe.caps || {};
    if (caps.detail && !(probe.detail.chapters > 0 || probe.detail.lines > 0)) failing.push('detail');
    if (caps.content && probe.detail.chapters > 0 && !probe.detail.contentLength) failing.push('content');
    if (caps.play && probe.detail.lines > 0 && !probe.detail.playUrl) failing.push('play');
  }
  return { ...probe, failing };
}

/**
 * 修一个源。
 * @param {object} opts {entry, registry, gateway, skills, config, keyword, dryRun, logger, client}
 */
export async function fixSource({
  entry,
  registry = null,
  gateway = null,
  skills = null,
  config = {},
  keyword = '测试',
  dryRun = false,
  logger = null,
  client = null
} = {}) {
  if (!entry) throw new AppError(ErrorCode.BAD_REQUEST, '缺少源', 400);
  const engine = String(entry.engine || '');
  if (!engine.startsWith('legado')) {
    throw new AppError(ErrorCode.UNSUPPORTED, `当前只支持修复 Legado 书源/订阅源，收到 ${engine || '未知引擎'}`, 400);
  }

  const raw = entry.raw || {};
  const before = await diagnoseSource(entry, { config, keyword, logger });
  if (!before.failing.length) {
    return { ok: true, changed: false, reason: '源当前可用，无需修复', before, patch: null };
  }

  // 先分清「站点坏了」还是「我们的规则坏了」：站点坏就只报告，不做重建
  const triage = await triageFailure({
    entry,
    probe: before,
    failing: before.failing,
    keyword,
    config,
    client,
    logger
  });
  if (!before.htmlSample && triage.htmlSample) before.htmlSample = triage.htmlSample;
  if (triage.cause === Cause.SITE) {
    logger?.warn?.('站点侧故障，跳过重建', { id: entry.id, note: triage.note });
    return {
      ok: false,
      changed: false,
      cause: Cause.SITE,
      reason: triage.note,
      before,
      triage,
      patch: null
    };
  }

  const siteUrl = raw.bookSourceUrl || raw.rssSourceUrl || entry.url || entry.file || '';
  if (!siteUrl) throw new AppError(ErrorCode.BAD_REQUEST, '源缺少站点地址，无法重建', 400);

  let rebuilt = { source: {} };
  let generatorError = '';
  try {
    rebuilt = await generateSource({
      url: siteUrl,
      searchUrl: usableSearchUrl(raw.searchUrl) ? raw.searchUrl : '',
      name: raw.bookSourceName || entry.name || '',
      mediaType: entry.mediaType || 'novel',
      keyword,
      verify: false,
      client,
      logger,
      skills
    });
  } catch (err) {
    // 结构识别失败不等于没救：站点还活着时，把真实 HTML 交给模型直接出首版规则。
    // 以前这里直接返回，AI 永远碰不到「最难修」的那批源。
    generatorError = err.message;
    logger?.warn?.('结构重建失败，尝试 AI 从零补全', { id: entry.id, error: generatorError });
  }

  let merged = mergeRules(raw, rebuilt.source);
  let verify = await verifySource(merged, { keyword });

  // 启发式仍不过，交给 LLM 兜底：最多两轮，第二轮带上第一轮失败原因和步骤，
  // 让它改「真正没过的能力」，而不是重复同一版补丁。两轮都不过就不写回。
  let usedAI = false;
  let aiAttempts = 0;
  let aiError = '';
  // 站点连不上/超时时，模型再强也没有可验证的页面，贸然补两轮只会把一次失败拖成几分钟。
  // 只有「站点活着但结构没认出来」才值得把真实 HTML 交给模型。
  const networkLike = /请求超时|请求失败|fetch failed|ECONN|ENOTFOUND|socket|连接|terminated|UND_ERR/i.test(generatorError);
  const aiCanHelp = !networkLike && Boolean(before.htmlSample || triage.htmlSample);
  let lastVerify = verify;
  if (!verify.ok && aiCanHelp && aiSettings(config).enabled) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const patched = await aiPatch(merged, {
        before: { ...before, htmlSample: before.htmlSample || triage.htmlSample || '' },
        rebuilt: rebuilt.source,
        config,
        keyword,
        attempt,
        feedback: {
          reason: lastVerify?.reason || '',
          steps: lastVerify?.steps || {},
          error: lastVerify?.error || ''
        }
      });
      // 模型没给出可用补丁（未接、网关拒绝、返回非 JSON）时不能静默：
      // 把真实原因带回队列，下一次才知道是额度/网络问题而不是规则又坏了。
      if (!patched.patch) {
        aiError = patched.error || '模型未返回可用补丁';
        aiAttempts = attempt;
        break;
      }
      aiAttempts = attempt;
      const candidate = mergeRules(merged, patched.patch);
      const second = await verifySource(candidate, { keyword });
      if (second.ok) {
        merged = candidate;
        verify = second;
        usedAI = true;
        break;
      }
      lastVerify = second;
    }
  }

  if (!verify.ok) {
    if (skills) {
      await skills.learn({
        kind: 'source',
        host: hostLabel(siteUrl),
        patch: pickRules(rebuilt.source),
        ok: false,
        note: `重建未通过：${verify.reason || '验证失败'}`,
        sourceId: entry.id || ''
      });
    }
    return {
      ok: false,
      changed: false,
      cause: Cause.SOURCE,
      reason: generatorError
        ? `结构重建失败：${generatorError}${aiError ? `；AI 未生效：${aiError}` : ''}`
        : `站点正常，但重建后仍未通过验证：${verify.reason || '验证失败'}${aiError ? `；AI 未生效：${aiError}` : ''}`,
      before,
      triage,
      verify,
      patch: null,
      usedAI,
      aiAttempts,
      aiError
    };
  }

  const patch = diffRules(raw, merged);
  if (!dryRun && registry) {
    await registry.register({
      ...entry,
      name: merged.bookSourceName || entry.name,
      raw: merged,
      origin: entry.origin || 'ai-fix'
    });
    gateway?.invalidate?.(entry.id);
  }

  if (skills) {
    await skills.learn({
      kind: 'source',
      host: hostLabel(siteUrl),
      patch: pickRules(merged),
      ok: true,
      note: usedAI ? 'AI 补丁后通过验证' : '结构重建通过验证',
      sourceId: entry.id || ''
    });
  }

  return {
    ok: true,
    changed: Object.keys(patch).length > 0,
    dryRun,
    usedAI,
    aiAttempts,
    aiError,
    reason: usedAI
      ? (generatorError ? `AI 从零补全修复成功（第 ${aiAttempts} 轮）` : `AI 补丁修复成功（第 ${aiAttempts} 轮）`)
      : (generatorError ? '结构重建失败，但原规则重新验证通过' : '规则重建修复成功'),
    cause: Cause.SOURCE,
    triage,
    before,
    after: verify,
    patch,
    source: merged
  };
}

/**
 * 合并规则块：新块整段替换旧块。
 * 逐字段合并会把源里失效的 <js> 规则留在空字段上，验证时照样超时——重建就该整块换掉。
 */
export function mergeRules(base, patch) {
  const out = { ...base };
  const source = patch || {};
  for (const key of RULE_KEYS) {
    const next = pruneEmpty(source[key]);
    if (next && Object.keys(next).length) out[key] = next;
  }
  if (source.searchUrl && !usableSearchUrl(base.searchUrl)) out.searchUrl = source.searchUrl;
  if (!out.bookSourceName && source.bookSourceName) out.bookSourceName = source.bookSourceName;
  return out;
}

/** 只保留变化的顶层键，便于前端展示“本次改了什么”。 */
export function diffRules(before, after) {
  const patch = {};
  for (const key of ['searchUrl', ...RULE_KEYS]) {
    const a = JSON.stringify(before?.[key] ?? null);
    const b = JSON.stringify(after?.[key] ?? null);
    if (a !== b) patch[key] = after[key];
  }
  return patch;
}

function pickRules(source) {
  const out = {};
  for (const key of RULE_KEYS) {
    const value = pruneEmpty(source?.[key]);
    if (value && Object.keys(value).length) out[key] = value;
  }
  if (source?.searchUrl) out.searchUrl = source.searchUrl;
  return out;
}

function pruneEmpty(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && !v.trim()) continue;
    out[k] = v;
  }
  return out;
}

function usableSearchUrl(url) {
  return Boolean(url && /\{\{\s*key\s*\}\}|\{key\}/.test(String(url)));
}



/** LLM 兜底：给它失败点 + 现规则 + 一版参考规则，只让它输出改写后的规则块。 */
export async function aiPatch(rules, { before, rebuilt, config, attempt = 1, feedback = {} }) {
  const payload = {
    failing: before.failing,
    stage: before.stage,
    error: before.error || '',
    current: pickRules(rules),
    reference: pickRules(rebuilt),
    sampleHtml: String(before.htmlSample || '').slice(0, 3000),
    attempt,
    lastFailure: feedback
  };
  const result = await chatJsonResult(
    [
      { role: 'system', content: AI_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `这个 Legado 书源跑不通，请修正规则。第 ${attempt} 轮：上一轮没过时，lastFailure 会说明原因，不要原样重复。输入 JSON：\n${JSON.stringify(payload)}\n只输出 {"ruleSearch":{}, "ruleBookInfo":{}, "ruleToc":{}, "ruleContent":{}, "searchUrl":""} 这样的 JSON。`
      }
    ],
    { config }
  );
  if (!result.data || typeof result.data !== 'object') {
    return { patch: null, error: result.error || `模型未返回有效 JSON（HTTP ${result.status}）` };
  }
  const res = result.data;
  const picked = {};
  for (const key of RULE_KEYS) {
    if (res[key] && typeof res[key] === 'object') picked[key] = res[key];
  }
  if (typeof res.searchUrl === 'string' && res.searchUrl.trim()) picked.searchUrl = res.searchUrl.trim();
  return Object.keys(picked).length
    ? { patch: picked, error: '' }
    : { patch: null, error: '模型返回了 JSON，但没有可用规则块' };
}
