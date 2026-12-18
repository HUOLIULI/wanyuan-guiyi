/**
 * 预览计划仓库：把「用户看过的这一份预览」留在内存里，确认入库时按 planId 取回。
 *
 * 以前确认时重新解析 textarea，用户预览后改了内容、或远程 URL 内容变了，
 * 实际入库的就不再是被审查过的那一份。这里用短 TTL 的快照把预览和提交绑在一起：
 *   - 只在内存，不落盘，进程重启自然清空；
 *   - 最多留 20 份，避免连续预览把手机内存撑大；
 *   - TTL 15 分钟，过期后必须重新预览。
 */
import crypto from 'node:crypto';

export class PreviewPlanStore {
  constructor({ ttlMs = 15 * 60_000, max = 20, now = Date.now } = {}) {
    this.ttlMs = Math.max(1_000, Number(ttlMs) || 15 * 60_000);
    this.max = Math.max(1, Number(max) || 20);
    this.now = now;
    this.plans = new Map();
  }

  #prune() {
    const at = this.now();
    for (const [id, plan] of this.plans) {
      if (plan.expiresAt <= at) this.plans.delete(id);
    }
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
    return { id, expiresAt };
  }

  get(id) {
    this.#prune();
    return this.plans.get(String(id || '')) || null;
  }

  delete(id) {
    return this.plans.delete(String(id || ''));
  }

  get size() {
    this.#prune();
    return this.plans.size;
  }
}
