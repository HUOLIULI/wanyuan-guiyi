/**
 * AI 服务门面：造源、修源、技能库。
 * 服务端路由与 CLI 共用这一层，避免两边行为不一致。
 */
import path from 'node:path';
import fs from 'node:fs/promises';
import { AppError, ErrorCode } from '../core/errors.js';
import { assertPublicUrl, HttpClient } from '../core/http.js';
import { writeJsonAtomic } from '../core/atomic.js';
import { CLASSIFY_CATEGORIES } from './classify-shared.js';
import { generateSource, verifySource } from './generator.js';
import { makeJsonRule } from './json-maker.js';
import { fixSource, diagnoseSource } from './fixer.js';
import { triageFailure } from './triage.js';
import { classifySources } from './classify.js';
import { SkillBook } from './skills.js';
import { BuiltinSkills } from './builtin-skills.js';
import { makeDrpySource } from './drpy-maker.js';
import { makePySource } from './py-maker.js';
import { aiSettings } from './provider.js';
import { pMap, probeEntry } from '../repo/probe.js';
import { RepairQueue } from './queue.js';
import { probeNeedsRepair, classifyFailure } from '../core/quality.js';
import {
  isCatvodEntry,
  classifyCatvodFailure,
  isolationDecision,
  buildCatvodRun,
  normalizeRunResult
} from './catvod-repair.js';

// 只有「站点正常、规则取不到」的失败值得让 AI 重建。
// auth/network/webview/empty 烧模型也修不动，进队只会把队列变成噪音。
const AUTO_REPAIR = new Set(['toc', 'content', 'detail', 'search', 'script']);
const REPAIR_PRIORITY = { toc: 'high', content: 'high', detail: 'high', search: 'normal', script: 'normal' };
const MAX_ATTEMPTS = 5;

/**
 * 规则级可重建引擎（Legado 系列、采集 JSON）。
 * 猫源不是「改写规则」：它只允许宿主级动作，由 repairKind='host' 分流，
 * 不能走 fixSource 的 LLM/选择器重建。
 */
export function isRuleRepairable(entry = {}) {
  const engine = String(entry.engine || '');
  return engine.startsWith('legado') || engine === 'json-rule';
}

/**
 * 批量修/队列/体检计划共用的「可进入 AI 修复闭环」清单。
 * 猫源（catvod）纳入判定与队列，但消费时走宿主级执行器，不生成业务代码。
 */
export function isRepairable(entry = {}) {
  return isRuleRepairable(entry) || isCatvodEntry(entry);
}

/** 队列/历史区分两条修复通道：rule=规则重建，host=猫源宿主动作。 */
export function repairKindOf(entry = {}) {
  if (isCatvodEntry(entry)) return 'host';
  if (isRuleRepairable(entry)) return 'rule';
  return '';
}

function backoffMs(attempts = 1) {
  const n = Math.max(1, Math.min(MAX_ATTEMPTS, Number(attempts) || 1));
  return Math.min(6 * 3600_000, 5 * 60_000 * 3 ** (n - 1));
}

export class AiService {
  constructor({ configDir = 'config', registry, gateway = null, config = {}, logger = null, catvodHosts = null, hostRepair = null } = {}) {
    this.configDir = configDir;
    this.registry = registry;
    this.gateway = gateway;
    this.config = config;
    this.logger = logger;
    // 猫源宿主管理器与宿主级动作执行器由 server 装配注入：
    // ai 包架构上不能 import catvod/server，依赖反转后这里只保留接口。
    this.catvodHosts = catvodHosts;
    this.hostRepair = typeof hostRepair === 'function' ? hostRepair : null;
    this.skills = new SkillBook({ file: path.join(configDir, 'ai-skills.json'), logger });
    this.builtin = new BuiltinSkills({ logger });
    this.queue = new RepairQueue({ file: path.join(configDir, 'ai-queue.json'), logger });
    this.pendingFile = path.join(configDir, 'ai-classify-pending.json');
    this.pendingItems = [];
  }

  async load() {
    await this.skills.load();
    await this.builtin.load();
    await this.queue.load();
    await this.loadPending();
    this.settings = aiSettings(this.config);
    return this;
  }

  /** 读入低置信度分类建议；文件坏了只记日志，不影响启动。 */
  async loadPending() {
    try {
      const raw = JSON.parse(await fs.readFile(this.pendingFile, 'utf8'));
      this.pendingItems = Array.isArray(raw?.items) ? raw.items.filter((x) => x && x.id && x.to) : [];
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger?.warn?.('AI 分类待确认读取失败', { error: err.message });
      this.pendingItems = [];
    }
  }

  async savePending() {
    await writeJsonAtomic(
      this.pendingFile,
      { version: 1, at: new Date().toISOString(), items: this.pendingItems },
      { backup: true }
    );
  }

  /**
   * 把本轮分类结果里的低置信度项并入待确认队列。
   * 已采用/不再建议的源要从队列里删掉；只增不减会让用户永远清不完旧建议。
   */
  mergePending(result = {}) {
    const map = new Map(this.pendingItems.map((x) => [x.id, x]));
    for (const row of result.rows || []) {
      if (row?.applied || !row?.to) map.delete(row.id);
    }
    for (const row of result.pendingRows || []) {
      if (row?.id && row?.to) map.set(row.id, { ...row, at: Date.now() });
    }
    // 源已被删/合并时，待确认项也一起清掉，避免 UI 点进去 404。
    const live = new Set(this.registry.list().map((x) => x.id));
    this.pendingItems = [...map.values()]
      .filter((x) => live.has(x.id))
      .sort((a, b) => Number(b.confidence) - Number(a.confidence));
  }

