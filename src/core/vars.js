/**
 * 源变量持久化：Legado 的 source.setVariable / java.put 会存登录 token、Cookie、翻页游标之类，
 * 只放内存里换个进程（或网关热更新重建适配器）就丢了，所以落到 config/vars.json。
 *
 * 结构：{ version:1, sources:{ [sourceId]: { key: 'value' } } }
 */
import fs from 'node:fs';
import path from 'node:path';

const stores = new Map();
const MAX_VALUE = 4000;
const MAX_KEYS = 200;
const MAX_SOURCES = 500;

export class VarsStore {
  static for(configDir) {
    const dir = configDir || path.join(process.cwd(), 'config');
    if (!stores.has(dir)) stores.set(dir, new VarsStore(path.join(dir, 'vars.json')));
    return stores.get(dir);
  }

  constructor(file) {
    this.file = file;
    this.state = { version: 1, sources: {} };
    this.timer = null;
    this.load();
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data && typeof data.sources === 'object' && data.sources) {
        this.state = { version: 1, sources: data.sources };
      }
    } catch {
      /* 首次运行没有文件 */
    }
    return this.state;
  }

  get(sourceId) {
    const vars = this.state.sources[String(sourceId)] || {};
    return { ...vars };
  }

  set(sourceId, vars) {
    const id = String(sourceId);
    const clean = {};
    let count = 0;
    for (const [k, v] of Object.entries(vars || {})) {
      if (v === undefined || v === null) continue;
      const text = typeof v === 'string' ? v : safeStringify(v);
      if (text.length > MAX_VALUE) continue;
      clean[k] = text;
      count += 1;
      if (count >= MAX_KEYS) break;
    }
    this.state.sources[id] = clean;
    if (Object.keys(this.state.sources).length > MAX_SOURCES) {
      // 只保留最近写入的一部分，避免文件无限膨胀
      const ids = Object.keys(this.state.sources).slice(-MAX_SOURCES);
      const next = {};
      for (const key of ids) next[key] = this.state.sources[key];
      this.state.sources = next;
    }
    this.#schedule();
    return clean;
  }

  clear(sourceId) {
    delete this.state.sources[String(sourceId)];
    this.#schedule();
  }

  #schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 300);
    this.timer.unref?.();
  }

  flush() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch {
      /* 磁盘不可写时静默，内存变量仍然可用 */
    }
  }
}

// 进程退出时把去抖中的变量落盘，避免刚 setVariable 就退出导致丢票据
process.once('exit', () => {
  for (const store of stores.values()) {
    try {
      store.flush();
    } catch {
      /* ignore */
    }
  }
});

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
