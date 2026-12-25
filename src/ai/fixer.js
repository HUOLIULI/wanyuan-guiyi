/**
 * AI 修源：
 *   诊断（探活深检，定位坏在哪一步）
 *   → 重建/补丁（结构启发式为主，可选叠加 LLM）
 *   → 回归验证（新规则必须真跑通，否则不写回）
 *   → 落盘入库（registry + gateway 失效重建）
 *   → 沉淀技能（SkillBook 记录本次补丁，供同站/同类站点复用）
 */
import { hostLabel, HttpClient } from '../core/http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { probeEntry } from '../repo/probe.js';
import { isJsonRule, normalizeRule } from '../adapters/json-rule/rules.js';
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
  } else {
    const caps = probe.caps || {};
    // 搜索接口报错，或首页有内容但搜索回搜仍 0 条：都算搜索能力没恢复。
    // 不能用单个关键词 0 条直接判定，probeEntry 已用首页真实标题回搜过一次。
    if (caps.search && (probe.searchError || (Number(probe.count) > 0 && !Number(probe.searchCount)))) {
      failing.push('search');
    }
    if (probe.detail) {
      if (caps.detail && !(probe.detail.chapters > 0 || probe.detail.lines > 0)) failing.push('detail');
      // 详情有目录不等于 ruleToc 可用：目录可能是详情顺带返回的，
      // 真正点“目录”走的是 ruleToc。这里必须把单独的 toc 结果算进去。
      if (caps.toc && !(probe.detail.tocChapters > 0)) failing.push('toc');
      if (caps.content && (probe.detail.chapters > 0 || probe.detail.tocChapters > 0) && !probe.detail.contentLength) failing.push('content');
      if (caps.play && probe.detail.lines > 0 && !probe.detail.playUrl) failing.push('play');
    }
  }
  return { ...probe, failing };
}

/**
 * 修一个源。
 * @param {object} opts {entry, registry, gateway, skills, config, keyword, dryRun, logger, client}
 */
const JSON_RULE_SYSTEM_PROMPT = `你是影视采集规则 JSON（海阔/香雅情）修复器。只输出 JSON，不要 Markdown，不要解释。
规则常见的三类写法：
1) 中文切片：站名/主页url/数组/标题/链接/播放数组/播放列表，值里用 A&&B、*、[替换:甲*乙]、[不包含:词]。
2) 英文 jsoup：title/class_url/cat_arr_rule/cat_title/cat_url/sea_*/tab_*/epi_*，值是 selector&&attr 或 scope&&selector。
3) 中文 jsoup：规则名/分类链接/分类列表数组规则/线路列表数组规则/播放列表数组规则/选集列表数组规则。
只根据给出的当前规则和真实 HTML 样本修改，不编造站点字段。保持原有键名和写法；只输出完整规则对象，不要省略原有可用字段。
输入里的 sampleHtml 是首页/失败页样本，detailSampleHtml 是详情页样本，searchSampleHtml 是搜索页样本；修线路/选集时优先对照 detailSampleHtml，修搜索时优先对照 searchSampleHtml。`;

/** AI 可能返回 {rule:{...}} / {source:{...}}，统一取出规则对象。 */
function unwrapJsonRule(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.rule && typeof data.rule === 'object') return data.rule;
  if (data.source && typeof data.source === 'object') return data.source;
  return data;
}

/** 合并 AI 返回的 JSON 规则补丁；保留原规则里 AI 没提到的字段。 */
export function mergeJsonRule(base = {}, patch = {}) {
  const raw = unwrapJsonRule(patch) || {};
  const left = normalizeRule(base || {});
  const right = normalizeRule(raw || {});
  const out = { ...left, ...right };
  if (left._jsoup && right._jsoup === undefined) out._jsoup = true;
  return out;
}

/** 规则源修复后的验收口径：至少能出列表；原失败在详情/播放时，对应能力也必须真的恢复。 */
export function jsonRuleProbePasses(probe = {}, before = {}) {
  if (!['alive', 'slow'].includes(probe.status) || !(Number(probe.count) > 0)) return false;
  const failing = Array.isArray(before.failing) ? before.failing : [];
  if (failing.includes('search') && !(Number(probe.searchCount) > 0)) return false;
  if (failing.includes('detail') && !((probe.detail?.chapters || 0) > 0 || (probe.detail?.lines || 0) > 0)) return false;
  if (failing.includes('play') && !probe.detail?.playUrl) return false;
  return true;
}