  pending() {
    const live = new Set(this.registry.list().map((x) => x.id));
    this.pendingItems = this.pendingItems.filter((x) => live.has(x.id));
    return { total: this.pendingItems.length, items: this.pendingItems.slice(0, 100) };
  }

  /** 用户确认一条 AI 分类建议：按手改处理，后续自动分类不再覆盖。 */
  async confirmPending(id, category = '') {
    const item = this.pendingItems.find((x) => x.id === id);
    if (!item) throw new AppError(ErrorCode.NOT_FOUND, `待确认分类不存在：${id}`, 404);
    const target = String(category || item.to || '').trim();
    if (!CLASSIFY_CATEGORIES.includes(target)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `分类不在字典里：${target}`, 400);
    }
    const entry = this.registry.get(id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${id}`, 404);
    // 建议可能是几分钟前的：期间用户手改过分类就作废，避免点一下把新分类盖回去。
    if (item.from && entry.group !== item.from) {
      throw new AppError(ErrorCode.BAD_REQUEST, `源分类已变成 ${entry.group}，这条旧建议已失效`, 409);
    }
    entry.group = target;
    entry.groupSource = 'manual';
    entry.aiClass = {
      at: Date.now(),
      confidence: item.confidence,
      reason: item.reason || '',
      model: 'user-confirmed'
    };
    this.pendingItems = this.pendingItems.filter((x) => x.id !== id);
    await this.registry.save();
    await this.savePending();
    return { ok: true, id, group: target, name: entry.name };
  }

  async dismissPending(id) {
    const before = this.pendingItems.length;
    this.pendingItems = this.pendingItems.filter((x) => x.id !== id);
    if (this.pendingItems.length === before) {
      throw new AppError(ErrorCode.NOT_FOUND, `待确认分类不存在：${id}`, 404);
    }
    await this.savePending();
    return { ok: true, id };
  }

  /** AL 造源/修源共用一个禁止私网的出站客户端，避免各入口各建一份。 */
  guardClient() {
    if (!this.outbound) {
      this.outbound = new HttpClient({ timeout: 15_000, logger: this.logger, allowPrivate: false });
    }
    return this.outbound;
  }

  /** 传给探活/适配器的配置：关掉私网后，适配器自检也不能打内网。 */
  guardConfig() {
    return this.config.allowPrivate === false ? this.config : { ...this.config, allowPrivate: false };
  }

  status() {
    const enabled = Boolean(this.settings?.enabled);
    const key = String(this.settings?.apiKey || '');
    // 短 Key 不截末四位，避免把整个 Key 当成“提示”回显。
    const keyHint = key.length >= 8 ? `****${key.slice(-4)}` : (key ? '****' : '');
    const configKey = String(this.config?.ai?.apiKey || '');
    const envKey = String(process.env.WANYUAN_AI_KEY || '');
    // aiSettings 环境变量优先，这里必须同口径，否则界面会把 env 误标成 config。
    const keySource = envKey ? 'env' : (configKey ? 'config' : 'none');
    return {
      llm: {
        enabled,
        model: this.settings?.model || '',
        baseUrl: this.settings?.baseUrl || '',
        hasKey: Boolean(key),
        keyHint,
        keySource
      },
      classify: { ready: true, mode: enabled ? 'llm' : 'local', label: enabled ? (this.settings?.model || '大模型') : '本地规则' },
      skills: { ...this.skills.stats(), builtin: this.builtin.stats() },
      builtinSkills: this.builtin.list()
    };
  }

  /** 造源：给站点地址，产出 T4 可用的 JS / JSON / Python 源并自检，可选直接入库。 */
  async make({ url, searchUrl = '', name = '', mediaType = 'novel', engine = 'legado', keyword = '测试', register = true, dryRun = false } = {}) {
    // 造源入口是用户可控 URL，和导入预览同一把尺子；否则 AI 会替用户去请求内网。
    await assertPublicUrl(url);
    if (searchUrl && /^https?:\/\//i.test(searchUrl)) await assertPublicUrl(searchUrl);
    // 入口校验只查第一跳；后续列表/详情/翻页请求也必须禁止内网，否则源站返回
    // `http://127.0.0.1/...` 就能让 AI 造源变成 SSRF 跳板。测试直连生成器时仍可注入 client。
    const outbound = this.guardClient();
    if (engine === 'drpy3' || engine === 'drpy') {
      const made = await makeDrpySource({
        url,
        searchUrl,
        name,
        mediaType: mediaType === 'novel' ? 'video' : mediaType,
        keyword,
        guide: this.builtin.guide('drpy-node-coder'),
        config: this.config,
        client: outbound,
        logger: this.logger
      });
      let entry = null;
      if (made.ok && made.source && register && !dryRun) {
        entry = await this.registry.register({
          engine: 'drpy3',
          mediaType: mediaType === 'novel' ? 'video' : mediaType,
          raw: made.source,
          origin: 'ai-make'
        });
        await this.registry.save();
        this.gateway?.invalidate?.(entry.id);
      }
      return {
        ok: Boolean(made.ok),
        entry: entry && { id: entry.id, name: entry.name },
        source: made.source,
        report: made.report,
        cause: made.cause,
        reason: made.reason,
        engine: 'drpy3',
        skill: made.skill
      };
    }
    if (engine === 'python' || engine === 'py' || engine === 'tvbox-py') {
      const made = await makePySource({
        url,
        searchUrl,
        name,
        keyword,
        config: this.config,
        client: outbound,
        logger: this.logger
      });
      let entry = null;
      if (made.ok && made.source && register && !dryRun) {
        entry = await this.registry.register({
          engine: 'tvbox-py',
          mediaType: 'video',
          name: made.report?.title || name || undefined,
          raw: made.source,
          origin: 'ai-make'
        });
        await this.registry.save();
        this.gateway?.invalidate?.(entry.id);
      }
      return {
        ok: Boolean(made.ok),
        entry: entry && { id: entry.id, name: entry.name },
        source: made.source,
        report: made.report,
        cause: made.cause,
        reason: made.reason,
        engine: 'tvbox-py',
        runtime: 'python'
      };
    }
    if (engine === 'json-rule' || engine === 'json') {
      const made = await makeJsonRule({
        url,
        searchUrl,
        name,
        mediaType: mediaType === 'novel' ? 'video' : mediaType,
        keyword,
        config: this.config,
        guide: this.builtin.guide('drpy-node-coder'),
        client: outbound,
        logger: this.logger
      });
      let entry = null;
      if (made.ok && made.source && register && !dryRun) {
        entry = await this.registry.register({
          engine: 'json-rule',
          mediaType: mediaType === 'novel' ? 'video' : mediaType,
          raw: made.source,
          origin: 'ai-make'
        });
        await this.registry.save();
        this.gateway?.invalidate?.(entry.id);
      }
      return {
        ok: Boolean(made.ok),
        entry: entry && { id: entry.id, name: entry.name },
        source: made.source,
        report: made.report,
        cause: made.cause,
        reason: made.reason,
        engine: 'json-rule'
      };
    }
    let source;
    let report;
    try {
      const made = await generateSource({
        url,
        searchUrl,
        name,
        mediaType,
        keyword,
        verify: true,
        skills: this.skills,
        client: outbound,
        logger: this.logger
      });
      source = made.source;
      report = made.report;
    } catch (err) {
      // 造不出来时也归因：站点坏就直说，站点好说明结构没识别出来
      const entry = { engine: 'legado', mediaType, name: name || '', raw: { bookSourceUrl: url, searchUrl } };
      const triage = await triageFailure({
        entry,
        probe: { failing: ['search'], caps: { search: true }, sample: [] },
        failing: ['search'],
        keyword,
        config: this.config,
        logger: this.logger
      });
      return {
        ok: false,
        entry: null,
        source: null,
        report: { baseUrl: url, error: err.message, attempts: err.details?.attempts || [] },
        cause: triage.cause,
        reason: triage.cause === 'site' ? triage.note : `站点正常，但没识别出可用结构：${err.message}`,
        triage
      };
    }

    let entry = null;
    if (register && !dryRun) {
      entry = await this.registry.register({ engine: 'legado', mediaType, raw: source, origin: 'ai-make' });
      await this.registry.save();
      this.gateway?.invalidate?.(entry.id);
    }
    return {
      ok: Boolean(report.verify?.ok),
      entry: entry && { id: entry.id, name: entry.name },
      source,
      report,
      cause: report.verify?.ok ? 'ok' : 'source'
    };
  }

