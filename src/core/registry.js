/**
 * 源注册表：负责「发现源 → 读入原始内容 → 归一成 SourceEntry」。
 *
 * 支持的来源形态：
 *   1. config/sources.json 中的注册项（file / url / raw）
 *   2. Legado 书源导出 JSON（单条或数组，含 rssSource）
 *   3. TVBox 配置 JSON（含 sites[]，一个配置展开成多个虚拟源）
 *   4. drpy2 / drpy3 的 .js 源文件，TVBox Python 源 .py
 *
 * 注册表只做「装载与元数据」，不执行源逻辑；执行交给 adapters。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from './atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { AppError, ErrorCode } from './errors.js';
import { fetchText } from './safe-fetch.js';
import { parseLooseJson } from './json-loose.js';
import { categoryOf, categoryFromMedia } from './taxonomy.js';
import { aliasKeysOf, identityOf, mergeAliases } from './identity.js';
import { exists } from './fs.js';
import { applyEnabledState, normalizeEnabledState } from './enabled-state.js';

// 应用根（src 的上一级）：config/、examples/ 都相对它，与启动目录无关
const APP_ROOT = path.resolve(new URL('../..', import.meta.url).pathname);

/**
 * 本地源文件边界：API 的 `file` 字段只允许应用目录，或 WANYUAN_IMPORT_DIRS
 * 显式追加的目录。CLI 导入直接读文件后传 raw，不受这里限制。
 */
export async function safeLocalSourceFile(file) {
  const raw = String(file || '').trim();
  if (!raw) throw new AppError(ErrorCode.BAD_REQUEST, '缺少本地文件路径', 400);
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(APP_ROOT, raw);
  let real;
  try {
    real = await fs.realpath(abs);
  } catch {
    throw new AppError(ErrorCode.BAD_REQUEST, `本地源文件不存在：${raw}`, 400);
  }
  const extra = String(process.env.WANYUAN_IMPORT_DIRS || '')
    .split(path.delimiter)
    .map((one) => one.trim())
    .filter(Boolean);
  const roots = [APP_ROOT, ...extra];
  const resolved = [];
  for (const root of roots) {
    try {
      resolved.push(await fs.realpath(path.resolve(root)));
    } catch {
      resolved.push(path.resolve(root));
    }
  }
  if (!resolved.some((root) => real === root || real.startsWith(root + path.sep))) {
    throw new AppError(
      ErrorCode.BAD_REQUEST,
      `为安全起见，本地源文件只能放在应用目录或 WANYUAN_IMPORT_DIRS 指定目录内：${raw}`,
      400
    );
  }
  return real;
}

export const ENGINE = {
  LEGADO: 'legado',
  LEGADO_RSS: 'legado-rss',
  TVBOX_JSON: 'tvbox-json',
  TVBOX_XML: 'tvbox-xml',
  DRPY3: 'drpy3',
  DRPY2: 'drpy2',
  PYTHON: 'tvbox-py',
  // 海阔/香雅情一脉的「采集规则 JSON」：切片规则，不是 TVBox 接口
  JSON_RULE: 'json-rule',
  // 猫源：一个本地子进程里挂着几十个站点，每个站点一个源实例（见 src/catvod/）
  CATVOD: 'catvod'
};

/**
 * 板块：管理台按「Legado / TVBox / IPTV」三块分区管源。
 * 引擎是技术实现，板块是用户脑子里的分类——书源和漫画源在同一个板块里，
 * 因为它们都是 Legado 的 JSON；drpy、py、cat、cms 都归 TVBox，因为它们都是壳子里的影视源。
 */
export const BOARD = {
  LEGADO: 'legado',
  TVBOX: 'tvbox',
  IPTV: 'iptv'
};

const BOARD_BY_ENGINE = {
  [ENGINE.LEGADO]: BOARD.LEGADO,
  [ENGINE.LEGADO_RSS]: BOARD.LEGADO,
  [ENGINE.TVBOX_JSON]: BOARD.TVBOX,
  [ENGINE.TVBOX_XML]: BOARD.TVBOX,
  [ENGINE.DRPY3]: BOARD.TVBOX,
  [ENGINE.DRPY2]: BOARD.TVBOX,
  [ENGINE.PYTHON]: BOARD.TVBOX,
  [ENGINE.CATVOD]: BOARD.TVBOX,
  [ENGINE.JSON_RULE]: BOARD.TVBOX
};

/** 引擎 → 板块。没登记的引擎按 TVBox 算（影视源占多数，猜错的代价最小）。 */
export function boardOf(engine) {
  return BOARD_BY_ENGINE[engine] || BOARD.TVBOX;
}

