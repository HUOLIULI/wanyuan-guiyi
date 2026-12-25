/**
 * 内置调度器：不依赖系统 cron，插件跑在手机壳子里也能「自己干自己的活」。
 *
 * 为什么不用 cron：绿色包解压即用，用户机器上不一定有 crontab；
 * 也不该为了每天备份一次配置，要求用户去配一道系统级任务。
 *
 * 设计取舍：
 *   - 一分钟一跳，按「上次运行 + 间隔」判断到期，重启后不用重新计时；
 *   - 同一作业永不并发（running 集合），避免慢作业叠起来；
 *   - 状态落 config/automation.json，失败也记，方便看「上次为什么没跑成」；
 *   - 定时器 unref，不拖住进程退出。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../core/atomic.js';

/** 读配置：坏了就当没配过，不能让一个 JSON 语法错误把自动化整体卡死。 */
async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
import { JOBS, JOB_IDS, runQuarantine } from './jobs.js';

const HOUR = 3600_000;
const TICK_MS = 60_000;

function defaultState() {
  return { enabled: true, jobs: {}, quarantineFails: {} };
}

export class Automation {
  constructor({ ctx, configDir, logger = null, now = () => Date.now() }) {
    this.ctx = { ...ctx, configDir };
    this.configDir = configDir;
    this.logger = logger;
    this.now = now;
    this.file = path.join(configDir, 'automation.json');
    this.state = defaultState();
    this.running = new Set();
    this.timer = null;
  }

  async load() {
    const saved = await readJson(this.file).catch(() => null);
    if (saved && typeof saved === 'object') {
      this.state = { ...defaultState(), ...saved, jobs: { ...(saved.jobs || {}) } };
    }
    // 作业清单以代码为准：代码里删掉的作业，配置里残留也不显示
    for (const id of Object.keys(this.state.jobs)) {
      if (!JOB_IDS.includes(id)) delete this.state.jobs[id];
    }
    await this.#persist();
    return this;
  }

  jobConfig(id) {
    const job = JOBS.find((j) => j.id === id);
    if (!job) return null;
    const saved = this.state.jobs[id] || {};
    return {
      id,
      title: job.title,
      desc: job.desc,
      enabled: saved.enabled === undefined ? job.enabled : Boolean(saved.enabled),
      everyHours: Number(saved.everyHours) > 0 ? Number(saved.everyHours) : job.everyHours
    };
  }

  list() {
    const now = this.now();
    return JOBS.map((job) => {
      const cfg = this.jobConfig(job.id);
      const saved = this.state.jobs[job.id] || {};
      const lastRun = Number(saved.lastRun) || 0;
      const next = cfg.enabled && this.state.enabled ? lastRun + cfg.everyHours * HOUR : 0;
      return {
        ...cfg,
        lastRun,
        nextRun: next,
        due: Boolean(next && next <= now),
        running: this.running.has(job.id),
        lastResult: saved.lastResult || null
      };
    });
  }

  summary() {
    const jobs = this.list();
    return {
      enabled: this.state.enabled,
      running: jobs.filter((j) => j.running).length,
      jobs: jobs.length,
      enabledJobs: jobs.filter((j) => j.enabled).length,
      nextAt: jobs.filter((j) => j.nextRun).map((j) => j.nextRun).sort((a, b) => a - b)[0] || 0,
      lastRun: jobs.map((j) => j.lastRun).filter(Boolean).sort((a, b) => b - a)[0] || 0
    };
  }

  async setEnabled(enabled) {
    this.state.enabled = Boolean(enabled);
    this.state.reason = this.state.enabled ? '' : 'manual';
    this.state.by = 'automation';
    this.state.at = Date.now();
    await this.#persist();
    this.logger?.info(this.state.enabled ? '自动化已开启' : '自动化已暂停');
    return this.summary();
  }

  async updateJob(id, { enabled, everyHours } = {}) {
    if (!this.jobConfig(id)) throw new Error(`没有这个作业：${id}`);
    const cur = this.jobConfig(id);
    const next = { ...(this.state.jobs[id] || {}), enabled: cur.enabled, everyHours: cur.everyHours };
    if (enabled !== undefined) {
      next.enabled = Boolean(enabled);
      next.reason = next.enabled ? '' : 'manual';
      next.by = 'automation';
      next.at = Date.now();
    }
    if (everyHours !== undefined) {
      const h = Number(everyHours);
      if (!Number.isFinite(h) || h <= 0 || h > 24 * 30) throw new Error('间隔要在 1 小时到 720 小时之间');
      next.everyHours = h;
    }
    this.state.jobs[id] = next;
    await this.#persist();
    return this.list().find((j) => j.id === id);
  }