  /** 修源：按 id 取出源，诊断 → 重建/补丁 → 回归 → 入库。 */
  async fix({ id, keyword = '测试', dryRun = false } = {}) {
    const entry = this.registry.get(id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${id}`, 404);
    const result = await fixSource({
      entry,
      registry: this.registry,
      gateway: this.gateway,
      skills: this.skills,
      config: this.guardConfig(),
      guide: this.builtin.guide('drpy-node-coder'),
      keyword,
      dryRun,
      logger: this.logger,
      client: this.guardClient(),
      allowPrivate: false
    });
    if (result.changed && !dryRun) await this.registry.save();
    return result;
  }

  /** 猫源宿主级修复的深探口径：宿主活着且首页/列表能出条目即可。 */
  catvodVerified(probe = {}) {
    return ['alive', 'slow'].includes(probe.status) && Number(probe.count) > 0;
  }

  /**
   * 单条猫源修复：归因 →（网络隔离 / 宿主白名单动作）→ 复验 → 结构化 run 落队列。
   * 与规则修复的 fix() 分开：这里绝不调用生成器/LLM 改写 spider 代码。
   *
   * @param {object} opts {id, keyword, dryRun, forceIsolate, initialProbe, attempts}
   */
  async repairCatvodOne({ id, keyword = '测试', dryRun = false, forceIsolate = false, initialProbe = null, attempts = null } = {}) {
    const entry = this.registry.get(id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${id}`, 404);
    const startedAt = Date.now();
    let probe = initialProbe;
    let probeError = '';
    if (!probe) {
      try {
        probe = await probeEntry(entry, {
          config: this.guardConfig(), keyword, logger: this.logger, deep: true
        });
      } catch (err) {
        probeError = err.message;
        probe = { status: 'dead', stage: 'init', error: err.message, count: 0 };
      }
    }
    const hostId = String(entry.raw?.hostId || entry.raw?.host || '');
    const host = this.catvodHosts?.host?.(hostId)?.host || null;
    const classification = classifyCatvodFailure({
      entry,
      probe,
      error: probeError,
      code: probe?.code,
      extra: probe?.extra,
      host,
      attempts: attempts || this.queue.state.items[id]?.attempts || 1
    });
    const attemptNo = Number(attempts) || Number(this.queue.state.items[id]?.attempts) || 1;
    const isolation = isolationDecision({
      classification,
      attempts: attemptNo,
      force: forceIsolate
    });

    const before = {
      status: probe?.status || '',
      stage: probe?.stage || '',
      error: probeError || probe?.error || '',
      sites: Number(probe?.sites) || Number(this.catvodHosts?.host?.(hostId)?.status?.()?.sites) || 0,
      enabled: entry.enabled !== false,
      reason: entry.reason || ''
    };

    let execResult = null;
    let isolated = false;
    let verified = false;
    let result = 'failed';
    let queueStatus = 'failed';
    let nextAt = '';

    if (isolation.isolate && !dryRun) {
      // 网络连续失败/人工确认：停用并写隔离证据，不做任何「修复成功」的伪装。
      this.registry.setEnabled(id, false, {
        by: isolation.by || 'ai-repair',
        reason: isolation.reason || 'quarantine'
      });
      this.registry.patch(id, {
        quarantined: {
          at: Date.now(),
          auto: !forceIsolate,
          source: 'ai-catvod-network',
          kind: classification.kind,
          reason: `AI 宿主修复判定网络不可达：${classification.title}。${String(classification.detail || '').slice(0, 180)}`,
          evidence: classification.evidence
        }
      });
      await this.registry.save().catch(() => {});
      isolated = true;
      result = 'isolated-network';
      queueStatus = 'failed';
      nextAt = new Date(Date.now() + backoffMs(attemptNo)).toISOString();
    } else if (isolation.isolate && dryRun) {
      result = 'would-isolate-network';
      queueStatus = 'failed';
    } else if (classification.actions.length) {
      if (!this.hostRepair) {
        result = 'failed';
        queueStatus = 'failed';
        execResult = {
          ok: false,
          result: 'failed',
          error: '猫源宿主修复执行器未注入（server 装配缺失），未执行任何动作'
        };
      } else if (!dryRun) {
        execResult = await this.hostRepair({
          entry,
          classification,
          dryRun: false,
          logger: this.logger
        });
        const afterEntry = this.registry.get(id) || entry;
        if (execResult.ok) {
          const afterProbe = await probeEntry(afterEntry, {
            config: this.guardConfig(), keyword, logger: this.logger, deep: true
          }).catch((err) => ({ status: 'error', error: err.message, count: 0 }));
          verified = this.catvodVerified(afterProbe);
          result = normalizeRunResult(execResult, { verified });
          queueStatus = verified ? 'verified' : 'repaired';
        } else {
          result = normalizeRunResult(execResult);
          queueStatus = execResult.result === 'approval' ? 'failed' : (execResult.result === 'network' ? 'site' : 'failed');
          if (execResult.result === 'network') {
            nextAt = new Date(Date.now() + backoffMs(attemptNo)).toISOString();
          }
        }
      } else {
        result = 'planned';
        queueStatus = 'repairing';
      }
    } else {
      // 没有安全宿主动作（网络首次退避、配置缺失、上游数据问题、未知归因）。
      result = classification.network ? 'network-retry' : 'skipped';
      queueStatus = classification.network ? 'site' : 'skipped';
      if (classification.network) {
        nextAt = new Date(Date.now() + backoffMs(attemptNo)).toISOString();
      }
    }

    if (!dryRun && isolated === false && result === 'network-retry') {
      nextAt = new Date(Date.now() + backoffMs(attemptNo)).toISOString();
    }

    // 隔离/退避不会走宿主动作，execResult.after 为空；这里从写后的注册表补全
    // 「修后状态」，否则结构化 run 里无法回答“是否真的停用/恢复”。
    const afterEntry = this.registry.get?.(id) || entry;
    const afterState = {
      status: verified
        ? 'alive'
        : String(execResult?.after?.status || probe?.status || before.status || ''),
      stage: String(execResult?.after?.stage || probe?.stage || before.stage || ''),
      sites: Number(execResult?.after?.sites)
        || Number(probe?.sites)
        || Number(probe?.count)
        || before.sites
        || 0,
      enabled: afterEntry.enabled !== false,
      reason: afterEntry.reason || '',
      isolated
    };
    const run = buildCatvodRun({
      entry,
      classification,
      actions: execResult?.actions || [],
      startedAt,
      finishedAt: Date.now(),
      result: dryRun && result === 'planned' ? 'planned' : result,
      before,
      // 执行器返回的显式字段优先；但 enabled/reason 必须取写后注册表，
      // 否则执行器上报的宿主进程开关（hostEnabled 时代的 enabled）会覆盖源真实停用状态。
      after: {
        ...afterState,
        ...(execResult?.after || {}),
        enabled: afterState.enabled,
        reason: afterState.reason || execResult?.after?.reason || ''
      },
      error: execResult?.error || (isolated ? classification.detail : ''),
      recommendation: isolation.isolate
        ? { type: 'isolate', reason: isolation.reason, note: isolation.note }
        : classification.recommendation,
      isolated,
      verified,
      dryRun
    });

    if (!dryRun) {
      await this.queue.recordRun(id, run, {
        status: queueStatus,
        repairKind: 'host',
        cause: classification.kind,
        note: run.title,
        lastError: run.error || classification.detail || '',
        nextAt,
        attempts: attemptNo
      }).catch((err) => this.logger?.warn?.('猫源修复记录落盘失败', { id, error: err.message }));
    }

    return {
      ok: verified || result === 'repaired' || result === 'planned',
      result,
      verified,
      isolated,
      run,
      classification,
      actions: run.actions,
      recommendation: run.recommendation
    };
  }

