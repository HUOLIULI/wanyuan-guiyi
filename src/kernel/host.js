/**
 * 模块宿主：一个大模块（suite = 万源套件）挂在它下面的一组子模块，
 * 每个子模块都能单独装、单独停、单独卸。
 *
 * 三个硬要求（用户原话）：
 *   「单独为一个大模块，模块下又细分功能的模块」→ 树形，父模块只管分组与生命周期。
 *   「模块还能直接卸载」            → uninstall 不只停用：摘源、停进程、清数据、把包移出加载根。
 *   「避免代码冗余」               → 五个被合并项目不再各养一套启停/探活/端口/代理代码，
 *                                    统一走 kernel（supervisor / bridge / pack / channel）。
 *
 * 卸载为什么不是「删目录」就完事：
 *   源是注册表里的实体，进程是 OS 里的实体，数据在 data/modules 下。三样都要收拾。
 *   顺序固定：停 → 摘源 → 清数据 → 移包 → 落状态，任一步失败都不会留下半个模块。
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { readManifest, normalizeManifest } from './manifest.js';
import { buildAppManifest, looksLikeApp } from './apps.js';
import { createModule, MODULE_STATUS } from './module.js';
import { writeJsonAtomic } from '../core/atomic.js';
import { MODULE_GROUPS } from '../core/taxonomy.js';
import { UpstreamManager } from './upstream.js';

const UNINSTALL_DIR = '.uninstalled';

export class ModuleHost {
  constructor({ ctx, configDir = 'config', dataRoot = 'data/modules', roots = [], logger = null, channels = null } = {}) {
    this.ctx = ctx;
    this.logger = logger || ctx?.logger;
    this.configDir = configDir;
    this.dataRoot = dataRoot;
    this.roots = roots;
    this.channels = channels;
    this.modules = new Map();
    this.state = { modules: {} };
    this.stateFile = path.join(configDir, 'modules.json');
    this.errors = [];
    this.upstreams = new UpstreamManager({
      host: this,
      dataRoot: this.dataRoot,
      logger: this.logger
    });
  }

  // ---------- 加载 ----------

  async load() {
    await fs.mkdir(this.dataRoot, { recursive: true });
    await this.#loadState();
    const byId = await this.#discover();
    this.modules.clear();
    for (const manifest of this.#sort(byId)) {
      const st = this.state.modules[manifest.id] || {};
      // 用户卸载过的不再加载：代码还躺在目录里（内置模块移不走），但入口不该出现
      if (st.installed === false) continue;
      const mod = createModule(manifest, this);
      mod.installed = true;
      mod.enabled = false;
      this.modules.set(manifest.id, mod);
    }
    await this.upstreams.load();
    return this;
  }

  /**
   * 扫描所有加载根，返回 id → manifest。启动加载与「扫描新项目」共用这一份逻辑，
   * 避免两处各写一套目录判断（漏一个条件就会出现「启动能认、扫描认不出」）。
   */
  async #discover() {
    this.errors = [];
    const found = [];
    for (const root of this.roots) {
      let names = [];
      try {
        names = await fs.readdir(root.path, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const it of names) {
        if (!it.isDirectory() || it.name.startsWith('.')) continue;
        const dir = path.join(root.path, it.name);
        let hasManifest = false;
        try {
          await fs.access(path.join(dir, 'manifest.json'));
          hasManifest = true;
        } catch {
          /* 不是 manifest 模块，可能是 apps 目录里的原包项目 */
        }
        if (!hasManifest && !(root.apps && (await looksLikeApp(dir)))) continue;
        try {
          const manifest = hasManifest
            ? await readManifest(dir, root.scope)
            : normalizeManifest(await buildAppManifest(dir, { origin: root.scope }), { dir, origin: root.scope });
          found.push(manifest);
        } catch (err) {
          this.errors.push({ dir, error: err.message });
          this.logger?.warn('模块清单读取失败', { dir, err: err.message });
        }
      }
    }

    // 同 id 以数据目录（用户安装/覆盖）优先
    const byId = new Map();
    for (const manifest of found) {
      const prev = byId.get(manifest.id);
      if (prev && prev.origin === 'builtin' && manifest.origin !== 'builtin') byId.set(manifest.id, manifest);
      else if (!prev) byId.set(manifest.id, manifest);
    }
    return byId;
  }

  /**
   * 运行中扫描新项目：只登记这次新出现的目录，不动已经在跑/已停用的模块。
   * 用户把项目丢进 apps/local 后点「扫描新项目」即可，不必重启主服务；
   * 新模块默认停用，确认入口/依赖没问题再手动启用，避免一扫描就拉起一堆进程。
   */
  async scanNew() {
    const byId = await this.#discover();
    const added = [];
    for (const manifest of this.#sort(byId)) {
      if (this.modules.has(manifest.id)) continue;
      const st = this.state.modules[manifest.id] || {};
      if (st.installed === false) continue;
      const mod = createModule(manifest, this);
      mod.installed = true;
      mod.enabled = false;
      this.modules.set(manifest.id, mod);
      added.push({ id: mod.id, name: mod.name, kind: mod.manifest.kind, dir: mod.manifest.dir || '' });
    }
    return { added, errors: this.errors.slice(-20), total: this.modules.size };
  }

  #sort(manifests) {
    const list = [...manifests.values()];
    const byId = new Map(list.map((m) => [m.id, m]));
    const out = [];
    const seen = new Set();
    const visit = (m, stack = []) => {
      if (!m || seen.has(m.id)) return;
      if (stack.includes(m.id)) {
        this.logger?.warn('模块依赖成环，已跳过', { chain: [...stack, m.id].join(' -> ') });
        return;
      }
      for (const dep of m.requires) visit(byId.get(dep), [...stack, m.id]);
      seen.add(m.id);
      out.push(m);
    };
    for (const m of list.sort((a, b) => Number(a.system ? -1 : 0) - Number(b.system ? -1 : 0) || a.order - b.order || a.id.localeCompare(b.id))) {
      visit(m);
    }
    return out;
  }

  async #loadState() {
    try {
      const raw = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
      this.state = { modules: raw.modules || {} };
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger?.warn('模块状态文件读取失败，按首次启动处理', { err: err.message });
    }
  }

  async #saveState() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.stateFile, { version: 1, modules: this.state.modules });
  }

  // ---------- 启用/停用 ----------

  /** 启动时按状态恢复：system 必开，其余看 state，没记录过的按 autoEnable。 */
  /**
   * 开机激活全部启用中的模块。
   *
   * 关键约定：**只有 native 模块阻塞开机**。service / binary 模块要拉起子进程、
   * 等端口、跑健康检查，任何一个慢（聚多多要下 tls-client，外部可执行体要做平台预检）
   * 都会把「服务什么时候能监听」往后拖十几秒。它们改成并行后台启动，
   * 状态先记 starting，起来了自己变 running，起不来写 error —— 都不影响主服务开门。
   */
  async activateAll() {
    const blocking = [];
    const deferred = [];
    for (const mod of this.modules.values()) {
      if (!mod.installed) continue;
      const st = this.state.modules[mod.id];
      const want = st && typeof st.enabled === 'boolean' ? st.enabled : mod.manifest.autoEnable || mod.manifest.system;
      if (!want) continue;
      const missing = mod.manifest.requires.filter((dep) => {
        const d = this.modules.get(dep);
        return !d || !d.installed || !d.enabled;
      });
      if (missing.length) {
        mod.status = MODULE_STATUS.MISSING;
        mod.error = `依赖未启用：${missing.join(', ')}`;
        continue;
      }
      if (mod.manifest.kind === 'native') blocking.push(mod);
      else deferred.push(mod);
    }
    for (const mod of blocking) {
      try {
        await this.#activateOne(mod);
      } catch (err) {
        mod.status = MODULE_STATUS.ERROR;
        mod.error = err.message;
        this.logger?.warn('模块启用失败', { module: mod.id, err: err.message });
      }
    }
    await this.syncChannels();

    // 子服务并行后台起，谁都别挡住监听
    for (const mod of deferred) mod.status = MODULE_STATUS.STARTING;
    const activating = Promise.allSettled(
      deferred.map(async (mod) => {
        try {
          await this.#activateOne(mod);
        } catch (err) {
          mod.status = MODULE_STATUS.ERROR;
          mod.error = err.message;
          this.logger?.warn('模块启用失败', { module: mod.id, err: err.message });
        }
      })
    )
      .then(() => this.syncChannels())
      .catch((err) => this.logger?.warn('模块启动收尾失败', { err: err.message }));
    // 暴露「还在起」的状态：管理台/导出接口可以等它落定再报总数，
    // 否则页面会先看到 318 源、两秒后变 449，公告和实际又对不上。
    this.activating = activating;
    activating.finally(() => {
      if (this.activating === activating) this.activating = null;
    });
    return this.list();
  }

  async #activateOne(mod) {
    await mod.activate();
    await this.#autoImport(mod);
    const st = (this.state.modules[mod.id] = this.state.modules[mod.id] || {});
    st.enabled = true;
    st.installed = true;
    st.reason = '';
    st.by = 'module';
    st.at = Date.now();
    if (st.enabledAt === undefined) st.enabledAt = st.at;
    await this.#saveState();
    this.logger?.info('模块已启用', { module: mod.id, status: mod.status });
  }

  /** manifest 里 auto=true 的源包在模块启用时自动入库一次；之后不再重复扫。 */
  async #autoImport(mod) {
    const packs = (mod.manifest.packs || []).filter((p) => p.auto);
    // 状态文件说「导过了」不算数：卸载会把源摘掉，重装之后必须再导一次。
    // 判据只认注册表里还有没有这个模块的源。
    const live = this.ctx.registry.list().filter((e) => e.module === mod.id).length;
    for (const pack of packs) {
      const st = (this.state.modules[mod.id] = this.state.modules[mod.id] || {});
      const key = pack.id;
      if (live > 0 && st.packs?.[key]?.importedAt) continue;
      try {
        const res = await mod.importPack(pack, { limit: pack.limit });
        st.packs = st.packs || {};
        st.packs[key] = { importedAt: Date.now(), imported: res.imported, failed: res.failed.length };
        this.logger?.info('源包已自动导入', { module: mod.id, pack: key, imported: res.imported });
      } catch (err) {
        this.logger?.warn('源包自动导入失败', { module: mod.id, pack: key, err: err.message });
      }
    }
    await this.#saveState();
  }

  async enable(id, { cascade = true } = {}) {
    const mod = this.#require(id);
    if (!mod.installed) {
      const ok = await this.install({ id }).catch(() => null);
      if (!ok) throw new Error(`模块 ${id} 已卸载，先安装再启用（module install ${id}）`);
    }
    const missing = mod.manifest.requires.filter((dep) => !this.modules.get(dep)?.enabled);
    for (const dep of missing) await this.enable(dep);
    await this.#activateOne(mod);
    if (cascade) {
      for (const child of this.childrenOf(id)) {
        if (child.installed && !child.enabled) await this.#activateOne(child).catch(() => {});
      }
    }
    await this.syncChannels();
    return mod.statusInfo();
  }

  async disable(id, { cascade = true } = {}) {
    const mod = this.#require(id);
    if (mod.manifest.system) throw new Error(`模块 ${mod.name} 是系统模块，不能停用`);
    await this.#deactivateOne(mod);
    if (cascade) for (const child of this.childrenOf(id)) if (child.enabled) await this.#deactivateOne(child);
    await this.syncChannels();
    return mod.statusInfo();
  }

  async #deactivateOne(mod) {
    await mod.deactivate().catch((err) => this.logger?.warn('模块停用异常', { module: mod.id, err: err.message }));
    const st = (this.state.modules[mod.id] = this.state.modules[mod.id] || {});
    st.enabled = false;
    st.reason = 'manual';
    st.by = 'module';
    st.at = Date.now();
    await this.#saveState();
    this.logger?.info('模块已停用', { module: mod.id });
  }

  // ---------- 卸载 / 安装 ----------

  /**
   * 卸载：停 → 摘源 → 清数据 → 把包移出加载根 → 落状态。
   * keepData=true 时保留 data/modules/<id>（用户存的账号、缓存不丢）。
   */
  async uninstall(id, { keepData = false, purge = true } = {}) {
    const mod = this.#require(id);
    if (mod.manifest.system) throw new Error(`模块 ${mod.name} 是系统模块，不能卸载（它是源管理本身的入口）`);

    const report = { id, removed: [], sources: [], children: [], trash: '' };
    for (const child of this.childrenOf(id)) {
      const sub = await this.uninstall(child.id, { keepData, purge });
      report.children.push(sub);
    }
    if (mod.enabled) await this.#deactivateOne(mod);
    await mod.deactivate().catch(() => {});
    const cleaned = await mod.cleanup({ purge: keepData ? false : purge });
    report.sources = cleaned.removedSources || [];

    // 把包移出加载根：不移走的话下次启动又会扫到它，「卸载」等于没卸
    if (mod.manifest.origin === 'builtin') {
      // 内置模块的代码是项目的一部分，不搬走：只落「已卸载」状态，重装就是把状态翻回来。
      // 搬走再搬回这条路踩过坑——搬丢了就再也装不回来。
      report.trash = '';
    } else {
      const trashDir = path.join(this.dataRoot, UNINSTALL_DIR, `${id}-${Date.now()}`);
      try {
        await fs.mkdir(path.dirname(trashDir), { recursive: true });
        await fs.rename(mod.manifest.dir, trashDir);
        report.trash = trashDir;
        await fs.writeFile(
          path.join(trashDir, 'uninstalled.json'),
          JSON.stringify({ id, uninstalledAt: Date.now(), from: mod.manifest.dir, origin: mod.manifest.origin }, null, 2)
        );
      } catch (err) {
        this.logger?.warn('模块目录移入回收站失败，改为标记卸载', { module: id, err: err.message });
        report.trash = '';
      }
    }

    mod.installed = false;
    mod.enabled = false;
    // packs 标记要一起清掉：源已经被摘走了，留着它会让重装后「一条源都没有」
    this.state.modules[id] = {
      ...(this.state.modules[id] || {}),
      installed: false,
      enabled: false,
      uninstalledAt: Date.now(),
      trash: report.trash,
      dir: mod.manifest.dir,
      origin: mod.manifest.origin,
      name: mod.name,
      packs: {}
    };
    await this.#saveState();
    this.modules.delete(id);
    if (keepData === false && purge) {
      await fs.rm(path.join(this.dataRoot, id), { recursive: true, force: true }).catch(() => {});
    }
    await this.syncChannels();
    this.logger?.info('模块已卸载', { module: id, sources: report.sources.length, trash: report.trash });
    return report;
  }

  /** 重新安装：优先从回收站找回，其次从给定目录拷贝。 */
  async install({ id = '', path: fromPath = '' } = {}) {
    if (id) {
      const st = this.state.modules[id];
      const trash = st?.trash;
      if (trash) {
        try {
          await fs.access(path.join(trash, 'manifest.json'));
          const target = await this.#targetDir(id);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.rm(target, { recursive: true, force: true }).catch(() => {});
          await fs.rename(trash, target);
          await this.load();
          const mod = this.modules.get(id);
          if (mod) {
            mod.installed = true;
            this.state.modules[id] = { ...(this.state.modules[id] || {}), installed: true, trash: '' };
            await this.#saveState();
            await this.enable(id);
            return mod.statusInfo();
          }
        } catch (err) {
          throw new Error(`从回收站恢复失败：${err.message}`);
        }
      }
      // 代码还在（内置模块 / 只删了状态）：把状态翻回来再启用
      const st2 = this.state.modules[id] || {};
      const dir = st2.dir || '';
      let onDisk = false;
      if (dir) {
        try {
          await fs.access(path.join(dir, 'manifest.json'));
          onDisk = true;
        } catch {
          onDisk = false;
        }
      }
      if (onDisk) {
        this.state.modules[id] = { ...st2, installed: true, trash: '' };
        await this.#saveState();
        await this.load();
        return this.enable(id);
      }
      const exists = this.modules.get(id);
      if (exists) {
        this.state.modules[id] = { ...(this.state.modules[id] || {}), installed: true };
        await this.#saveState();
        await this.enable(id);
        return exists.statusInfo();
      }
      throw new Error(`找不到可恢复的模块包：${id}`);
    }
    if (!fromPath) throw new Error('用法：install { id } 或 install { path }');
    const manifest = await readManifest(fromPath);
    const target = await this.#targetDir(manifest.id);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(fromPath, target, { recursive: true });
    await this.load();
    this.state.modules[manifest.id] = { installed: true, enabled: true };
    await this.#saveState();
    return (await this.enable(manifest.id)) || this.modules.get(manifest.id)?.statusInfo();
  }

  async #targetDir(id) {
    const dataRoot = this.roots.find((r) => r.scope !== 'builtin')?.path || path.join(this.dataRoot);
    return path.join(dataRoot, id);
  }

  // ---------- 查询 ----------

  /**
   * 回收站清单：卸载时包移进 .trash，但 modules 已经从运行树里删掉。
   * 管理台要能给这些包一个「重装」入口，就必须把状态里的 trash 暴露出来；
   * 只列仍有 manifest 的目录，手工删掉的空记录不制造假入口。
   */
  listTrash() {
    const out = [];
    for (const [id, st] of Object.entries(this.state.modules || {})) {
      if (!st || st.installed || !st.trash) continue;
      try {
        const manifest = path.join(st.trash, 'manifest.json');
        if (!existsSync(manifest)) continue;
        out.push({
          id,
          name: st.name || id,
          trash: st.trash,
          dir: st.dir || '',
          origin: st.origin || '',
          uninstalledAt: Number(st.uninstalledAt) || 0
        });
      } catch {
        /* 读不到的回收站项不展示，避免点了才发现没有包 */
      }
    }
    return out.sort((a, b) => (b.uninstalledAt || 0) - (a.uninstalledAt || 0));
  }

  list({ tree = false, includeUnsupported = false } = {}) {    // 平台不兼容的模块（例如 x64 上的 ARM 安卓二进制）不进默认模块树：
    // 用户看不到一个永远启动不了的开关；换到匹配架构会自然出现。
    const rows = [...this.modules.values()]
      .map((m) => m.statusInfo())
      .filter((row) => includeUnsupported || row.supported !== false);
    if (!tree) return rows;
    const byParent = new Map();
    for (const row of rows) {
      const key = row.parent || '';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(row);
    }
    // 同一层里先按分组（内核 / 内容源 / 增强服务 / 设备插件 / 圣人），组内按 order
    const groupRank = new Map(MODULE_GROUPS.map((g) => [g.id, g.order]));
    const rank = (row) => groupRank.get(row.group) ?? 999;
    const attach = (id) =>
      (byParent.get(id) || [])
        .sort((a, b) => rank(a) - rank(b) || a.order - b.order || a.id.localeCompare(b.id))
        .map((row) => ({ ...row, children: attach(row.id) }));
    return attach('');
  }

  get(id) {
    return this.modules.get(id) || null;
  }

  #require(id) {
    const mod = this.modules.get(id);
    if (!mod) throw new Error(`模块不存在：${id}`);
    return mod;
  }

  childrenOf(id) {
    return [...this.modules.values()].filter((m) => m.manifest.parent === id);
  }

  async status(id) {
    const mod = this.#require(id);
    return { ...mod.statusInfo(), children: this.childrenOf(id).map((c) => c.statusInfo()) };
  }

  async action(id, name, params = {}) {
    const mod = this.#require(id);
    return mod.action(name, params);
  }

  async checkUpstream(id) {
    this.#require(id);
    return this.upstreams.check(id);
  }

  async updateUpstream(id, opts = {}) {
    this.#require(id);
    return this.upstreams.update(id, opts);
  }

  async setAutoUpstream(id, enabled) {
    this.#require(id);
    return this.upstreams.setAuto(id, enabled);
  }

  // ---------- 供 HTTP 层使用 ----------

  /** 原生模块声明的路由，统一挂在 /api/v1/modules/<id> 下。 */
  routes() {
    const out = [];
    for (const mod of this.modules.values()) {
      for (const route of mod.manifest.routes) {
        out.push({
          method: route.method,
          path: `/api/v1/modules/${mod.id}${route.path}`,
          desc: route.desc,
          handler: async (req, url, params) => {
            const merged = { ...params };
            for (const [k, v] of url.searchParams.entries()) merged[k] = v;
            let body = {};
            if (req.method !== 'GET' && req.method !== 'HEAD') {
              try {
                body = await readJson(req);
              } catch {
                body = {};
              }
            }
            return mod.action(route.action, { ...merged, ...body });
          }
        });
      }
    }
    return out;
  }

  /** `/m/<id>/...` 的桥接入口。模块没启用时给 503，而不是 404（404 会被壳子当成地址填错）。 */
  /** 升级请求同理：/m/<id>/... 的 WebSocket 直接交给模块自己转发。 */
  handleUpgrade(id, req, socket, head, rest) {
    const mod = this.modules.get(id);
    if (!mod) {
      try { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }
    // 成人业务模块的页面/WS 也必须受圣人闸门约束；闸门模块自身除外，否则无法打开开关。
    if (this.#adultBlocked(mod)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }
    mod.handleUpgrade(req, socket, head, rest || '/');
  }

  /** 成人模块在闸门关闭时一律不可达，避免「只启用了 PikPak，却顺带把成人出口顶开」。 */
  #adultBlocked(mod) {
    return Boolean(
      mod &&
      mod.manifest?.channel === 'adult' &&
      mod.id !== 'adult' &&
      this.channels &&
      !this.channels.isOpen('adult')
    );
  }

  async handleBridge(id, req, res, rest) {
    const mod = this.modules.get(id);
    if (this.#adultBlocked(mod)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'ADULT_CLOSED', msg: '圣人出口未启用，成人模块不可访问' }));
      return;
    }
    if (!mod || !mod.enabled) {
      // 停用的模块也让人能打开根页面看「为什么没通、去哪开」，其余接口仍按 503 回 JSON。
      const rootGet = mod && mod.manifest && mod.manifest.infoRoot && (req.method === 'GET' || req.method === 'HEAD') && (!rest || rest === '/');
      if (rootGet) return mod.handle(req, res, rest || '/');
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'MODULE_DISABLED', msg: `模块 ${id} 未启用` }));
      return;
    }
    await mod.handle(req, res, rest);
  }

  /** 把圣人出口开关交给频道服务：模块状态是唯一真相，不要两处各记一份。 */
  async syncChannels() {
    if (!this.channels) return;
    const adult = this.modules.get('adult');
    // 服务型模块还得真的在跑：进程没起来却把出口判成「开」，用户拉到的是一份空配置
    const running = !adult || adult.manifest.kind !== 'service' || adult.status === MODULE_STATUS.RUNNING;
    const open = Boolean(adult && adult.enabled && adult.installed && running);
    if (this.channels.state.adult.enabled !== open) {
      await this.channels.setAdult(
        open,
        open ? '圣人模块已启用' : adult && adult.enabled ? '圣人服务未在运行' : '圣人模块未启用或已卸载'
      );
    }
  }

  /**
   * 关服务时用：只停进程、释放端口，不改「用户想让它开着」的状态。
   * 下次启动按 config/modules.json 恢复。
   */
  async deactivateAll() {
    for (const mod of [...this.modules.values()].reverse()) {
      try {
        await mod.onDeactivate?.();
        await mod.deactivate?.();
      } catch (err) {
        this.logger?.warn('关机时停模块失败', { module: mod.id, err: err.message });
      }
    }
  }

  /** 给 /api/v1/modules 的汇总数字。 */
  summary() {
    const rows = [...this.modules.values()].filter((m) => m.statusInfo().supported !== false);
    return {
      channels: this.channels ? this.channels.stats(this.ctx.registry.list()) : null,
      total: rows.length,
      enabled: rows.filter((m) => m.enabled).length,
      running: rows.filter((m) => m.status === MODULE_STATUS.RUNNING).length,
      error: rows.filter((m) => m.status === MODULE_STATUS.ERROR || m.status === MODULE_STATUS.NEED_DEPS).length,
      system: rows.filter((m) => m.manifest.system).length,
      errors: this.errors
    };
  }
}

async function readJson(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
