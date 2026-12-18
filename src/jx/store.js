/**
 * JX 解析规则仓库。
 *
 * 目录约定（后者同名不覆盖前者）：
 *   config/jx/*.js | *.cjs   用户规则，drpy-node 的 jx 文件可直接丢进来
 *   config/jx/*.json          不写代码的声明式规则（web / json）
 *   jx/*.js                   随包内置规则（可选）
 *
 * 文件名就是 `/parse/<文件名>` 里的解析器名字，`_` 开头的文件是私有库，不注册。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { JxRuntime } from './runtime.js';
import { pickMediaUrl, pickIframe, isMediaUrl } from './auto.js';
import { AppError, ErrorCode } from '../core/errors.js';

const RULE_NAME = /^[A-Za-z0-9_\-\u3400-\u9fff]{1,80}$/;
const RULE_EXT = new Set(['.js', '.cjs', '.json']);
export const AUTO_RULE_NAME = '自动嗅探';
export const AUTO_RULE_ALIAS = 'auto';
export function isAutoName(name) {
  return name === AUTO_RULE_NAME || name === AUTO_RULE_ALIAS;
}

export class JxStore {
  constructor({ configDir, rootDir = path.resolve('.'), logger = null, config = {} } = {}) {
    this.configDir = configDir;
    this.rootDir = rootDir;
    this.logger = logger;
    this.config = {
      enabled: config.enabled !== false,
      autoParse: config.autoParse !== false,
      allowPrivate: config.allowPrivate === true,
      timeout: Number(config.timeout) || 12_000,
      dirs: Array.isArray(config.dirs) ? config.dirs : []
    };
    this.rules = new Map();
    this.errors = [];
    this.runtime = new JxRuntime({
      logger,
      allowPrivate: this.config.allowPrivate,
      timeout: this.config.timeout,
      parseList: () => this.list()
    });
  }

  async load() {
    this.rules.clear();
    this.errors = [];
    if (!this.config.enabled) return this;
    const dirs = [
      ...this.config.dirs,
      path.join(this.configDir || '.', 'jx'),
      path.join(this.rootDir || '.', 'jx')
    ];
    const seenDirs = new Set();
    for (const raw of dirs) {
      const dir = path.resolve(raw);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      await this.#loadDir(dir);
    }
    // 允许把规则直接写在 config/jx.json 的 rules 数组里，省一个文件。
    await this.#loadInline();
    return this;
  }

  async #loadDir(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name.startsWith('_') || name.startsWith('.')) continue;
      if (!RULE_EXT.has(path.extname(name).toLowerCase())) continue;
      await this.#loadFile(path.join(dir, name), name);
    }
  }

  async #loadFile(file, fileName) {
    const base = path.basename(fileName, path.extname(fileName));
    if (!RULE_NAME.test(base)) {
      this.errors.push({ name: base, file, error: '文件名只能包含中文、字母、数字、下划线和短横线' });
      return;
    }
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      this.errors.push({ name: base, file, error: err.message });
      return;
    }
    try {
      if (path.extname(file).toLowerCase() === '.json') {
        const data = JSON.parse(text);
        const rows = Array.isArray(data) ? data : [data];
        for (const [i, row] of rows.entries()) {
          this.#register({
            ...row,
            name: String(row.name || (rows.length > 1 ? `${base}-${i + 1}` : base)),
            kind: 'json',
            file
          });
        }
        return;
      }
      const loaded = this.runtime.inspect(text, base);
      if (!loaded.meta?.url && !loaded.lazy) {
        throw new Error('没有找到 jx 元信息或 lazy()');
      }
      this.#register({
        name: base,
        kind: 'js',
        file,
        meta: loaded.meta,
        lazy: loaded.lazy,
        context: loaded.context
      });
    } catch (err) {
      this.errors.push({ name: base, file, error: err.message });
      this.logger?.warn?.('JX 规则加载失败', { name: base, file, err: err.message });
    }
  }

  async #loadInline() {
    let data;
    try {
      data = JSON.parse(await fs.readFile(path.join(this.configDir || '.', 'jx.json'), 'utf8'));
    } catch {
      return;
    }
    const rows = Array.isArray(data?.rules) ? data.rules : [];
    for (const row of rows) {
      try {
        this.#register({ ...row, kind: 'json', inline: true, file: path.join(this.configDir || '.', 'jx.json') });
      } catch (err) {
        this.errors.push({ name: row?.name || '', error: err.message });
      }
    }
  }

  #register(rule) {
    const name = String(rule.name || '').trim();
    if (!RULE_NAME.test(name)) throw new Error(`解析器名字不合法：${name}`);
    // JS 规则把 jx 元信息放在 rule.meta；JSON 规则直接平铺。合并后再归一化。
    const meta = normalizeRuleMeta(rule.meta ? { ...rule.meta, ...rule } : rule, name);
    if (this.rules.has(name)) {
      // 用户目录先加载，内置目录后加载；同名只保留先来的（用户覆盖内置）。
      return;
    }
    this.rules.set(name, {
      name,
      kind: rule.kind === 'js' ? 'js' : 'json',
      file: rule.file || '',
      inline: rule.inline === true,
      enabled: meta.enabled,
      meta,
      lazy: rule.lazy || null,
      context: rule.context || null
    });
  }

  list({ enabledOnly = false } = {}) {
    return [...this.rules.values()]
      .filter((r) => !enabledOnly || r.enabled)
      .map((r) => ({
        name: r.name,
        type: r.meta.type,
        url: r.meta.url || '',
        ext: r.meta.ext,
        header: r.meta.header,
        enabled: r.enabled,
        kind: r.kind,
        file: r.file
      }));
  }

  get(name) {
    return this.rules.get(String(name || '')) || null;
  }

  hasRules() {
    return this.list({ enabledOnly: true }).length > 0;
  }

  async parse(name, target, params = {}) {
    if (isAutoName(name)) {
      if (!this.config.autoParse) {
        throw new AppError(ErrorCode.SOURCE_DISABLED, '自动嗅探已关闭', 403);
      }
      const started = Date.now();
      const result = await this.sniff(target, params);
      return { name: AUTO_RULE_NAME, ...result, cost: Date.now() - started };
    }
    const rule = this.get(name);
    if (!rule) throw new AppError(ErrorCode.NOT_FOUND, `解析 ${name} not found`, 404);
    if (!rule.enabled) throw new AppError(ErrorCode.SOURCE_DISABLED, `解析 ${name} 已停用`, 403);
    const started = Date.now();
    const result = await this.runtime.parse(rule, target, params);
    return { ...result, cost: Date.now() - started };
  }

  /**
   * 内置自动嗅探：只做“页面里已经写明地址”的场景，失败返回空串。
   * 单独暴露出来，播放兜底和 /parse/auto 共用同一条路径。
   */
  async sniff(target, { headers = {}, maxHops = 1 } = {}) {
    const input = String(target || '').trim();
    if (!/^https?:\/\//i.test(input)) throw new Error('url 只支持 http/https');
    if (isMediaUrl(input)) return { code: 200, url: input };
    let current = input;
    const seen = new Set();
    for (let hop = 0; hop <= Math.max(0, Number(maxHops) || 0); hop += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      let res;
      try {
        res = await this.runtime.client.get(current, {
          headers: { ...(headers || {}) },
          timeout: this.config.timeout,
          allowPrivate: this.config.allowPrivate
        });
      } catch (err) {
        this.logger?.debug?.('JX 自动嗅探请求失败', { url: current, err: err.message });
        return { code: 404, url: '', msg: err.message };
      }
      const media = pickMediaUrl(res.text, current);
      if (media) {
        return { code: 200, url: media, header: { Referer: current } };
      }
      const iframe = pickIframe(res.text, current);
      if (!iframe || iframe === current || seen.has(iframe)) break;
      current = iframe;
    }
    return { code: 404, url: '', msg: '页面里没有找到可直接播放的媒体地址' };
  }

  /**
   * T4 / DSPlayer 的 parses 列表。URL 指向本服务的 /parse/<name>，token 走路径，
   * 避免壳子在 url 后面拼目标地址时把 query 里的 token 挤坏。
   */
  t4Parses({ baseUrl = '', token = '' } = {}) {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const rows = this.list({ enabledOnly: true }).map((rule) => {
      const pathName = encodeURIComponent(rule.name);
      const url = token
        ? `${base}/parse/${encodeURIComponent(token)}/${pathName}?url=`
        : `${base}/parse/${pathName}?url=`;
      return {
        name: rule.name,
        type: rule.type,
        url: rule.url || url,
        ext: rule.ext,
        header: rule.header
      };
    });
    if (this.config.autoParse) {
      const pathName = encodeURIComponent(AUTO_RULE_NAME);
      rows.push({
        name: AUTO_RULE_NAME,
        type: 1,
        url: token
          ? `${base}/parse/${encodeURIComponent(token)}/${pathName}?url=`
          : `${base}/parse/${pathName}?url=`
      });
    }
    return rows;
  }

  /**
   * 播放兜底：按 URL 平台/线路名挑规则，逐个试到出直链为止。
   * 返回 null 表示没有规则或全部失败，调用方仍可回退到嗅探 / 交给壳子。
   */
  async parseFor(target, { flag = '', timeout = 0 } = {}) {
    if (!this.config.autoParse || !/^https?:\/\//i.test(String(target || ''))) return null;
    const all = [...this.rules.values()].filter((r) => r.enabled);
    const ranked = rankRules(all, target, flag);
    for (const rule of ranked) {
      try {
        const out = await this.runtime.parse(rule, target, { flag });
        const url = String(out?.url || '').trim();
        if (!url || url === target || out?.redirect) continue;
        if (!isDirectMedia(url)) continue;
        return { name: rule.name, url, headers: rule.meta.header || {}, cost: out.cost };
      } catch (err) {
        this.logger?.debug?.('JX 兜底解析失败', { rule: rule.name, url: String(target).slice(0, 160), err: err.message });
      }
    }
    // 用户规则都没出直链时，再试内置嗅探：页面里直接写了 m3u8 的占大多数，
    // 这一步不依赖任何配置，所以放在最后当兜底，不抢用户规则的优先级。
    const sniffed = await this.sniff(target).catch(() => null);
    if (sniffed?.url && isDirectMedia(sniffed.url)) {
      return { name: AUTO_RULE_NAME, url: sniffed.url, headers: sniffed.header || {}, cost: 0 };
    }
    return null;
  }

  async saveJsonRule(input) {
    const rule = normalizeRuleMeta(input, String(input?.name || '').trim());
    if (!this.configDir) throw new Error('没有配置目录，不能保存 JX 规则');
    const dir = path.join(this.configDir, 'jx');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${rule.name}.json`);
    const payload = {
      name: rule.name,
      type: rule.type,
      url: rule.url,
      urls: rule.urls,
      jsonPath: rule.jsonPath,
      header: rule.header,
      ext: rule.ext,
      enabled: rule.enabled
    };
    await fs.writeFile(file, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await this.load();
    return this.get(rule.name);
  }

  async removeJsonRule(name) {
    const rule = this.get(name);
    if (!rule) return false;
    if (rule.inline) {
      throw new AppError(ErrorCode.BAD_REQUEST, '规则来自 config/jx.json 的 rules 数组，请直接改配置', 400);
    }
    if (rule.kind !== 'json' || !rule.file || path.extname(rule.file).toLowerCase() !== '.json') {
      throw new AppError(ErrorCode.BAD_REQUEST, '只能通过接口删除 JSON 规则，JS 规则请直接删文件', 400);
    }
    // 只允许删用户配置目录里的规则；随包内置的 jx/example.json 不能被管理接口删掉。
    const allowed = path.resolve(this.configDir || '.', 'jx') + path.sep;
    if (!path.resolve(rule.file).startsWith(allowed)) {
      throw new AppError(ErrorCode.BAD_REQUEST, '内置规则不能在管理接口删除，请直接改包内文件', 400);
    }
    await fs.unlink(rule.file).catch(() => {});
    await this.load();
    return true;
  }
}

function normalizeRuleMeta(input = {}, name = '') {
  const ruleName = String(name || input.name || '').trim();
  if (!RULE_NAME.test(ruleName)) throw new Error(`解析器名字不合法：${ruleName}`);
  const type = Number(input.type);
  return {
    name: ruleName,
    type: Number.isFinite(type) ? type : 1,
    url: String(input.url || '').trim(),
    urls: Array.isArray(input.urls) ? input.urls.map(String).filter(Boolean) : [],
    jsonPath: String(input.jsonPath || '$.url').trim(),
    ext: input.ext && typeof input.ext === 'object' ? input.ext : {},
    header: input.header && typeof input.header === 'object' ? input.header : {},
    enabled: input.enabled !== false
  };
}

function rankRules(rules, target, flag) {
  const host = (() => {
    try {
      return new URL(target).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  const platform = platformOf(host);
  const score = (rule) => {
    const flags = Array.isArray(rule.meta.ext?.flag) ? rule.meta.ext.flag.map((x) => String(x).toLowerCase()) : [];
    let value = 0;
    if (platform && flags.includes(platform)) value += 100;
    if (flag && flags.includes(String(flag).toLowerCase())) value += 50;
    if (rule.meta.type === 0) value += 10;
    if (rule.meta.type === 1) value += 5;
    return value;
  };
  return [...rules].sort((a, b) => score(b) - score(a));
}

function platformOf(host) {
  if (/qq\.com$|\.qq\.com$/.test(host)) return 'qq';
  if (/iqiyi\.com$|\.iqiyi\.com$/.test(host)) return 'qiyi';
  if (/youku\.com$|\.youku\.com$/.test(host)) return 'youku';
  if (/mgtv\.com$|\.mgtv\.com$/.test(host)) return 'mgtv';
  if (/sohu\.com$|\.sohu\.com$/.test(host)) return 'sohu';
  if (/le\.com$|\.le\.com$|letv\.com$/.test(host)) return 'letv';
  if (/bilibili\.com$|\.bilibili\.com$/.test(host)) return 'bilibili';
  return '';
}

export function isDirectMedia(url) {
  return /\.(m3u8|mp4|flv|mkv|ts|m4v)(\?|#|$)/i.test(String(url || ''));
}
