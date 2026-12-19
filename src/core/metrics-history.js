/** 指标时序：每次 /metrics 或定时作业落一行，保留最近 N 行，用于看趋势而不是只看当前值。 */
import fs from 'node:fs/promises';
import path from 'node:path';

export class MetricsHistory {
  constructor({ file, logger = null, max = 2000, minIntervalMs = 60_000 } = {}) {
    this.file = file || path.join('config', 'metrics-history.jsonl');
    this.logger = logger;
    this.max = Math.max(50, Number(max) || 2000);
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.lastAt = 0;
    this.chain = Promise.resolve();
  }

  record(snapshot, { force = false } = {}) {
    const now = Date.now();
    if (!force && now - this.lastAt < this.minIntervalMs) return Promise.resolve(false);
    this.lastAt = now;
    const row = {
      at: new Date(now).toISOString(),
      version: snapshot.version || '',
      uptime: snapshot.uptime || 0,
      memoryMB: snapshot.memoryMB || 0,
      sources: snapshot.sources || {},
      health: snapshot.health || {},
      play: snapshot.play || {},
      repo: snapshot.repo ? { total: snapshot.repo.total, imported: snapshot.repo.imported, candidates: snapshot.repo.candidates } : null
    };
    this.chain = this.chain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.appendFile(this.file, JSON.stringify(row) + '\n', 'utf8');
      await this.#trim();
    }).catch((err) => this.logger?.warn?.('指标时序写入失败', { err: err.message }));
    return this.chain.then(() => true);
  }

  async #trim() {
    try {
      const text = await fs.readFile(this.file, 'utf8');
      const lines = text.split('\n').filter(Boolean);
      if (lines.length <= this.max) return;
      await fs.writeFile(this.file, lines.slice(-this.max).join('\n') + '\n', 'utf8');
    } catch {
      /* 首次写 */
    }
  }

  async read({ hours = 24, limit = 500 } = {}) {
    let lines = [];
    try {
      lines = (await fs.readFile(this.file, 'utf8')).split('\n').filter(Boolean);
    } catch {
      return { total: 0, rows: [] };
    }
    const since = Date.now() - Math.max(1, Number(hours) || 24) * 3600_000;
    const rows = [];
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        if (Date.parse(row.at) >= since) rows.push(row);
      } catch {
        /* 跳过坏行 */
      }
    }
    return { total: rows.length, rows: rows.slice(-Math.max(1, Number(limit) || 500)) };
  }
}