/**
 * 修一条 json-rule：把当前规则、失败阶段、真实 HTML 交给模型，
 * 每轮都用 probeEntry 真跑一遍；只有真的恢复才写回，不拿“模型说修好了”当结果。
 */
async function fixJsonRule({ entry, before, triage, registry, gateway, config = {}, keyword = '测试', dryRun = false, logger = null, client = null } = {}) {
  const raw = normalizeRule(entry?.raw || {});
  if (!isJsonRule(raw)) {
    return { ok: false, changed: false, cause: Cause.SOURCE, reason: '不是可识别的采集规则 JSON', before, triage, patch: null };
  }
  const settings = aiSettings(config);
  if (!settings.enabled) {
    return { ok: false, changed: false, cause: Cause.SOURCE, reason: 'AI 未配置，无法修采集规则 JSON', before, triage, patch: null };
  }
  const sample = String(before?.htmlSample || triage?.htmlSample || '').slice(0, 4000);
  const detailSample = String(before?.detailHtml || triage?.detailHtml || '').slice(0, 4000);
  const searchSample = String(before?.searchHtml || triage?.searchHtml || '').slice(0, 4000);
  if (!sample && !detailSample && !searchSample) {
    return { ok: false, changed: false, cause: Cause.SOURCE, reason: '没有拿到失败页面的 HTML 样本，不能盲改规则', before, triage, patch: null };
  }

  // 修源内部也要能被限制在公网：自检走 config，分诊/重建走注入的 client。
  const probeOpts = { config, keyword, deep: true, logger };
  let current = raw;
  let lastProbe = before;
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const payload = {
      current,
      failing: before?.failing || [],
      searchUrl: before?.searchUrl || '',
      stage: before?.stage || '',
      error: before?.error || '',
      sampleHtml: sample,
      detailSampleHtml: detailSample,
      searchSampleHtml: searchSample,
      attempt,
      lastFailure: {
        status: lastProbe?.status || '',
        stage: lastProbe?.stage || '',
        error: lastProbe?.error || lastError || '',
        detail: lastProbe?.detail || null
      }
    };
    const result = await chatJsonResult(
      [
        { role: 'system', content: JSON_RULE_SYSTEM_PROMPT },
        {
          role: 'user',
          content: `请修复这份采集规则 JSON。只输出完整规则对象，不要输出 Markdown。输入：\n${JSON.stringify(payload)}\n`
        }
      ],
      { config }
    );
    if (!result.data) {
      lastError = result.error || '模型未返回有效 JSON';
      continue;
    }
    const candidate = mergeJsonRule(current, result.data);
    if (!isJsonRule(candidate)) {
      lastError = '模型返回的对象不是可识别的采集规则 JSON';
      continue;
    }
    const probe = await probeEntry(
      { ...entry, engine: 'json-rule', raw: candidate },
      probeOpts
    );
    if (jsonRuleProbePasses(probe, before)) {
      const changed = JSON.stringify(candidate) !== JSON.stringify(raw);
      if (!dryRun && registry) {
        await registry.register({ ...entry, raw: candidate, origin: entry.origin || 'ai-fix' });
        gateway?.invalidate?.(entry.id);
      }
      return {
        ok: true,
        changed,
        usedAI: true,
        aiAttempts: attempt,
        aiError: '',
        cause: Cause.SOURCE,
        reason: changed ? `采集规则 JSON 修复成功（第 ${attempt} 轮）` : '原规则重新验证通过',
        before,
        after: probe,
        patch: changed ? candidate : null,
        source: candidate
      };
    }
    lastProbe = probe;
    lastError = probe.error || `验证未通过：${probe.status}/${probe.stage}`;
  }

  return {
    ok: false,
    changed: false,
    usedAI: true,
    aiError: lastError,
    cause: Cause.SOURCE,
    reason: `采集规则 JSON 修复未通过：${lastError || '验证失败'}`,
    before,
    after: lastProbe,
    patch: null
  };
}

