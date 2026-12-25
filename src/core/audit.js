/** 轻量审计：只记“谁改了什么”，不记 Key、Token 和规则正文。 */
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES = 5 * 1024 * 1024;
const CSV_COLUMNS = ['at', 'action', 'actor', 'target', 'result', 'detail'];

function csvCell(value = '') {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 审计导出：只导已有行，按时间倒序；字段固定，避免 CSV 列漂移。 */
export function auditToCsv(rows = []) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const row of Array.isArray(rows) ? rows : []) {
    lines.push(CSV_COLUMNS.map((key) => csvCell(row?.[key])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export class AuditLog {
  constructor({ file, logger = null } = {}) {
    this.file = file || path.join('config', 'audit.jsonl');
    this.logger = logger;
    this.chain = Promise.resolve();
    this.cache = { sig: '', rows: [] };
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
      this.cache = { sig: '', rows: [] };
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

  /** 轮转后的 `.1` 也算历史：管理台和 CSV 看到的是两份文件合并结果，避免 5MB 后旧记录突然消失。 */
  async #readAll() {
    const files = [`${this.file}.1`, this.file];
    const parts = [];
    const sig = [];
    for (const file of files) {
      try {
        const st = await fs.stat(file);
        sig.push(`${st.mtimeMs}:${st.size}`);
        parts.push(await fs.readFile(file, 'utf8'));
      } catch {
        sig.push('-');
      }
    }
    const cacheSig = sig.join('|');
    if (this.cache.sig === cacheSig) return this.cache.rows;
    const rows = parts.join('').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    this.cache = { sig: cacheSig, rows };
    return rows;
  }

  async list({ limit = 100, action = '', q = '', actor = '', result = '', since = 0, offset = 0 } = {}) {
    const all = await this.#readAll();
    // since 兼容毫秒时间戳与 ISO 字符串：管理台传时间戳，脚本传日期都能用。
    const sinceAt = typeof since === 'number' ? since : Date.parse(String(since || ''));
    const needle = String(q || '').trim().toLowerCase();
    const rows = all.filter((x) => {
      if (action && x.action !== action) return false;
      if (actor && x.actor !== actor) return false;
      if (result && x.result !== result) return false;
      if (Number.isFinite(sinceAt) && sinceAt > 0 && Date.parse(x.at) < sinceAt) return false;
      if (!needle) return true;
      return [x.action, x.actor, x.target, x.result, x.detail]
        .some((v) => String(v || '').toLowerCase().includes(needle));
    });
    const summary = new Map();
    const actors = new Map();
    for (const row of all) {
      summary.set(row.action, (summary.get(row.action) || 0) + 1);
      actors.set(row.actor, (actors.get(row.actor) || 0) + 1);
    }
    const lim = Math.max(1, Number(limit) || 100);
    const off = Math.max(0, Number(offset) || 0);
    return {
      total: rows.length,
      rows: rows.reverse().slice(off, off + lim),
      offset: off,
      limit: lim,
      actions: [...summary.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      actors: [...actors.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    };
  }
}