  /** 规则修复（Legado/JSON）也追加一条精简执行记录；旧队列条目没有 runs 时前端回退到状态字段。 */
  async recordRuleRun(entry, { startedAt, result, cause, note, error = '', verified = false, changed = false, attempts } = {}) {
    if (!entry?.id) return null;
    const at = new Date().toISOString();
    const run = {
      at,
      durationMs: startedAt ? Date.now() - startedAt : 0,
      engine: entry.engine || '',
      repairKind: 'rule',
      sourceId: entry.id,
      sourceName: entry.name || '',
      cause: cause || '',
      kind: cause || 'rule',
      title: note || '',
      detail: note || '',
      actions: [{
        name: changed ? 'ai-rule-rebuild' : 'rule-verify',
        label: changed ? 'AI/确定性规则重建' : '规则复验',
        at,
        ms: startedAt ? Date.now() - startedAt : 0,
        ok: result === 'verified' || result === 'repaired' || result === 'ok',
        detail: String(note || error || '').slice(0, 400)
      }],
      before: null,
      after: { status: result, error: String(error || '').slice(0, 400) },
      result,
      verified,
      error: String(error || '').slice(0, 600),
      recommendation: null,
      rollbackable: true,
      rollbackNote: '规则类修复可通过源行「↺」或 POST /sources/:id/rollback 回滚'
    };
    await this.queue.recordRun(entry.id, run, {
      status: result === 'verified' ? 'verified' : (result === 'site' ? 'site' : (result === 'failed' || result === 'error' ? 'failed' : 'repaired')),
      repairKind: 'rule',
      cause: cause || '',
      note: String(note || error || '').slice(0, 300),
      lastError: String(error || '').slice(0, 300),
      attempts
    }).catch(() => null);
    return run;
  }

