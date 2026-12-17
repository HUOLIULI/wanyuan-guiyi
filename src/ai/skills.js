import { sha1 } from '../core/text.js';
/**
 * 源技能库：把「一次成功的修复/生成」沉淀成可复用经验，并按成败自进化。
 *
 * 一条技能 = 站点特征（host）+ 能力类型 + 补丁片段。
 * 下次遇到同 host 或同模板家族时先试技能，命中率高的技能会被提权（trusted）。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export class SkillBook {
  constructor({ file, logger = null } = {}) {
    this.file = file;
    this.logger = logger;
    this.items = [];
    this.loaded = false;
  }

  async load() {
    if (this.loaded) return this.items;
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(text);
      this.items = Array.isArray(parsed.items) ? parsed.items : [];
    } catch {
      this.items = [];
    }
    this.loaded = true;
    return this.items;
  }

  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify({ version: 1, items: this.items }, null, 2) + '\n', 'utf8');
  }

  list({ kind, host, limit = 100 } = {}) {
    return this.items
      .filter((it) => (!kind || it.kind === kind) && (!host || it.host === host))
      .sort((a, b) => (b.level === 'trusted') - (a.level === 'trusted') || b.score - a.score)
      .slice(0, limit);
  }

  best({ kind, host } = {}) {
    return this.list({ kind, host })[0] || null;
  }

  /**
   * 记录一次经验。signature 用来区分同一站点下的不同补丁（默认按补丁内容哈希）。
   * @param {object} input {kind, host, patch, signature, ok, note, sourceId}
   */
  async learn({ kind = 'source', host = '', patch = {}, signature = '', ok = true, note = '', sourceId = '' } = {}) {
    await this.load();
    const sig = signature || sha1(JSON.stringify(patch)).slice(0, 12);
    let item = this.items.find((it) => it.kind === kind && it.host === host && it.signature === sig);
    if (!item) {
      item = {
        id: `sk-${sha1(`${kind}|${host}|${sig}`).slice(0, 10)}`,
        kind,
        host,
        signature: sig,
        patch,
        success: 0,
        fail: 0,
        score: 0,
        level: 'new',
        note: '',
        sourceId: '',
        createdAt: new Date().toISOString(),
        updatedAt: ''
      };
      this.items.push(item);
    }
    if (ok) item.success += 1;
    else item.fail += 1;
    item.score = item.success - item.fail * 1.5;
    item.level = item.success >= 3 && item.success / (item.success + item.fail) >= 0.7 ? 'trusted' : item.success > 0 ? 'usable' : 'weak';
    item.note = note || item.note;
    item.sourceId = sourceId || item.sourceId;
    item.updatedAt = new Date().toISOString();
    await this.save();
    return item;
  }

  /** 定期压缩：同一 host 同一 kind 只保留得分最高的一条，避免技能库无限膨胀。 */
  async distill() {
    await this.load();
    const best = new Map();
    for (const item of this.items) {
      const key = `${item.kind}|${item.host}`;
      const prev = best.get(key);
      if (!prev || item.score > prev.score) best.set(key, item);
    }
    const before = this.items.length;
    this.items = [...best.values()];
    await this.save();
    return { before, after: this.items.length };
  }

  stats() {
    const byLevel = {};
    for (const it of this.items) byLevel[it.level] = (byLevel[it.level] || 0) + 1;
    return { total: this.items.length, byLevel };
  }
}