/** 源的接入点指纹：用来判断「同 id 但其实是另一个站」以及批量导入去重。 */
export function endpointKey(entry = {}) {
  const raw = entry.raw;
  if (raw && typeof raw === 'object') {
    const url =
      raw.bookSourceUrl ||
      raw.rssSourceUrl ||
      raw.rssUrl ||
      raw.api ||
      raw['主页url'] ||
      raw['分类url'] ||
      raw['分类链接'] ||
      raw['首页推荐链接'] ||
      raw.class_url ||
      raw.search_url ||
      (looksLikeRssSource(raw) ? raw.sourceUrl : '') ||
      '';
    if (url) return String(url).trim().replace(/\/+$/, '').toLowerCase();
  }
  if (raw && typeof raw === 'object' && raw.key) {
    // 猫源：本地端口每次启动都可能不同，指纹只能用「哪个猫源 + 哪个站点」
    return `catvod:${raw.hostId || raw.host || ''}/${raw.key}`.toLowerCase();
  }
  if (typeof raw === 'string' && raw.trim()) return `inline:${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
  return String(entry.url || entry.file || '').trim().replace(/\/+$/, '').toLowerCase();
}

const MEDIA_BY_ENGINE = {
  [ENGINE.LEGADO]: 'novel',
  [ENGINE.LEGADO_RSS]: 'rss',
  [ENGINE.TVBOX_JSON]: 'video',
  [ENGINE.TVBOX_XML]: 'video',
  [ENGINE.DRPY3]: 'video',
  [ENGINE.DRPY2]: 'video',
  [ENGINE.PYTHON]: 'video',
  [ENGINE.CATVOD]: 'video',
  [ENGINE.JSON_RULE]: 'video'
};

export class SourceRegistry {
  constructor({ configDir = 'config', logger = null, persist = true } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    this.persist = persist;
    this.entries = new Map();
    // 单调递增的变更号：出口/源池缓存靠它判断“源集合或导出字段有没有变”，
    // 比每次请求重新遍历 357 条源做指纹便宜得多。
    this.revision = 1;
    this.quiet = false;
    this.runtimeFile = path.join(configDir, 'sources.runtime.json');
  }

  /**
   * 从磁盘整表重载（配置恢复用）。
   * 必须先清空内存 entries，否则 load 会追加，恢复后变成「旧源 + 新源」的并集。
   */
  async reload() {
    this.entries.clear();
    this.revision += 1;
    return this.load();
  }

  /** 读取 config/sources.json + sources/*.json + sources.runtime.json。 */
  async load() {
    const main = path.join(this.configDir, 'sources.json');
    const dir = path.join(this.configDir, 'sources');
    const loaded = [];

    if (await exists(main)) {
      const cfg = await readJson(main);
      this.server = cfg.server || {};
      for (const item of cfg.sources || []) loaded.push(item);
    }
    if (await exists(dir)) {
      for (const name of await fs.readdir(dir)) {
        if (!/\.json$/i.test(name)) continue;
        const file = path.join(dir, name);
        const payload = await readJson(file);
        // 目录下的文件可以是完整导出（书源数组 / TVBox 配置），也可以是注册项数组
        if (Array.isArray(payload) || payload.sites) {
          // 本地显式配置文件不做跨文件去重：用户写两份同站规则就是想要两份
          const added = await this.importPayload(payload, { origin: file, persist: false, dedupe: false });
          loaded.push(...added);
        } else if (payload.sources) {
          for (const item of payload.sources) loaded.push({ ...item, file: item.file || file });
        } else if (payload.bookSourceUrl || payload.rssUrl) {
          // 本地显式配置文件不做跨文件去重：用户写两份同站规则就是想要两份
          const added = await this.importPayload(payload, { origin: file, persist: false, dedupe: false });
          loaded.push(...added);
        }
      }
    }
    // 运行时源是本工程的命根子（两百多个源的完整规则）。早先 save 直接 writeFile 覆盖，
    // 进程恰好在写的那一刻被回收就留下 0 字节文件，下次启动等于「所有源凭空消失」。
    // 现在写入走 tmp+rename 原子替换，并保留 .bak；读的时候发现主文件被截断就回退 .bak。
    let runtimeFile = this.runtimeFile;
    try {
      const st = await fs.stat(runtimeFile);
      if (st.size === 0 && (await exists(`${runtimeFile}.bak`))) {
        this.logger?.warn('运行时源文件是空的，改用备份', { file: runtimeFile });
        runtimeFile = `${runtimeFile}.bak`;
      }
    } catch {
      /* 还没有运行时文件 */
    }
    if (await exists(runtimeFile)) {
      let cfg = null;
      try {
        cfg = await readJson(runtimeFile);
      } catch (err) {
        if (runtimeFile !== `${this.runtimeFile}.bak` && (await exists(`${this.runtimeFile}.bak`))) {
          this.logger?.warn('运行时源文件解析失败，改用备份', { err: err.message });
          cfg = await readJson(`${this.runtimeFile}.bak`).catch(() => null);
        } else {
          this.logger?.warn('运行时源文件解析失败', { err: err.message });
        }
      }
      for (const item of cfg?.sources || []) loaded.push(item);
    }

    const before = this.entries.size;
    this.quiet = true;
    try {
      for (const item of loaded) {
        try {
          await this.register(item);
        } catch (err) {
          this.logger?.warn('注册源失败', { id: item.id || item.name, err: err.message });
        }
      }
    } finally {
      this.quiet = false;
    }
    // 旧版本把 TVBox 的 csp_Xxx（CatVod 内置站点名）当 JS 源码注册成了 drpy2，
    // 这些条目一条也跑不了。启动时统一摘出来归档，别让它们继续污染源池和 T4。
    await this.#archiveCspEntries();
    const list = this.list();
    const byType = {};
    for (const s of list) byType[s.mediaType || 'other'] = (byType[s.mediaType || 'other'] || 0) + 1;
    this.logger?.info('源已就绪', { total: list.length, added: list.length - before, byType });
    return list;
  }

  /**
   * 注册一个源。
   * @param {object} input
   * @param {string} [input.engine]
   * @param {string} [input.file] 相对项目根或绝对路径
   * @param {string} [input.url]
   * @param {object|string} [input.raw]
   */
  async register(input = {}) {
    if (!input || typeof input !== 'object') throw badSource('注册项必须是对象');
    let entry = { ...input };
    if (!entry.id && entry.name) entry.id = slug(entry.name);
    if (!entry.id) entry.id = `src-${shortHash(JSON.stringify(entry)).slice(0, 6)}`;
    entry.id = slug(entry.id);

    let old = this.entries.get(entry.id);
    let previousAliases = [];
    if (old) {
      // 同名不等于同源：同 id 但接入点不同（两个站同名）时换一个带指纹的 id，避免互相覆盖
      await this.#hydrate(entry);
      const a = endpointKey(old);
      const b = endpointKey(entry);
      if (a && b && a !== b) {
        const suffix = crypto.createHash('sha1').update(`${b}|${entry.engine || ''}`).digest('hex').slice(0, 6);
        let candidate = `${entry.id}-${suffix}`;
        let n = 2;
        while (this.entries.has(candidate)) candidate = `${entry.id}-${suffix}-${n++}`;
        entry.id = candidate;
        old = null;
      }
    }
    if (old) {
      // 同 id 且同接入点：视为热更新。模块重导时上游清单总带 enabled:true，
      // 不能用它覆盖用户在源池里的停用选择；启停只由显式 PATCH/bulk 改。
      if (entry.module && old.module && entry.module === old.module) entry.enabled = old.enabled;
      entry.enabled = entry.enabled ?? old.enabled;
      previousAliases = Array.isArray(old.aliases) ? old.aliases : [];
      this.entries.delete(entry.id);
    }

    await this.#hydrate(entry);
    entry.engine = entry.engine || detectEngine(entry.raw, entry);
    entry.mediaType = entry.mediaType || mediaTypeOf(entry);
    entry.name = entry.name || guessName(entry.raw) || entry.id;
    entry.enabled = entry.enabled !== false;
    entry.timeout = Number(entry.timeout) || 15_000;
    entry = normalizeGroupFields(entry);
    if (!entry.group) entry.group = entry.channel === 'adult' ? 'adult' : '';
    // 频道归属：显式传了就用（导入时按源包频道写死），没传留给 ChannelService 启动时判定
    if (entry.channel) entry.channel = String(entry.channel).toLowerCase();
    // 模块归属：卸载模块时靠它一次性摘掉这个模块装进来的源
    if (entry.module) entry.module = String(entry.module);
    // `@webjs:` 是 Legado 的 WebView 规则：脚本里有 location/document/DOM 操作，
    // 只有在 App 的网页视图里才跑得起来，纯 Node 侧没有 window。这类源不是「坏了」，
    // 是「本架构跑不了」——体检要能把它和「规则写错」分开，别每次都报可修的红。
    entry.needsWebview = /@webjs:/i.test(safeStringify(entry.raw));
    // 逻辑身份在归一化之后算：名字/媒体类型/raw 都已就位，热更新也能继承旧别名。
    const identity = identityOf({ ...entry, aliases: mergeAliases(previousAliases, entry.aliases) });
    entry.canonicalId = identity.canonicalId;
    entry.aliases = identity.aliases;

    this.entries.set(entry.id, entry);
    this.revision += 1;
    if (this.persist) this.#scheduleSave();
    // 启动时一次注册上百个源，每个都打 info 会把壳子的日志窗刷满、也拖慢启动。
    // 批量加载期间走 debug，load() 结束后打一条汇总。
    if (this.quiet) {
      this.logger?.debug('源已注册', { id: entry.id, engine: entry.engine, mediaType: entry.mediaType });
    } else {
      this.logger?.info('源已注册', { id: entry.id, engine: entry.engine, mediaType: entry.mediaType });
    }
    return entry;
  }

  /** 批量导入任意受支持的载体（书源 JSON / TVBox 配置 / 源文件内容）。 */
  async importPayload(payload, { origin = '', persist = true, dedupe = true, extra = {} } = {}) {
    const known = new Map();
    if (dedupe) {
      for (const item of this.entries.values()) {
        const key = endpointKey(item);
        if (key) known.set(key, item.id);
      }
    }
    const out = [];
    let skipped = 0;
    for (const entry of await expandPayload(payload, { origin })) {
      // extra 由模块层带进来（channel / module 归属），展开器不感知这些业务字段
      const added = await this.register({ ...entry, ...extra, persist });
      const key = endpointKey(added);
      if (dedupe && key && known.has(key) && known.get(key) !== added.id) {
        // 同接入点已有别的源：回滚这次注册，保留先到的那条
        this.entries.delete(added.id);
        this.revision += 1;
        skipped += 1;
        continue;
      }
      if (key) known.set(key, added.id);
      out.push(added);
    }
    out.skipped = skipped;
    if (skipped && this.persist) this.#scheduleSave();
    return out;
  }

  /** 把 `raw=csp_Xxx` 的假 drpy 源摘出可执行清单，归档到 config/legacy-csp.json。 */
  async #archiveCspEntries() {
    const bad = [...this.entries.values()].filter(
      (e) => e.engine === ENGINE.DRPY2 && /^csp_[A-Za-z0-9_]+$/.test(String(e.raw || '').trim())
    );
    if (!bad.length) return 0;
    const file = path.join(this.configDir, 'legacy-csp.json');
    let prev = [];
    try {
      prev = JSON.parse(await fs.readFile(file, 'utf8')).entries || [];
    } catch {
      /* 首次归档 */
    }
    const seen = new Set(prev.map((e) => e.id));
    const entries = [
      ...prev,
      ...bad
        .filter((e) => !seen.has(e.id))
        .map((e) => ({
          id: e.id,
          name: e.name,
          engine: e.engine,
          mediaType: e.mediaType,
          raw: e.raw,
          origin: e.origin,
          archivedAt: new Date().toISOString()
        }))
    ];
    await writeJsonAtomic(file, { version: 1, at: new Date().toISOString(), reason: 'csp site mistaken for drpy2', entries }, { backup: true });
    for (const e of bad) this.entries.delete(e.id);
    this.revision += bad.length ? 1 : 0;
    if (this.persist) await this.save();
    this.logger?.warn('已摘除 csp 假源', { count: bad.length, archive: file });
    return bad.length;
  }

  async #hydrate(entry) {
    if (entry.raw !== undefined && entry.raw !== null) {
      if (typeof entry.raw === 'string' && /\.(js|py)$/i.test(entry.file || '')) {
        // 保持原样
      }
      return;
    }
    if (entry.file) {
      // 相对路径按应用根解析：装到手机插件里 cwd 是壳子的工作目录，
      // 按 cwd 找 examples/py/x.py 会找不到
      const file = path.isAbsolute(entry.file) ? entry.file : path.resolve(APP_ROOT, entry.file);
      const text = await fs.readFile(file, 'utf8');
      entry.file = file;
      entry.raw = /\.json$/i.test(file) ? parseJsonLoose(text, file) : text;
      entry.origin = entry.origin || file;
      return;
    }
    if (entry.url) {
      const engine = String(entry.engine || '').toLowerCase();
      const isScript = /\.(js|py)(\?|$)/i.test(entry.url);
      // TVBox 的 api 地址是运行时接口，不是源文件：除脚本与 Legado 书源外一律不预拉取
      const isRemoteSource = isScript || engine === ENGINE.LEGADO || engine === ENGINE.LEGADO_RSS || entry.type === 'legado';
      if (!isRemoteSource) {
        entry.origin = entry.origin || entry.url;
        return;
      }
      const res = await fetchText(entry.url, {
        headers: { ...(entry.headers || {}) },
        timeout: Number(entry.timeout) || 20_000
      });
      const text = res.text;
      entry.raw = looksJson(text) ? parseJsonLoose(text, entry.url) : text;
      entry.origin = entry.origin || entry.url;
      return;
    }
    if (entry.type === 'legado' || entry.type === 'tvbox-config') {
      throw badSource(`注册项 ${entry.id} 缺少 file/url/raw`);
    }
  }

  /**
   * 源清单一律按频道过滤：`channel` 是「纯净 pure / 圣人 adult」的出口归属，
   * 与 mediaType/board 平级，不是标签。不过滤就等于两个出口不存在。
   */
  list({ mediaType, engine, group, enabled, board, channel } = {}) {
    const wantChannel = channel ? String(channel).toLowerCase() : '';
    return [...this.entries.values()].filter((e) => {
      // 已合并的别名源不在源池/出口出现，但旧 id 仍可通过 get() 解析到主源
      if (e.aliasOf) return false;
      if (board && boardOf(e.engine) !== board) return false;
      if (mediaType && e.mediaType !== mediaType) return false;
      if (engine && e.engine !== engine) return false;
      if (group && e.group !== group) return false;
      if (enabled !== undefined && e.enabled !== enabled) return false;
      if (wantChannel && wantChannel !== 'all' && String(e.channel || 'pure').toLowerCase() !== wantChannel) return false;
      return true;
    });
  }

  /** 不跟随别名，拿原始条目（合并/删除/改字段时用）。 */
  getRaw(id) {
    return this.entries.get(slug(id));
  }

  /** 跟随 aliasOf 解析到主源；最多 8 层，防环。 */
  get(id) {
    let entry = this.entries.get(slug(id));
    let depth = 0;
    while (entry?.aliasOf && depth++ < 8) entry = this.entries.get(slug(entry.aliasOf));
    return entry || null;
  }

  /**
   * 合并同名/同作品源：保留 keepId，其余标成 aliasOf 并停用。
   * 不物理删除，旧 id 仍能解析到主源；随时可以 unmerge 恢复。
   */
  async mergeSources(keepId, ids = []) {
    const keep = this.entries.get(slug(keepId));
    if (!keep || keep.aliasOf) throw badSource(`主源不存在或已是别名：${keepId}`);
    const merged = [];
    for (const id of ids) {
      const old = this.entries.get(slug(id));
      if (!old || old.id === keep.id || old.aliasOf) continue;
      old.aliasWasEnabled = old.enabled !== false;
      // 合并不是「用户手动停用」，必须留下可审计的原因；否则读侧只能把它归成 legacy，
      // 管理台也就答不出「这条源为什么不在池里」。
      // 注意先写状态再挂 aliasOf：setEnabled 走 get() 会解析别名，先挂就会改到主源。
      this.setEnabled(old.id, false, { by: 'merge', reason: 'merged' });
      old.aliasOf = keep.id;
      // 合并后的主源要记住被并入的 id/名字，否则下次查重又变成陌生人。
      keep.aliases = mergeAliases(keep.aliases, aliasKeysOf(old), [`id:${old.id}`]);
      merged.push(old.id);
    }
    if (merged.length) await this.save();
    if (merged.length) this.revision += 1;
    return { keep: keep.id, merged };
  }

  /** 撤销一条别名，恢复合并前的启停状态。 */
  async unmergeSource(id) {
    const entry = this.entries.get(slug(id));
    if (!entry?.aliasOf) throw badSource(`不是别名源：${id}`);
    const keep = entry.aliasOf;
    entry.enabled = entry.aliasWasEnabled !== false;
    delete entry.aliasOf;
    delete entry.aliasWasEnabled;
    // 撤销后旧 id 重新独立，主源不再把它算作自己的别名。
    const keepEntry = this.entries.get(slug(keep));
    if (keepEntry) keepEntry.aliases = (keepEntry.aliases || []).filter((x) => x !== `id:${entry.id}`);
    // 恢复也走同一状态入口：清掉合并原因，保留 by/at 便于审计。
    this.setEnabled(entry.id, entry.enabled, { by: 'unmerge', reason: '' });
    await this.save();
    this.revision += 1;
    return { id: entry.id, keep, enabled: entry.enabled };
  }

  /**
   * 启用/停用（运行时源会落盘；手写 sources.json 里的源重启后恢复配置值）。
   * meta 是统一状态 { reason, by, at, clearQuarantine }，只补这一条，不批量迁移。
   */
  setEnabled(id, enabled, meta = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    applyEnabledState(entry, enabled, meta);
    this.revision += 1;
    if (this.persist) this.#scheduleSave();
    return entry;
  }

  /** 读侧归一，不写回；缺字段的老数据按 legacy 布尔处理。 */
  enabledState(id) {
    const entry = this.get(id);
    return entry ? normalizeEnabledState(entry) : null;
  }

  /** 局部改字段（翻页策略这类「补丁」落这里，不动用户的原始规则）。 */
  patch(id, fields = {}) {
    const entry = this.get(id);
    if (!entry) return null;
    // 启停一律走同一状态模型：还允许老调用方在 patch 里带 enabled，
    // 但不能绕过 reason/by 直接改布尔值。
    if ('enabled' in fields) {
      applyEnabledState(entry, fields.enabled, { by: 'patch', reason: fields.enabled ? '' : 'manual' });
    }
    for (const [k, v] of Object.entries(fields)) {
      if (k === 'enabled') continue;
      if (v === undefined) delete entry[k];
      else entry[k] = v;
    }
    this.revision += 1;
    if (this.persist) this.#scheduleSave();
    return entry;
  }

  remove(id) {
    const key = slug(id);
    const ok = this.entries.delete(key);
    if (ok) this.revision += 1;
    if (ok && this.persist) this.#scheduleSave();
    return ok;
  }

  #scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.save().catch((err) => this.logger?.warn('保存运行时源失败', { err: err.message }));
    }, 200);
    this.saveTimer.unref?.();
  }

  /** 运行时新增的源落盘到 sources.runtime.json，不污染用户手写的 sources.json。 */
  /**
   * 落盘串行化。
   * 启模块时会连续 register + save（每个子服务登记自己的 CMS 源），
   * 并发写同一个 3MB JSON 既浪费又会互相踩掉，这里排成一条队。
   */
  save() {
    const run = () => this.#saveNow();
    this.saving = (this.saving || Promise.resolve()).then(run, run);
    return this.saving;
  }

  async #saveNow() {
    const sources = [...this.entries.values()]
      .filter((e) => e.origin !== 'config/sources.json')
      .map((e) => ({
        id: e.id,
        name: e.name,
        engine: e.engine,
        mediaType: e.mediaType,
        // 频道/模块归属必须落盘：重启后靠它决定进哪个出口、卸载时摘源
        channel: e.channel,
        module: e.module,
        group: e.group,
        // 逻辑身份：重启后同站/同名的聚类不能从头再猜；别名只存名字与接入点，
        // 不含 header/cookie，避免把凭证写进池子可读字段。
        canonicalId: e.canonicalId || undefined,
        aliases: Array.isArray(e.aliases) && e.aliases.length ? e.aliases : undefined,
        // 分类来源必须落盘：只落 group 的话，重启后手改标记丢失，
        // 下一轮自动分类会把用户确认过的分类改回去。
        groupSource: e.groupSource || undefined,
        aiClass: e.aiClass && typeof e.aiClass === 'object' ? e.aiClass : undefined,
        // 来源包也要落盘：只落 group 的话，重启后「这条来自哪个包」就丢了，
        // 页面按包排查时只能看到空值
        pack: e.pack,
        enabled: e.enabled,
        // 统一启停状态必须落盘，否则重启后只剩布尔值，「为什么关」又丢了。
        // additive：老文件没有这些字段，读侧按 legacy 布尔处理。
        reason: e.reason,
        by: e.by,
        at: e.at,
        // 制源生成标记：从哪个输入地址、什么时候生成；additive，老文件没有就不写。
        fromUrl: e.fromUrl || undefined,
        generatedAt: e.generatedAt || undefined,
        // 自动隔离标记：以前不在白名单里，写进内存后一重启就丢，隔离清单会凭空清空。
        quarantined: e.quarantined && typeof e.quarantined === 'object' ? e.quarantined : undefined,
        timeout: e.timeout,
        headers: e.headers,
        // 应用根内的文件写成相对路径：绝对路径出了这台机器就是死链
        file: e.file && !e.file.startsWith(this.configDir)
          ? (e.file.startsWith(APP_ROOT + path.sep) ? path.relative(APP_ROOT, e.file) : e.file)
          : undefined,
        url: e.url,
        paging: e.paging && typeof e.paging === 'object' ? e.paging : undefined,
        raw: typeof e.raw === 'object' ? e.raw : e.raw && typeof e.raw === 'string' && !e.file ? e.raw : undefined,
        // 修复记录必须落盘：早期漏了这一行，服务一重启「回滚」就找不到备份，
        // 修坏的规则只能靠人去翻仓库原始 JSON
        repaired: e.repaired && typeof e.repaired === 'object' ? e.repaired : undefined,
        aliasOf: e.aliasOf || undefined,
        aliasWasEnabled: e.aliasOf ? (e.aliasWasEnabled !== false) : undefined,
        origin: e.origin
      }));
    await writeJsonAtomic(this.runtimeFile, { sources }, { backup: true });
  }
}

/**
 * 把任意受支持的载荷展开成「候选源条目」（不注册、不落盘）。
 * registry.importPayload 与源仓库（repo/pull）共用这一份逻辑，避免两套识别口径。
 */
/**
 * TVBox XML 配置：`<sites><site key="…" name="…" type="…" api="…"/></sites>`
 * 解析成 sites[]，之后与 JSON 配置走同一套展开逻辑。
 * 放在这里而不是 intake：importPayload 要在读入时就认 XML，不能反过来依赖上层。
 */
export function expandXmlConfig(text) {
  const src = String(text || '');
  if (!/^\s*<\?xml|^\s*<sites/i.test(src)) return null;
  const sites = [];
  const re = /<site\b([^>]*?)\/?>/gi;
  let m;
  while ((m = re.exec(src))) {
    const attrs = {};
    const attrRe = /([\w:-]+)\s*=\s*"([^"]*)"|([\w:-]+)\s*=\s*'([^']*)'/g;
    let a;
    while ((a = attrRe.exec(m[1]))) attrs[a[1] || a[3]] = a[2] ?? a[4];
    if (!attrs.api || attrs.disabled === '1') continue;
    sites.push(attrs);
  }
  return sites.length ? { sites } : null;
}

export function looksLikeJsonRule(item = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  if (Array.isArray(item.sites) || item.bookSourceUrl !== undefined) return false;
  const nameless = item['数组'] && (item['分类url'] || item['分类链接'] || item['主页url']);
  const name = item['站名'] || item['规则名'] || item.title || item.name || (nameless ? '采集规则' : '');
  return Boolean(
    name &&
      (item['数组'] ||
        item['分类url'] ||
        item['搜索url'] ||
        item['主页url'] ||
        item.cat_arr_rule ||
        item.class_url ||
        item.search_url ||
        item['分类链接'] ||
        item['首页推荐链接'])
  );
}

export async function expandPayload(payload, { origin = '' } = {}) {
  // 直接给了一段 XML 文本：先解析成 sites 配置
  if (typeof payload === 'string') {
    const cfg = expandXmlConfig(payload);
    if (cfg) {
      payload = cfg;
    } else {
      const parsed = parseLooseJson(payload);
      if (!parsed) return [];
      payload = parsed;
    }
  }
  const list = Array.isArray(payload) ? payload : [payload];
  const out = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;

    // TVBox 聚合配置：一个 sites[] 展开成多个虚拟源
    if (Array.isArray(item.sites)) {
      for (const site of item.sites) {
        if (!site?.api || site.disabled === 1) continue;
        const entry = await entryFromTvBoxSite(site, origin);
        if (entry) out.push(entry);
      }
      continue;
    }

    // 采集规则 JSON（海阔 / 香雅情）：一条规则就是一个站，不展开
    if (looksLikeJsonRule(item)) {
      const name = String(item['站名'] || item['规则名'] || item.title || item.name || '采集规则');
      const base = String(
        item['主页url'] ||
          item['首页推荐链接'] ||
          item['分类url'] ||
          item['分类链接'] ||
          item.class_url ||
          item.search_url ||
          ''
      );
      out.push({
        id: `json-rule-${slug(name)}-${shortHash(base || name).slice(0, 6)}`,
        name,
        engine: ENGINE.JSON_RULE,
        mediaType: 'video',
        raw: item,
        origin
      });
      continue;
    }

    // Legado 书源 / 订阅源
    const isRss = looksLikeRssSource(item);
    if (isRss || item.bookSourceUrl !== undefined || item.bookSourceName !== undefined) {
      const url = item.bookSourceUrl || item.rssUrl || item.rssSourceUrl || item.sourceUrl || '';
      out.push({
        id: `${isRss ? 'rss' : 'legado'}-${slug(item.bookSourceName || item.rssSourceName || item.name || 'source')}-${shortHash(url).slice(0, 6)}`,
        name: item.bookSourceName || item.rssSourceName || item.sourceName || item.name || '未命名源',
        engine: isRss ? ENGINE.LEGADO_RSS : ENGINE.LEGADO,
        mediaType: mediaTypeOfLegado(item, isRss),
        // Legado 的 bookSourceGroup 是用户自己的分组（「玄幻」「都市」），
        // 直接塞进 group 会把分类字典冲成自由文本，这里单列成 userGroup
        userGroup: Array.isArray(item.bookSourceGroup) ? item.bookSourceGroup[0] : item.bookSourceGroup || '',
        raw: item,
        origin
      });
      continue;
    }

    // 已经是注册项形态
    if (item.engine || item.file || item.url || item.raw) {
      out.push({ ...item, origin: item.origin || origin });
    }
  }
  return out;
}

/**
 * 把「分类」和「用户自己的分组」分开。
 *
 * 踩过的坑：Legado 的 bookSourceGroup 是用户的「玄幻/都市」，TVBox 的 group 是「推荐」，
 * 早期直接把这两个字段写进 entry.group，分类字典里就长出一堆自由文本，
 * 界面上表现为「未分类」一大堆、分类筛选条永远对不上数。
 * 现在字典外的值一律退到 userGroup（原样保留、只是不参与分类），
 * entry.group 只允许字典里的 id，没有就按媒体类型兜底。
 */
export function normalizeGroupFields(entry = {}) {
  const given = typeof entry.group === 'string' ? entry.group.trim() : '';
  if (given && !categoryOf(given)) {
    if (!entry.userGroup) entry.userGroup = given;
    entry.group = '';
  } else {
    entry.group = categoryOf(given) ? given : '';
  }
  if (!entry.group) {
    entry.group = entry.channel === 'adult' ? 'adult' : categoryFromMedia(entry.mediaType);
  }
  if (typeof entry.userGroup !== 'string') entry.userGroup = entry.userGroup ? String(entry.userGroup) : '';
  return entry;
}

/** TVBox site → 注册项：.py/.js 拉代码，其余按 api 协议走。 */
export async function entryFromTvBoxSite(site, origin = '') {
  const api = String(site.api || '').trim();
  if (!api) return null;
  const base = {
    id: `tvbox-${slug(site.key || site.name || 'site')}-${shortHash(api).slice(0, 6)}`,
    name: site.name || site.key || 'TVBox 站点',
    userGroup: site.group || '',
    headers: site.header || site.headers || {},
    origin
  };
  // csp_Xxx 是 CatVod dex 里的内置站点名，不是 URL，也不是 JS 源码。
  // 以前这里按 type=3 去 fetch，拿到 "csp_Douban" 文本就当 drpy2 注册，
  // 结果源池里多出几十条永远跑不了的假源。配置级入口交给 endpoints 模块聚合。
  if (/^csp_[A-Za-z0-9_]+$/i.test(api)) return null;
  if (/\.py(\?|$)/i.test(api)) {
    return { ...base, engine: ENGINE.PYTHON, url: api };
  }
  if (/\.js(\?|$)/i.test(api) || Number(site.type) === 3) {
    const code = /^https?:/i.test(api) ? (await fetchText(api, { timeout: 20_000 })).text : api;
    return { ...base, engine: /export\s+default|@header/.test(code) ? ENGINE.DRPY3 : ENGINE.DRPY2, raw: code, url: undefined };
  }
  // type 0/1/4 与 ext 都按 TVBox 协议处理，返回体是 JSON 还是 XML 由运行时再判
  return { ...base, engine: ENGINE.TVBOX_JSON, url: api, site };
}

export function detectEngine(raw, entry = {}) {
  const hint = String(entry.engine || entry.type || '').toLowerCase();
  if (hint && Object.values(ENGINE).includes(hint)) return hint;
  if (hint === 'legado-book' || hint === 'book') return ENGINE.LEGADO;
  if (hint === 'drpy' || hint === 'js') return /export\s+default|@header\s*\(/.test(String(raw)) ? ENGINE.DRPY3 : ENGINE.DRPY2;
  if (hint === 'py' || hint === 'python' || hint === 'hipy') return ENGINE.PYTHON;

  if (raw && typeof raw === 'object') {
    if (raw.rssUrl !== undefined || raw.rssSourceUrl !== undefined) return ENGINE.LEGADO_RSS;
    if (raw.bookSourceUrl === undefined && raw.sourceUrl !== undefined &&
        (raw.articleStyle !== undefined || raw.ruleArticles !== undefined || raw.sourceName !== undefined)) {
      return ENGINE.LEGADO_RSS;
    }
    if (raw.bookSourceUrl !== undefined) return ENGINE.LEGADO;
    if (looksLikeJsonRule(raw)) return ENGINE.JSON_RULE;
    if (raw.sites) return ENGINE.TVBOX_JSON;
  }
  if (typeof raw === 'string') {
    if (/^\s*(import|from)\s+\w|def\s+\w+\s*\(/.test(raw)) return ENGINE.PYTHON;
    if (/export\s+default|@header\s*\(/.test(raw)) return ENGINE.DRPY3;
    if (/\b(?:var|let|const)\s+rule\s*=|\brule\s*=\s*\{/.test(raw)) return ENGINE.DRPY2;
    // 很多 TVBox JS 源不写 rule，直接 `let host` + `function getList`，以前会被判成
    // 「无法识别」；它们和 drpy2 共用同一个沙箱，按 JS 源收下即可。
    if (/\b(?:async\s+)?function\s+\w+|\b(?:let|const)\s+\w+\s*=/.test(raw)) return ENGINE.DRPY2;
  }
  if (entry.url) return ENGINE.TVBOX_JSON;
  throw new AppError(ErrorCode.BAD_REQUEST, '无法识别源类型，请显式指定 engine', 400);
}

export function mediaTypeOf(entry = {}) {
  if (entry.mediaType) return entry.mediaType;
  if (entry.engine === ENGINE.LEGADO) return mediaTypeOfLegado(entry.raw, false);
  return MEDIA_BY_ENGINE[entry.engine] || 'video';
}

/** Legado 官方 rssSource 导出用 sourceUrl/sourceName，别只认我们自己的 rssSourceUrl。 */
export function looksLikeRssSource(item = {}) {
  if (!item || typeof item !== 'object') return false;
  if (item.bookSourceUrl !== undefined) return false;
  if (item.rssUrl !== undefined || item.rssSourceUrl !== undefined) return true;
  return (
    item.sourceUrl !== undefined &&
    (item.sourceName !== undefined ||
      item.articleStyle !== undefined ||
      item.ruleArticles !== undefined ||
      item.ruleContent !== undefined)
  );
}

function mediaTypeOfLegado(raw = {}, isRss = false) {
  if (isRss || raw.rssUrl !== undefined || raw.rssSourceUrl !== undefined) return 'rss';
  // Legado 官方导出的 rssSource 用 sourceUrl/sourceName（没有 rss 前缀），这里兜住
  if (raw.bookSourceUrl === undefined && raw.sourceUrl !== undefined &&
      (raw.sourceName !== undefined || raw.articleStyle !== undefined || raw.ruleArticles !== undefined)) {
    return 'rss';
  }
  const t = Number(raw.bookSourceType ?? 0);
  // 不少漫画站作者没填 bookSourceType，靠名称兜一层（不影响 T4：正文是图片就会输出 pics://）
  if (t === 0) {
    const name = String(raw.bookSourceName || raw.name || '');
    if (/漫画|漫畫|comic|manga/i.test(name) && !/小说|小說/.test(name)) return 'comic';
  }
  return ['novel', 'audio', 'comic', 'file'][t] || 'novel';
}

function guessName(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') {
    const m = /title:\s*['"]([^'"]+)/.exec(raw);
    return m ? m[1] : '';
  }
  return raw.bookSourceName || raw.rssSourceName || raw.name || raw.meta?.title || '';
}

export function slug(input) {
  const s = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return s || `src-${shortHash(String(input)).slice(0, 6)}`;
}

function shortHash(input) {
  return crypto.createHash('sha1').update(String(input)).digest('hex');
}

export function parseJsonLoose(text, file) {
  try {
    return JSON.parse(stripBom(text));
  } catch (err) {
    // 兼容 // 注释与尾逗号（部分源仓库会带注释）
    const cleaned = stripBom(text)
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/,\s*([}\]])/g, '$1');
    try {
      return JSON.parse(cleaned);
    } catch {
      throw new AppError(ErrorCode.PARSE_ERROR, `JSON 解析失败：${file || ''} ${err.message}`, 400);
    }
  }
}

function looksJson(text) {
  const t = stripBom(String(text)).trim();
  return t.startsWith('{') || t.startsWith('[');
}

function stripBom(s) {
  return String(s).replace(/^\uFEFF/, '');
}

async function readJson(file) {
  return parseJsonLoose(await fs.readFile(file, 'utf8'), file);
}

function badSource(message) {
  return new AppError(ErrorCode.BAD_REQUEST, message, 400);
}

/** JSON 化但绝不抛：规则里可能有循环引用（极少见），检测标记不值得让注册失败。 */
function safeStringify(value) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return '';
  }
}