  /**
   * 体检 → 修复 的闭环，分两段：
   *   1) 扫：对候选源跑 probeEntry（和批量复检同一口径）挑出真跑不通的；
   *   2) 修：对挑出来的逐个重建规则并当场复验，站点本身挂了的只记一笔。
   * 分开是因为扫描便宜、修复贵：先扫 60 条只为挑出那 3 条坏的，没必要全修。
   */
  async fixBatch({ board = '', engine = '', ids = null, limit = 60, fixLimit = 10, keyword = '测试', dryRun = false, concurrency = 4, deep = false } = {}) {
    let list = this.registry.list();
    if (Array.isArray(ids) && ids.length) {
      const want = new Set(ids.map(String));
      list = list.filter((e) => want.has(e.id));
    }
    if (engine) list = list.filter((e) => e.engine === engine);
    if (board) {
      const { boardOf } = await import('../core/registry.js');
      list = list.filter((e) => boardOf(e.engine) === board);
    }
    // Legado 与采集规则 JSON 都走 fixSource；其余引擎仍不在批量修复范围。
    list = list.filter(isRepairable).slice(0, limit);

    const out = { scanned: list.length, broken: 0, fixed: 0, siteDown: 0, failed: 0, skipped: 0, rows: [] };

    // ---- 1. 扫 ----
    const scans = await pMap(
      list,
      async (entry) => {
        try {
          const probe = await probeEntry(entry, { config: this.guardConfig(), keyword, logger: this.logger, deep: Boolean(deep) });
          return { entry, probe };
        } catch (err) {
          return { entry, probe: { status: 'dead', stage: 'init', error: err.message, ms: 0, count: 0 } };
        }
      },
      Math.max(1, Math.min(6, Number(concurrency) || 4))
    );

    const bad = scans.filter((x) => probeNeedsRepair(x.probe));
    out.skipped = scans.length - bad.length;
    out.broken = bad.length;
    if (bad.length && !dryRun) {
      await this.queue.add(
        bad.map((x) => ({ ...x.entry, repairKind: repairKindOf(x.entry) })),
        { reason: '批量体检发现异常' }
      );
    }
    for (const x of scans) {
      if (['alive', 'slow'].includes(x.probe.status)) {
        out.rows.push({
          id: x.entry.id,
          name: x.entry.name,
          result: 'ok',
          note: '探活通过（' + x.probe.count + ' 条 / ' + x.probe.ms + 'ms）'
        });
      }
    }

    // ---- 2. 修 ----
    const todo = bad.slice(0, Math.max(0, Number(fixLimit) || 0));
    await pMap(
      todo,
      async ({ entry, probe }) => {
        const attemptNo = (this.queue.state.items[entry.id]?.attempts || 0) + 1;
        // 猫源走独立的宿主级闭环：不做规则重建，也不允许把网络故障记成修好。
        if (isCatvodEntry(entry)) {
          if (!dryRun) {
            await this.queue.patch(entry.id, { status: 'diagnosed', attempts: attemptNo, cause: 'catvod' }).catch(() => {});
          }
          const startedAt = Date.now();
          let r;
          try {
            r = await this.repairCatvodOne({
              id: entry.id, keyword, dryRun, attempts: attemptNo, initialProbe: probe
            });
          } catch (err) {
            out.failed += 1;
            if (!dryRun) {
              await this.queue.patch(entry.id, { status: 'failed', note: err.message, lastError: err.message }).catch(() => {});
            }
            out.rows.push({ id: entry.id, name: entry.name, result: 'error', note: err.message });
            return null;
          }
          if (r.verified || r.result === 'repaired') {
            out.fixed += 1;
            out.rows.push({ id: entry.id, name: entry.name, result: 'fixed', note: r.run?.title || '宿主级动作完成并复验通过' });
          } else if (['network', 'isolated-network', 'blocked-approval'].includes(r.result)) {
            out.siteDown += 1;
            out.rows.push({ id: entry.id, name: entry.name, result: 'site', note: r.run?.title || r.run?.error || '宿主/网络侧问题，未自动改代码' });
          } else if (r.result === 'skipped' || r.result === 'planned' || r.result === 'network-retry') {
            out.skipped += 1;
            out.rows.push({ id: entry.id, name: entry.name, result: 'ok', note: r.run?.detail || r.run?.title || '无需或暂不能自动执行宿主修复' });
          } else {
            out.failed += 1;
            out.rows.push({ id: entry.id, name: entry.name, result: 'failed', note: r.run?.error || r.run?.title || '宿主修复未通过' });
          }
          void startedAt;
          return r;
        }
        if (!dryRun) await this.queue.patch(entry.id, { status: 'diagnosed', attempts: attemptNo });
        const startedAt = Date.now();
        const before = await diagnoseSource(entry, { config: this.guardConfig(), keyword, deep: true, logger: this.logger });
        if (!dryRun) await this.queue.patch(entry.id, { status: 'repairing', cause: before.failing?.join(',') || '' });
        let result;
        try {
          result = await fixSource({
            entry,
            registry: this.registry,
            gateway: this.gateway,
            skills: this.skills,
            config: this.guardConfig(),
            guide: this.builtin.guide('drpy-node-coder'),
            keyword,
            dryRun,
            logger: this.logger,
            client: this.guardClient(),
            allowPrivate: false
          });
        } catch (err) {
          out.failed += 1;
          if (!dryRun) await this.queue.patch(entry.id, { status: 'failed', note: err.message });
          out.rows.push({ id: entry.id, name: entry.name, result: 'error', note: err.message });
          return null;
        }
        if (!dryRun) {
          await this.queue.patch(entry.id, {
            status: result.ok ? 'repaired' : (result.cause === 'site' ? 'site' : 'failed'),
            cause: result.cause || '',
            note: result.reason || ''
          });
          await this.recordRuleRun(entry, {
            startedAt,
            result: result.ok ? (result.verified ? 'verified' : 'repaired') : (result.cause === 'site' ? 'site' : 'failed'),
            cause: result.cause || '',
            note: result.reason || '',
            error: result.error || '',
            verified: Boolean(result.verified),
            changed: Boolean(result.changed),
            attempts: attemptNo
          });
        }
        if (result.ok && result.changed) {
          out.fixed += 1;
          out.rows.push({ id: entry.id, name: entry.name, result: 'fixed', note: result.reason || '已重建规则' });
        } else if (result.cause === 'site') {
          out.siteDown += 1;
          out.rows.push({ id: entry.id, name: entry.name, result: 'site', note: result.reason || '站点侧故障' });
        } else if (result.changed === false && result.ok) {
          out.skipped += 1;
          out.rows.push({ id: entry.id, name: entry.name, result: 'ok', note: result.reason || '无需修复' });
        } else {
          out.failed += 1;
          out.rows.push({ id: entry.id, name: entry.name, result: 'failed', note: result.reason || '重建未通过' });
        }
        void before;
        void probe;
        return result;
      },
      2
    );
    if (out.fixed && !dryRun) await this.registry.save();
    out.queue = this.queue.stats();
    return out;
  }