export async function fixSource({
  entry,
  registry = null,
  gateway = null,
  skills = null,
  config = {},
  keyword = '测试',
  dryRun = false,
  logger = null,
  client = null,
  guide = '',
  allowPrivate = true
} = {}) {
  if (!entry) throw new AppError(ErrorCode.BAD_REQUEST, '缺少源', 400);
  const engine = String(entry.engine || '');
  if (!engine.startsWith('legado') && engine !== 'json-rule') {
    throw new AppError(ErrorCode.UNSUPPORTED, `当前只支持修复 Legado 书源/订阅源与采集规则 JSON；猫源（${engine || 'catvod'}）只能走宿主级修复（重下 bundle/刷新站点/重启/已知补丁），请调用 POST /api/v1/sources/:id/repair-catvod`, 400);
  }

  const raw = entry.raw || {};
  // client 自己声明禁止私网时，以 client 为准；否则用显式 allowPrivate。
  const guard = allowPrivate === false || client?.allowPrivate === false;
  const safeConfig = guard && config.allowPrivate !== false ? { ...config, allowPrivate: false } : config;
  const outbound = client || (guard ? new HttpClient({ timeout: 15_000, logger, allowPrivate: false }) : null);
  const before = await diagnoseSource(entry, { config: safeConfig, keyword, logger });
  if (!before.failing.length) {
    return { ok: true, changed: false, reason: '源当前可用，无需修复', before, patch: null };
  }

  // 先分清「站点坏了」还是「我们的规则坏了」：站点坏就只报告，不做重建
  const triage = await triageFailure({
    entry,
    probe: before,
    failing: before.failing,
    keyword,
    config: safeConfig,
    client: outbound,
    logger
  });
  if (!before.htmlSample && triage.htmlSample) before.htmlSample = triage.htmlSample;
  if (!before.detailHtml && triage.detailHtml) before.detailHtml = triage.detailHtml;
  if (!before.searchHtml && triage.searchHtml) before.searchHtml = triage.searchHtml;
  if (!before.searchUrl && triage.searchUrl) before.searchUrl = triage.searchUrl;
  if (!before.searchHtml && triage.searchHtml) before.searchHtml = triage.searchHtml;
  if (!before.searchUrl && triage.searchUrl) before.searchUrl = triage.searchUrl;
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

  if (engine === 'json-rule') {
    return fixJsonRule({ entry, before, triage, registry, gateway, config: safeConfig, keyword, dryRun, logger, client: outbound });
  }

  const siteUrl = raw.bookSourceUrl || raw.rssSourceUrl || entry.url || entry.file || '';
  if (!siteUrl) throw new AppError(ErrorCode.BAD_REQUEST, '源缺少站点地址，无法重建', 400);

  let rebuilt = { source: {} };
  let generatorError = '';
  try {
    rebuilt = await generateSource({
      url: siteUrl,
      searchUrl: usableSearchUrl(triage.searchUrl) ? triage.searchUrl : usableSearchUrl(raw.searchUrl) ? raw.searchUrl : '',
      name: raw.bookSourceName || entry.name || '',
      mediaType: entry.mediaType || 'novel',
      keyword,
      verify: false,
      client: outbound,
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
  // 搜索路径迁移时，triage 已经验证过新入口能出列表；原 searchUrl 虽然“格式可用”，
  // 但实际 404。这里必须让迁移入口覆盖旧值，否则重建规则还是拿旧 404 地址去验。
  if (triage.searchUrl) merged.searchUrl = triage.searchUrl;
  let verify = await verifySource(merged, { keyword, allowPrivate: !guard });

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
        config: safeConfig,
        keyword,
        guide,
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
      const second = await verifySource(candidate, { keyword, allowPrivate: !guard });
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
export async function aiPatch(rules, { before, rebuilt, config, attempt = 1, feedback = {}, guide = '' }) {
  const payload = {
    failing: before.failing,
    stage: before.stage,
    error: before.error || '',
    current: pickRules(rules),
    reference: pickRules(rebuilt),
    sampleHtml: String(before.htmlSample || '').slice(0, 3000),
    searchSampleHtml: String(before.searchHtml || '').slice(0, 3000),
    searchUrl: String(before.searchUrl || '').slice(0, 500),
    attempt,
    lastFailure: feedback
  };
  const result = await chatJsonResult(
    [
      { role: 'system', content: `${AI_SYSTEM_PROMPT}\n\n【内置技能：drpy-node-coder 硬约束】\n${String(guide || '').slice(0, 12_000)}` },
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
