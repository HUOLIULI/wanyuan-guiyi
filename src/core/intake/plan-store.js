/**
 * 预览计划仓库：把「用户看过的这一份预览」留在内存里，确认入库时按 planId 取回。
 *
 * 以前确认时重新解析 textarea，用户预览后改了内容、或远程 URL 内容变了，
 * 实际入库的就不再是被审查过的那一份。这里用短 TTL 的快照把预览和提交绑在一起：
 *   - 最多留 20 份，避免连续预览把手机内存撑大；
 *   - TTL 15 分钟，过期后必须重新预览；
 *   - 可选落盘到 config/intake-plans.json：进程重启后未过期的计划仍能取回，
 *     方便「预览后重启服务再点入库」；不传 file 时保持纯内存，和旧版本一致。
 *
 * 注意：put/delete 仍保持同步返回（{id,expiresAt} / boolean），落盘是串行的异步动作。
 * 调用方需要「响应前保证已写盘」时 await flush()；不 await 也不会影响内存语义，
 * 只是极端情况下重启可能丢最后一份。
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { writeJsonAtomic } from '../atomic.js';

const FILE_VERSION = 1;

export class PreviewPlanStore {
  // 串行写盘链：并发 put/delete 不能各自 rename，否则旧快照可能覆盖新快照。
  #writeChain = Promise.resolve();

  constructor({
    ttlMs = 15 * 60_000,
    max = 20,
    now = Date.now,
    file = '',
    logger = null
  } = {}) {
    this.ttlMs = Math.max(1_000, Number(ttlMs) || 15 * 60_000);
    this.max = Math.max(1, Number(max) || 20);
    this.now = now;
    this.file = file ? String(file) : '';
    this.logger = logger;
    this.plans = new Map();
    this.writeError = null;
    // 构造后立即加载；路由在首次预览/批量入库前 await ready，避免请求打到空 store。
    this.ready = this.#load();
  }

  /** 从磁盘恢复未过期计划；文件不存在/损坏都按「没有历史计划」处理，不阻塞启动。 */
  async #load() {
    if (!this.file) return;
    let parsed;
    try {
      const text = await fs.readFile(this.file, 'utf8');
      parsed = JSON.parse(text);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this.writeError = err;
        this.logger?.warn?.('预览计划读取失败，按空仓库启动', { file: this.file, err: err.message });
      }
      return;
    }
    const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.plans) ? parsed.plans : [];
    const at = this.now();
    const valid = [];
    for (const plan of rows) {
      if (!plan || typeof plan.id !== 'string' || !Array.isArray(plan.items)) continue;
      const expiresAt = Number(plan.expiresAt);
      // 加载时先按 expiresAt 清过期项，和内存 #prune 的判定保持一致（<= 即过期）。
      if (!Number.isFinite(expiresAt) || expiresAt <= at) continue;
      valid.push(plan);
    }
    // 旧文件可能超过 max：按创建时间从旧到新排序后，只保留最新的 max 份。
    valid.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
    for (const plan of valid.slice(-this.max)) this.plans.set(plan.id, plan);
  }

  #prune() {
    const at = this.now();
    for (const [id, plan] of this.plans) {
      if (plan.expiresAt <= at) this.plans.delete(id);
    }
  }

  /** 把当前快照排进串行写盘队列。深拷贝一次，避免异步写盘期间业务对象被改写。 */
  #scheduleSave() {
    if (!this.file) return;
    let snapshot;
    try {
      snapshot = JSON.parse(JSON.stringify({
        version: FILE_VERSION,
        savedAt: new Date(this.now()).toISOString(),
        plans: [...this.plans.values()]
      }));
    } catch (err) {
      this.writeError = err;
      this.logger?.warn?.('预览计划序列化失败，本次不落盘', { err: err.message });
      return;
    }
    // 先捕获上一段链再赋值：回调里若读 this.#writeChain 会拿到「正在构造的新链」，
    // 形成 Promise 等自己的死锁。ready 保证加载结束后才写，避免覆盖磁盘上的历史计划。
    const previous = this.#writeChain;
    const writeJob = this.ready
      .then(() => previous)
      .then(() => writeJsonAtomic(this.file, snapshot));
    this.#writeChain = writeJob.catch((err) => {
      // 写失败不能让后续 put/delete 的链断掉；错误保留给调用方排查。
      this.writeError = err;
      this.logger?.warn?.('预览计划落盘失败', { file: this.file, err: err?.message || String(err) });
    });
  }

  /** 等待当前所有已调度的写盘完成（路由在返回前调用）。 */
  flush() {
    return this.#writeChain;
  }

  put(plan) {
    this.#prune();
    const id = crypto.randomUUID();
    const expiresAt = this.now() + this.ttlMs;
    this.plans.set(id, { ...plan, id, createdAt: this.now(), expiresAt });
    while (this.plans.size > this.max) {
      const oldest = this.plans.keys().next().value;
      if (oldest === undefined) break;
      this.plans.delete(oldest);
    }
    this.#scheduleSave();
    return { id, expiresAt };
  }

  get(id) {
    this.#prune();
    return this.plans.get(String(id || '')) || null;
  }

  delete(id) {
    const changed = this.plans.delete(String(id || ''));
    if (changed) this.#scheduleSave();
    return changed;
  }

  get size() {
    this.#prune();
    return this.plans.size;
  }
}