  /**
   * 从一份体检报告生成修复队列。
   *
   * 规则源只收 toc/content/detail/script 等可重建失败；猫源单独按宿主故障分类入队，
   * 但消费端只允许重下/刷表/重启/重放已知补丁，网络类先退避、连续失败才隔离。
   * auth/webview 等没有安全自动动作的失败仍只报告，不占用修复执行。
   */
  async queueFromHealth({ rows = {}, ids = null, limit = 0 } = {}) {
    const want = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
    const candidates = [];
    const skipped = { notAutoFixable: 0, notLegado: 0, missing: 0, disabled: 0 };
    const byKind = {};
    for (const [id, row] of Object.entries(rows || {})) {
      if (want && !want.has(id)) continue;
      const kind = classifyFailure(row);
      const entry = this.registry?.get?.(id);

      // 猫源（宿主/bundle/适配器）失败：不套用规则修复的 AUTO_REPAIR 白名单，
      // 但也只允许宿主动作；网络类由消费端按连续失败隔离。
      if (entry && isCatvodEntry(entry)) {
        if (entry.enabled === false) {
          skipped.disabled += 1;
          continue;
        }
        const catFailed = Boolean(kind)
          || row.ok === false
          || row.status === 'dead'
          || Boolean(row.error || row.playError);
        if (!catFailed) {
          skipped.notAutoFixable += 1;
          continue;
        }
        const cat = classifyCatvodFailure({ entry, probe: row, error: row.error || row.playError });
        const hostKind = cat.kind || 'unknown';
        byKind[`host:${hostKind}`] = (byKind[`host:${hostKind}`] || 0) + 1;
        const evidence = [
          `猫源体检失败：${(row.fail || [hostKind]).join('/')}`,
          row.error || row.playError || '',
          row.chapters === 0 ? '章节 0' : '',
          row.body === 0 ? '正文 0' : '',
          cat.title ? `归因：${cat.title}` : ''
        ].filter(Boolean).join('；').slice(0, 300);
        candidates.push({
          id,
          entry: { ...entry, evidence, repairKind: 'host' },
          kind: hostKind,
          // 网络类的退避/隔离由 processQueue 按 attempts 控制，入队优先级仍用 normal；
          // add 批量循环只消费 high/normal，传 low 会导致只统计不落地。
          priority: 'normal'
        });
        continue;
      }

      if (!kind || !AUTO_REPAIR.has(kind)) {
        skipped.notAutoFixable += 1;
        continue;
      }
      if (!entry) {
        skipped.missing += 1;
        continue;
      }
      if (entry.enabled === false) {
        skipped.disabled += 1;
        continue;
      }
      if (!isRepairable(entry)) {
        skipped.notLegado += 1;
        continue;
      }
      byKind[kind] = (byKind[kind] || 0) + 1;
      // 把体检证据随源一起带进队列：下次修的时候不用再猜「上次到底哪一步挂的」。
      const evidence = [
        `体检失败：${(row.fail || [kind]).join('/')}`,
        row.error || row.playError || '',
        row.body === 0 ? '正文 0' : '',
        row.chapters === 0 ? '章节 0' : '',
        row.paging && row.paging !== 'ok' ? `翻页 ${row.paging}` : ''
      ].filter(Boolean).join('；').slice(0, 300);
      candidates.push({ id, entry: { ...entry, evidence, repairKind: 'rule' }, kind, priority: REPAIR_PRIORITY[kind] || 'normal' });
    }
    const rank = { high: 0, normal: 1, low: 2 };
    candidates.sort((a, b) => (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1) || String(a.id).localeCompare(String(b.id)));
    const picked = limit > 0 ? candidates.slice(0, Math.max(1, Number(limit) || 0)) : candidates;
    let added = 0;
    for (const priority of ['high', 'normal']) {
      const batch = picked.filter((x) => x.priority === priority).map((x) => x.entry);
      if (batch.length) {
        added += await this.queue.add(batch, {
          reason: '体检修复计划：' + Object.keys(byKind).join('/'),
          priority
        });
      }
    }
    return {
      total: Object.keys(rows || {}).length,
      candidates: candidates.length,
      added,
      skipped,
      byKind,
      queue: this.queue.stats()
    };
  }

