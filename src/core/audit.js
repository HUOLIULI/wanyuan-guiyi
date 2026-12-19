/** 轻量审计：只记“谁改了什么”，不记 Key、Token 和规则正文。 */
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;

export class AuditLog {
  constructor({ file, logger = null } = {}) {
    this.file = file || path.join('config', 'audit.jsonl');
    this.logger = logger;
    this.chain = Promise.resolve();
  }

  record(action, { actor = 'admin', target = '', result = 'ok', detail = '' } = {}) {
    const row = {
      at: new Date().toISOString(),
      action: String(action || '').slice(0, 80),
      actor: String(actor || 'admin').slice(0, 40),
      target: String(target || '').slice(0, 160),
      result: String(result || 'ok').slice(0, 20),
      detail: String(detail || '').slice(0, 500)
    };
    this.chain = this.chain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await this.#rotate();
      await fs.appendFile(this.file, JSON.stringify(row) + '\n', 'utf8');
    }).catch((err) => this.logger?.warn?.('审计写入失败', { err: err.message }));
    return this.chain.then(() => row);
  }

  async #rotate() {
    try {
      const st = await fs.stat(this.file);
      if (st.size < MAX_BYTES) return;
      await fs.rename(this.file, `${this.file}.1`).catch(() => {});
    } catch {
      /* 首次写 */
    }
  }

  async list({ limit = 100, action = '' } = {}) {
    let text = '';
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch {
      return { total: 0, rows: [] };
    }
    const rows = text.split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean).filter((x) => !action || x.action === action);
    return { total: rows.length, rows: rows.slice(-Math.max(1, Number(limit) || 100)).reverse() };
  }
}
