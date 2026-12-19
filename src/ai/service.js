/**
 * AI 服务门面：造源、修源、技能库。
 * 服务端路由与 CLI 共用这一层，避免两边行为不一致。
 */
import path from 'node:path';
import { AppError, ErrorCode } from '../core/errors.js';
import { generateSource, verifySource } from './generator.js';
import { fixSource, diagnoseSource } from './fixer.js';
import { triageFailure } from './triage.js';
import { classifySources } from './classify.js';
import { SkillBook } from './skills.js';
import { aiSettings } from './provider.js';
import { pMap, probeEntry } from '../repo/probe.js';

export class AiService {
  constructor({ configDir = 'config', registry, gateway = null, config = {}, logger = null } = {}) {
    this.configDir = configDir;
    this.registry = registry;
    this.gateway = gateway;
    this.config = config;
    this.logger = logger;
    this.skills = new SkillBook({ file: path.join(configDir, 'ai-skills.json'), logger });
  }

  async load() {
    await this.skills.load();
    this.settings = aiSettings(this.config);
    return this;
  }

  status() {
    const enabled = Boolean(this.settings?.enabled);
    const key = String(this.settings?.apiKey || '');
    // 短 Key 不截末四位，避免把整个 Key 当成“提示”回显。
    const keyHint = key.length >= 8 ? `****${key.slice(-4)}` : (key ? '****' : '');
    const configKey = String(this.config?.ai?.apiKey || '');
    const envKey = String(process.env.WANYUAN_AI_KEY || '');
    const keySource = configKey ? 'config' : (envKey ? 'env' : 'none');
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
      skills: this.skills.stats()
    };
  }

  /** 造源：给站点地址，产出一份 Legado 书源并自检，可选直接入库。 */
  async make({ url, searchUrl = '', name = '', mediaType = 'novel', keyword = '测试', register = true, dryRun = false } = {}) {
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
      config: this.config,
      keyword,
      dryRun,
      logger: this.logger
    });
    if (result.changed && !dryRun) await this.registry.save();
    return result;
  }

  /**
   * 体检 → 修复 的闭环，分两段：
   *   1) 扫：对候选源跑 probeEntry（和批量复检同一口径）挑出真跑不通的；
   *   2) 修：对挑出来的逐个重建规则并当场复验，站点本身挂了的只记一笔。
   * 分开是因为扫描便宜、修复贵：先扫 60 条只为挑出那 3 条坏的，没必要全修。
   */
  async fixBatch({ board = '', engine = '', ids = null, limit = 60, fixLimit = 10, keyword = '测试', dryRun = false, concurrency = 4 } = {}) {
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
    // 只处理 Legado：其余引擎的 fixSource 会直接抛「不支持」
    list = list.filter((e) => String(e.engine || '').startsWith('legado')).slice(0, limit);

    const out = { scanned: list.length, broken: 0, fixed: 0, siteDown: 0, failed: 0, skipped: 0, rows: [] };

    // ---- 1. 扫 ----
    const scans = await pMap(
      list,
      async (entry) => {
        try {
          const probe = await probeEntry(entry, { config: this.config, keyword, logger: this.logger, deep: false });
          return { entry, probe };
        } catch (err) {
          return { entry, probe: { status: 'dead', stage: 'init', error: err.message, ms: 0, count: 0 } };
        }
      },
      Math.max(1, Math.min(6, Number(concurrency) || 4))
    );

    const bad = scans.filter((x) => !['alive', 'slow'].includes(x.probe.status));
    out.skipped = scans.length - bad.length;
    out.broken = bad.length;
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
        const before = await diagnoseSource(entry, { config: this.config, keyword, deep: true, logger: this.logger });
        let result;
        try {
          result = await fixSource({
            entry,
            registry: this.registry,
            gateway: this.gateway,
            skills: this.skills,
            config: this.config,
            keyword,
            dryRun,
            logger: this.logger
          });
        } catch (err) {
          out.failed += 1;
          out.rows.push({ id: entry.id, name: entry.name, result: 'error', note: err.message });
          return null;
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
    if (!dryRun && result.applied) await this.registry.save();
    return result;
  }

  /** 只诊断不修。 */
  async diagnose({ id, keyword = '测试' } = {}) {
    const entry = this.registry.get(id);
    if (!entry) throw new AppError(ErrorCode.SOURCE_NOT_FOUND, `源不存在：${id}`, 404);
    const probe = await diagnoseSource(entry, { config: this.config, keyword, logger: this.logger });
    if (!probe.failing.length) return { ...probe, triage: null, cause: 'ok' };
    const triage = await triageFailure({
      entry,
      probe,
      failing: probe.failing,
      keyword,
      config: this.config,
      logger: this.logger
    });
    return { ...probe, triage, cause: triage.cause };
  }

  listSkills(query = {}) {
    return this.skills.list(query);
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
          const probe = await diagnoseSource(entry, { config: this.config, keyword, deep: false, logger: this.logger });
          const row = { id: entry.id, name: entry.name, status: probe.status, failing: probe.failing, ms: probe.ms };
          if (triage && probe.failing.length) {
            const result = await triageFailure({
              entry,
              probe,
              failing: probe.failing,
              keyword,
              config: this.config,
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
