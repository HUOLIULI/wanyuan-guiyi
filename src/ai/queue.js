/** 修源队列：把“哪些源坏过、修到哪一步”落盘，服务重启不丢。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../core/atomic.js';

const ACTIVE = new Set(['queued', 'diagnosed', 'repairing']);
const STATUS = new Set(['queued', 'diagnosed', 'repairing', 'repaired', 'verified', 'failed', 'site', 'skipped']);

export class RepairQueue {
  constructor({ file, logger = null } = {}) {
    this.file = file || path.join('config', 'ai-queue.json');
    this.logger = logger;
    this.state = { version: 1, updatedAt: '', items: {} };
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.state = {
        version: raw.version || 1,
        updatedAt: raw.updatedAt || '',
        items: raw.items && typeof raw.items === 'object' ? raw.items : {}
      };
    } catch {
      /* 没有队列文件 */
    }
    return this;
  }

  async save() {
    this.state.updatedAt = new Date().toISOString();
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  /** 入队；已在队列且没结束的条目不重复加。 */
  async add(list = [], { reason = '', force = false } = {}) {
    const at = new Date().toISOString();
    let added = 0;
    for (const entry of list) {
      const id = String(entry?.id || '').trim();
      if (!id) continue;
      const old = this.state.items[id];
      if (old && ACTIVE.has(old.status) && !force) continue;
      this.state.items[id] = {
        id,
        name: entry.name || '',
        engine: entry.engine || '',
        mediaType: entry.mediaType || '',
        status: 'queued',
        cause: old?.cause || '',
        note: reason || old?.note || '',
        attempts: Number(old?.attempts || 0),
        sourceId: entry.sourceId || old?.sourceId || '',
        createdAt: old?.createdAt || at,
        updatedAt: at
      };
      added += 1;
    }
    if (added) await this.save();
    return added;
  }

  async patch(id, patch = {}) {
    const row = this.state.items[id];
    if (!row) return null;
    if (patch.status && STATUS.has(patch.status)) row.status = patch.status;
    for (const key of ['cause', 'note', 'sourceId']) {
      if (patch[key] !== undefined) row[key] = String(patch[key] || '');
    }
    if (patch.attempts !== undefined) row.attempts = Number(patch.attempts) || 0;
    row.updatedAt = new Date().toISOString();
    await this.save();
    return row;
  }

  take({ status = ['queued', 'failed', 'site'], limit = 10 } = {}) {
    const want = new Set(Array.isArray(status) ? status : [status]);
    return Object.values(this.state.items)
      .filter((x) => want.has(x.status) && Number(x.attempts || 0) < 5)
      .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
      .slice(0, Math.max(1, Number(limit) || 10));
  }

  list({ status = '', limit = 200 } = {}) {
    const rows = Object.values(this.state.items)
      .filter((x) => !status || x.status === status)
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, Math.max(1, Number(limit) || 200));
    return { ...this.stats(), rows };
  }

  stats() {
    const counts = {};
    for (const row of Object.values(this.state.items)) counts[row.status] = (counts[row.status] || 0) + 1;
    return {
      total: Object.keys(this.state.items).length,
      queued: counts.queued || 0,
      active: (counts.diagnosed || 0) + (counts.repairing || 0),
      repaired: counts.repaired || 0,
      verified: counts.verified || 0,
      failed: (counts.failed || 0) + (counts.site || 0),
      counts,
      updatedAt: this.state.updatedAt || ''
    };
  }
}