  /** 立刻跑一次（界面上的「跑一次」）。手动跑不受总开关和作业开关限制。 */
  async run(id, { manual = true } = {}) {
    const job = JOBS.find((j) => j.id === id);
    if (!job) throw new Error(`没有这个作业：${id}`);
    if (this.running.has(id)) return { skipped: true, reason: '上一次还没跑完' };
    this.running.add(id);
    const startedAt = this.now();
    try {
      const opts = id === 'quarantine' ? { state: this.state, maxPerRun: 50 } : {};
      const result = await job.run(this.ctx, opts);
      if (id === 'quarantine' && result.fails) this.state.quarantineFails = result.fails;
      this.state.jobs[id] = {
        ...(this.state.jobs[id] || {}),
        lastRun: startedAt,
        lastResult: { ok: true, at: startedAt, ms: this.now() - startedAt, summary: summarize(result) }
      };
      this.logger?.info('自动化作业完成', { job: id, summary: this.state.jobs[id].lastResult.summary });
      return this.state.jobs[id].lastResult;
    } catch (err) {
      this.state.jobs[id] = {
        ...(this.state.jobs[id] || {}),
        lastRun: startedAt,
        lastResult: { ok: false, at: startedAt, ms: this.now() - startedAt, error: err.message }
      };
      this.logger?.warn('自动化作业失败', { job: id, err: err.message });
      return this.state.jobs[id].lastResult;
    } finally {
      this.running.delete(id);
      await this.#persist();
      void manual;
    }
  }

  /** 一次调度：把到期的作业挨个跑一遍。返回跑了哪些。 */
  async tick() {
    if (!this.state.enabled) return [];
    const due = this.list().filter((j) => j.due && !j.running);
    const ran = [];
    for (const job of due) {
      await this.run(job.id, { manual: false });
      ran.push(job.id);
    }
    return ran;
  }

  start() {
    if (this.timer) return false;
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger?.warn('自动化调度失败', { err: err.message }));
    }, TICK_MS);
    this.timer.unref?.();
    this.logger?.info('自动化调度已启动', this.summary());
    return true;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async restoreQuarantined() {
    const { runRestoreQuarantined } = await import('./jobs.js');
    const result = await runRestoreQuarantined(this.ctx);
    // 连续失败计数也得一起清：否则下次停源作业一跑，刚恢复的源又立刻被判死停掉
    for (const id of result.ids) delete this.state.quarantineFails[id];
    await this.#persist();
    return result;
  }

  async #persist() {
    await writeJsonAtomic(this.file, this.state);
  }
}

/** 结果压成一句人话，界面直接显示，不用再解析对象。 */
function summarize(result = {}) {
  if (result.skippedReason) return `跳过：${result.skippedReason}`;
  if (result.kind === 'iptv') {
    const bad = Array.isArray(result.failed) ? result.failed.length : 0;
    const wait = result.backoff ? `，退避 ${result.backoff}` : '';
    return `重拉 ${result.attempted || 0} 个直播源：变化 ${result.changed || 0}，无变化 ${result.unchanged || 0}${bad ? `，失败 ${bad}` : ''}${wait}`;
  }
  if (Array.isArray(result.refreshed)) {
    const bad = Array.isArray(result.failed) ? result.failed.length : 0;
    const wait = result.backoff ? `，退避 ${result.backoff}` : '';
    return `刷新 ${result.refreshed.length} 个节目单源${bad ? `，失败 ${bad} 个` : ''}${wait}`;
  }
  if (result.files !== undefined) return `备份 ${result.files} 个文件，保留 ${result.kept} 份`;
  if (result.changed !== undefined) return `扫描 ${result.scanned} 条，归位 ${result.changed} 条`;
  if (result.disabled !== undefined) return `检查 ${result.checked} 条，停用 ${result.disabled} 条，待观察 ${result.waiting} 条`;
  if (result.added !== undefined) return `同步完成，上游 ${result.upstreams} 个`;
  return '完成';
}

export { runQuarantine };