  /**
   * 消费持久队列：只处理 queued/failed/site，修完再跑一次深探，过了才标 verified。
   * 失败的按 5m/15m/45m 指数退避，避免一条临时超时的源被连续重试打爆站点。
   * 和 fixBatch 的区别是它不重新扫全量，重启后接着上次没修完的。
   */
  async processQueue({ limit = 10, keyword = '测试', dryRun = false } = {}) {
    const todo = this.queue.take({ status: ['queued', 'failed', 'site'], limit });
    const out = { total: todo.length, repaired: 0, verified: 0, siteDown: 0, failed: 0, skipped: 0, rows: [], queue: this.queue.stats() };
    for (const row of todo) {
      const entry = this.registry.get(row.id);
      if (!entry) {
        out.failed += 1;
        if (!dryRun) await this.queue.patch(row.id, { status: 'failed', note: '源已不存在' });
        out.rows.push({ id: row.id, name: row.name, result: 'missing' });
        continue;
      }
      if (!isRepairable(entry)) {
        out.skipped += 1;
        if (!dryRun) await this.queue.patch(row.id, { status: 'skipped', note: '当前仅支持 Legado/采集 JSON 规则修复与 catvod 宿主级修复；其他引擎无安全自动动作' });
        out.rows.push({ id: entry.id, name: entry.name, result: 'skipped' });
        continue;
      }
      const attempts = Number(row.attempts || 0) + 1;
      if (isCatvodEntry(entry)) {
        if (!dryRun) await this.queue.patch(row.id, { status: 'repairing', attempts, repairKind: 'host' }).catch(() => {});
        try {
          const r = await this.repairCatvodOne({ id: entry.id, keyword, dryRun, attempts });
          if (r.verified || r.result === 'repaired') {
            out.repaired += 1;
            if (r.verified) out.verified += 1;
          } else if (['network', 'network-retry', 'isolated-network', 'site'].includes(r.result)) {
            out.siteDown += 1;
          } else if (r.result === 'skipped' || r.result === 'planned') {
            out.skipped += 1;
          } else {
            out.failed += 1;
          }
          out.rows.push({
            id: entry.id,
            name: entry.name,
            result: r.verified ? 'verified' : (r.result === 'isolated-network' ? 'isolated' : r.result),
            note: r.run?.title || r.run?.error || r.run?.detail || ''
          });
        } catch (err) {
          out.failed += 1;
          if (!dryRun) {
            await this.queue.patch(row.id, { status: 'failed', note: err.message, lastError: err.message }).catch(() => {});
          }
          out.rows.push({ id: entry.id, name: entry.name, result: 'error', note: err.message });
        }
        continue;
      }
      if (!dryRun) await this.queue.patch(row.id, { status: 'repairing', attempts });
      const startedAt = Date.now();
      try {
        const result = await fixSource({
          entry,
          registry: this.registry,
          gateway: this.gateway,
          skills: this.skills,
          config: this.guardConfig(),
          guide: this.builtin.guide('drpy-node-coder'),
          keyword,
          dryRun,
          logger: this.logger,
          client: this.guardClient(),
          allowPrivate: false
        });
        if (!result.ok) {
          const attempts = Number(row.attempts || 0) + 1;
          if (result.cause === 'site') {
            out.siteDown += 1;
            if (!dryRun) {
              await this.queue.patch(row.id, {
                status: 'site',
                cause: 'site',
                note: result.reason || '站点侧故障',
                lastError: result.reason || '',
                nextAt: new Date(Date.now() + 6 * 3600_000).toISOString()
              });
            }
          } else {
            out.failed += 1;
            if (!dryRun) {
              await this.queue.patch(row.id, {
                status: 'failed',
                cause: result.cause || '',
                note: result.reason || '重建未通过',
                lastError: result.reason || '',
                nextAt: new Date(Date.now() + backoffMs(attempts)).toISOString()
              });
            }
          }
          if (!dryRun) {
            await this.recordRuleRun(entry, {
              startedAt,
              result: result.cause === 'site' ? 'site' : 'failed',
              cause: result.cause || '',
              note: result.reason || '',
              error: result.reason || '',
              attempts
            });
          }
          out.rows.push({ id: entry.id, name: entry.name, result: result.cause === 'site' ? 'site' : 'failed', note: result.reason || '' });
          continue;
        }
        out.repaired += 1;
        let verified = false;
        try {
          const probe = await probeEntry(this.registry.get(entry.id) || entry, {
            config: this.guardConfig(), keyword, logger: this.logger, deep: true
          });
          // 只看 status=alive 会把“首页能出、目录/正文是空的”也算修好。
          // 队列的 verified 必须和体检同口径：详情、目录、正文/播放至少都有证据。
          const caps = probe.caps || {};
          const deep = probe.detail || {};
          const detailOk = !caps.detail || (deep.chapters > 0 || deep.tocChapters > 0 || deep.lines > 0);
          // 目录必须由 toc 接口自己给出证据；详情顺带的 chapters 不能替代。
          const tocOk = !caps.toc || deep.tocChapters > 0;
          const contentOk = !caps.content || deep.contentLength > 0;
          const playOk = !caps.play || Boolean(deep.playUrl);
          verified = ['alive', 'slow'].includes(probe.status) && detailOk && tocOk && contentOk && playOk;
          if (!dryRun) {
            await this.queue.patch(row.id, {
              status: verified ? 'verified' : 'repaired',
              cause: probe.status,
              note: verified ? '修复后深探通过' : `修复后仍 ${probe.status}：${probe.error || ''}`,
              lastError: verified ? '' : `修复后仍 ${probe.status}：${probe.error || ''}`,
              nextAt: ''
            });
          }
        } catch (err) {
          if (!dryRun) await this.queue.patch(row.id, { status: 'repaired', note: `修复后复验异常：${err.message}` });
        }
        if (!dryRun) {
          await this.recordRuleRun(entry, {
            startedAt,
            result: verified ? 'verified' : 'repaired',
            cause: verified ? 'verified' : 'unverified',
            note: verified ? '修复后深探通过' : '规则已写回，但深探未完全通过',
            verified,
            changed: Boolean(result.changed),
            attempts
          });
        }
        if (verified) out.verified += 1;
        out.rows.push({ id: entry.id, name: entry.name, result: verified ? 'verified' : 'repaired', note: result.reason || '' });
      } catch (err) {
        out.failed += 1;
        const attempts = Number(row.attempts || 0) + 1;
        if (!dryRun) {
          await this.queue.patch(row.id, {
            status: 'failed',
            note: err.message,
            lastError: err.message,
            nextAt: new Date(Date.now() + backoffMs(attempts)).toISOString()
          });
          await this.recordRuleRun(entry, {
            startedAt,
            result: 'failed',
            cause: 'exception',
            note: err.message,
            error: err.message,
            attempts
          });
        }
        out.rows.push({ id: entry.id, name: entry.name, result: 'error', note: err.message });
      }
    }
    if (!dryRun && out.repaired) await this.registry.save();
    out.retrying = todo.filter((x) => {
      const now = this.queue.state.items[x.id];
      return now && now.nextAt && Date.parse(now.nextAt) > Date.now();
    }).length;
    out.queue = this.queue.stats();
    return out;
  }

  /**
   * 给源判一级分类（源池自动归类）。
   * 体检流程会把首屏样本一起传进来；手动调用则只靠站名/分类和已有媒体类型。
   */
  async classifySources({ ids = null, limit = 120, force = false, dryRun = false, samples = {}, minConfidence = 0.65 } = {}) {
    let list = this.registry.list();
    if (Array.isArray(ids) && ids.length) {
      const want = new Set(ids.map(String));
      list = list.filter((e) => want.has(e.id));
    }
    list = list.slice(0, Math.max(1, Math.min(500, Number(limit) || 120)));
    const result = await classifySources({
      entries: list,
      samples,
      config: this.config,
      settings: this.settings || aiSettings(this.config),
      logger: this.logger,
      dryRun,
      force,
      minConfidence
    });
    if (!dryRun) {
      this.mergePending(result);
      await this.savePending();
      if (result.applied) await this.registry.save();
    }
    return result;
  }

  /** 只诊断不修。 */
  async diagnose({ id, keyword = '测试' } = {}) {
    const entry = this.registry.get(id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${id}`, 404);
    const probe = await diagnoseSource(entry, { config: this.guardConfig(), keyword, logger: this.logger });
    if (!probe.failing.length) return { ...probe, triage: null, cause: 'ok' };
    const triage = await triageFailure({
      entry,
      probe,
      failing: probe.failing,
      keyword,
      config: this.guardConfig(),
      client: this.guardClient(),
      logger: this.logger
    });
    return { ...probe, triage, cause: triage.cause };
  }

  listSkills(query = {}) {
    return this.skills.list(query);
  }

  listBuiltinSkills() {
    return { items: this.builtin.list(), summary: this.builtin.stats() };
  }

  builtinSkill(id) {
    return this.builtin.detail(id);
  }

  distillSkills() {
    return this.skills.distill();
  }

  /** 批量体检：对全部源（或指定引擎/媒体类型）跑一次浅探活。 */
  async selfCheck({ mediaType, engine, keyword = '测试', triage = false, concurrency = 4 } = {}) {
    const entries = this.registry.list({ mediaType, engine });
    // 源多时串行体检要跑几个小时，按源并发；结果顺序保持与注册表一致
    return pMap(
      entries,
      async (entry) => {
        try {
          const probe = await diagnoseSource(entry, { config: this.guardConfig(), keyword, deep: false, logger: this.logger });
          const row = { id: entry.id, name: entry.name, status: probe.status, failing: probe.failing, ms: probe.ms };
          if (triage && probe.failing.length) {
            const result = await triageFailure({
              entry,
              probe,
              failing: probe.failing,
              keyword,
              config: this.guardConfig(),
              client: this.guardClient(),
              logger: this.logger
            });
            row.cause = result.cause;
            row.note = result.note;
          }
          return row;
        } catch (err) {
          return { id: entry.id, name: entry.name, status: 'error', failing: ['init'], error: err.message };
        }
      },
      Math.max(1, Number(concurrency) || 4)
    );
  }
}

export { verifySource };
