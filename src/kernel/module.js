/**
 * 模块基类。
 *
 * 这里只做「所有模块都要做的事」，具体功能交给两种实现：
 *   1. ServiceModule —— 被合并的独立项目：预检 → 托管进程 → 桥接 → 把它的源登记进源表。
 *      绝大多数的模块（聚多多 / 圣人源 / 弹幕 / LX 同步）都只写一个 manifest，
 *      一行 JS 都不用写。这就是「避免代码冗余」的落点：五个项目不再各养一套启停、探活、
 *      端口、日志、代理代码。
 *   2. 自带 index.js 的原生模块：只实现自己的业务（比如主题解析），其余能力从 mod.api 拿。
 */
import fs from 'node:fs/promises';
import { categoryLabel, groupOf } from '../core/taxonomy.js';
import { endpointKey } from '../core/registry.js';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Supervisor, trackSupervisor } from './supervisor.js';
import { isAndroidRuntime, resolveExecutable } from './exec-bin.js';
import { createBridge, proxyUpgrade } from './bridge.js';
import { importSourcePack, describePack, listPackAssets } from './pack.js';
import { escapeHtml } from '../core/text.js';
import { fileURLToPath } from 'node:url';

/** 模块状态：给管理台/接口看的唯一口径。 */
export const MODULE_STATUS = {
  DISABLED: 'disabled',
  STARTING: 'starting',
  READY: 'ready',
  RUNNING: 'running',
  MISSING: 'missing',
  NEED_DEPS: 'need-deps',
  UNSUPPORTED: 'unsupported',
  ERROR: 'error'
};

export class BaseModule {
  constructor(manifest, host) {
    this.manifest = manifest;
    this.host = host;
    this.ctx = host.ctx;
    this.enabled = false;
    this.installed = true;
    this.status = MODULE_STATUS.DISABLED;
    this.error = '';
    this.hooks = null;
    this.activatedAt = 0;
    this.supervisor = null;
    this.bridge = null;
    // 可执行体真正落地后的路径：Android 的 /sdcard 是 noexec，必须换成 tmp/应用目录里的副本。
    this.execPaths = new Map();
  }

  get id() {
    return this.manifest.id;
  }

  get name() {
    return this.manifest.name;
  }

  get channel() {
    return this.manifest.channel;
  }

  get logger() {
    return this.host.logger;
  }

  get dataDir() {
    return path.join(this.host.dataRoot, this.id);
  }

  get registry() {
    return this.ctx.registry;
  }

  get gateway() {
    return this.ctx.gateway;
  }

  get channels() {
    return this.host.channels;
  }

  /** 原生模块能用的公共能力，避免每个模块各自拼一套。 */
  get api() {
    return {
      ctx: this.ctx,
      manifest: this.manifest,
      dataDir: this.dataDir,
      log: this.logger,
      registry: this.registry,
      gateway: this.gateway,
      channels: this.channels,
      importPack: (pack, opts = {}) => this.importPack(pack, opts),
      listAssets: (pack, exts) => listPackAssets(typeof pack === 'string' ? this.packOf(pack).path : pack.path, exts || this.extsOfPack(pack)),
      describePack: (dir) => describePack(dir),
      packOf: (id) => this.packOf(id)
    };
  }

  packOf(idOrPack) {
    if (idOrPack && typeof idOrPack === 'object') return idOrPack;
    const found = this.manifest.packs.find((p) => p.id === idOrPack);
    if (!found) throw new Error(`模块 ${this.id} 没有名为 ${idOrPack} 的源包`);
    return found;
  }

  extsOfPack(pack) {
    if (pack.exts) return pack.exts;
    if (pack.kind === 'web') return ['.html', '.htm'];
    if (pack.kind === 'music') return ['.js', '.json'];
    if (pack.kind === 'live') return ['.m3u', '.txt'];
    return ['.json', '.js', '.py', '.txt'];
  }

  /** 导入一个源包；channel/module 由模块统一盖章，包本身不用重复声明。 */
  async importPack(pack, { dryRun = false, limit = 0 } = {}) {
    const p = this.packOf(pack);
    return importSourcePack({
      dir: p.path,
      registry: this.registry,
      channel: p.channel || this.channel,
      moduleId: this.id,
      group: p.category || '',
      packId: p.id,
      mediaType: p.mediaType,
      dryRun,
      limit: limit || p.limit,
      logger: this.logger,
      exts: new Set(this.extsOfPack(p))
    });
  }

  async prepare() {
    await fs.mkdir(this.dataDir, { recursive: true });
  }

  async loadHooks() {
    if (!this.manifest.entry) return null;
    if (this.hooks) return this.hooks;
    try {
      const mod = await import(`${this.manifest.entry}?v=${Date.now()}`);
      this.hooks = mod.default || mod;
    } catch (err) {
      throw new Error(`模块入口加载失败：${err.message}`);
    }
    return this.hooks;
  }

  async activate() {
    this.enabled = true;
    this.error = '';
    await this.prepare();
    await this.onActivate();
    // onActivate 可能已经把状态定成 RUNNING / NEED_DEPS / UNSUPPORTED，
    // 只有它没表态（还停在 disabled/starting）时才兜底成 ready。
    if (!this.error && (this.status === MODULE_STATUS.DISABLED || this.status === MODULE_STATUS.STARTING)) {
      this.status = MODULE_STATUS.READY;
    }
    this.activatedAt = Date.now();
    return this.statusInfo();
  }

  async onActivate() {}

  async deactivate() {
    this.enabled = false;
    try {
      await this.onDeactivate();
    } finally {
      this.status = MODULE_STATUS.DISABLED;
    }
    return this.statusInfo();
  }

  async syncChannelsGuard() {
    try {
      await this.host.syncChannels?.();
    } catch {
      /* 出口同步失败不影响预检结论 */
    }
  }

  async onDeactivate() {}

  /** 卸载前的清理：默认把本模块登记进源表的源全部摘掉。 */
  async cleanup({ purge = false } = {}) {
    const registry = this.registry;
    const mine = registry.list().filter((e) => e.module === this.id);
    for (const e of mine) {
      registry.remove(e.id);
      this.gateway.invalidate(e.id);
    }
    if (registry.persist) await registry.save();
    if (purge) {
      try {
        await fs.rm(this.dataDir, { recursive: true, force: true });
      } catch {
        /* 数据目录删不掉不影响卸载 */
      }
    }
    return { removedSources: mine.map((e) => e.id) };
  }

  /**
   * 动作统一入口：先给公共动作（启停/导入源包/列出包内容），再落到模块自己的 actions。
   * 这样服务型模块连「启停」都不用写一遍。
   */
  async action(name, params = {}) {
    if (name === 'start' && typeof this.start === 'function') return this.start();
    if (name === 'stop' && typeof this.stop === 'function') return this.stop();
    if (name === 'restart' && typeof this.start === 'function') {
      if (typeof this.stop === 'function') await this.stop();
      return this.start();
    }
    if (name === 'status') return this.statusInfo();
    // 清单里声明了 actions:["status","logs"]，页面/接口点「日志」时要有真东西，
    // 不能只列一串动作名却没有实现。
    if (name === 'logs') {
      return {
        id: this.id,
        status: this.status,
        port: this.supervisor?.port || 0,
        logs: this.supervisor?.logs || []
      };
    }
    // 子服务自带源清单（sourceExport）时，允许手工重拉：改了上游配置不用停启整个模块。
    if (name === 'resync-sources') {
      if (!this.manifest.service?.sourceExport || typeof this.importExportSources !== 'function') {
        throw new Error(`模块 ${this.id} 没有可重拉的源清单`);
      }
      if (this.status !== MODULE_STATUS.RUNNING) throw new Error(`模块 ${this.name} 没在运行，先启用`);
      const before = this.registry ? this.registry.list().filter((e) => e.module === this.id).length : 0;
      await this.importExportSources(this.supervisor?.port || this.manifest.service.port);
      const mine = this.registry ? this.registry.list().filter((e) => e.module === this.id) : [];
      return {
        id: this.id,
        before,
        total: mine.length,
        pure: mine.filter((e) => e.channel !== 'adult').length,
        adult: mine.filter((e) => e.channel === 'adult').length
      };
    }
    if (name === 'import-pack') {
      const pack = params.pack || params.id || this.manifest.packs[0]?.id;
      if (!pack) throw new Error(`模块 ${this.id} 没有可导入的源包`);
      return this.importPack(pack, { dryRun: Boolean(params.dryRun), limit: Number(params.limit) || 0 });
    }
    if (name === 'list-pack') {
      const pack = this.packOf(params.pack || params.id || this.manifest.packs[0]?.id);
      return this.api.describePack(pack.path);
    }
    const hooks = await this.loadHooks().catch(() => null);
    const fn = hooks?.actions?.[name];
    if (typeof fn === 'function') return fn(this, params);
    throw new Error(`模块 ${this.id} 没有动作 ${name}`);
  }

  statusInfo() {
    const arch = this.manifest.service?.requireArch || [];
    const supported = !arch.length || arch.includes(process.arch);
    return {
      id: this.id,
      name: this.name,
      kind: this.manifest.kind,
      group: this.manifest.group,
      groupLabel: groupOf(this.manifest.group)?.label || '',
      version: this.manifest.version,
      parent: this.manifest.parent,
      channel: this.channel,
      system: this.manifest.system,
      enabled: this.enabled,
      installed: this.installed,
      order: this.manifest.order,
      desc: this.manifest.desc,
      tags: this.manifest.tags,
      requires: this.manifest.requires,
      // 上游仓库描述 + 当前检查结果。管理台只认这一份，不在前端猜 owner/repo。
      repo: this.manifest.repo || null,
      upstream: this.host.upstreams?.summary?.(this.id) || null,
      status: this.status,
      error: this.error,
      // 平台是否匹配在「启用」之前就能判断：只写 requireArch 的平台专属模块
      // 在 x86 云主机上直接显示「本机不支持」，不要给一个点了必然失败的启用按钮。
      supported,
      requireArch: arch,
      supportReason: supported ? '' : `只支持 ${arch.join('/')}，当前是 ${process.arch}；请放到 arm64 手机/设备上运行。`,
      actions: this.manifest.actions,
      // 每个包带上「已经导进来多少条」：没有这个数字，页面只能让你盲点「导入」再回来看结果
      packs: this.manifest.packs.map((p) => ({
        id: p.id,
        label: p.label,
        kind: p.kind,
        channel: p.channel,
        category: p.category,
        categoryLabel: categoryLabel(p.category),
        path: p.path,
        imported: this.registry ? this.registry.list().filter((e) => e.module === this.id && e.pack === p.id).length : 0
      })),
      // 本模块名下的源总数（含子服务登记的接口），卸载前就能知道会摘掉多少
      sourceCount: this.registry ? this.registry.list().filter((e) => e.module === this.id).length : 0,
      // 会自动并入子服务源清单的模块，页面要能看出纯净/圣人各多少
      sourceExport: Boolean(this.manifest.service?.sourceExport),
      sourceChannels: this.registry
        ? this.registry
            .list()
            .filter((e) => e.module === this.id)
            .reduce((acc, e) => {
              if (e.channel === 'adult') acc.adult += 1;
              else acc.pure += 1;
              return acc;
            }, { pure: 0, adult: 0 })
        : { pure: 0, adult: 0 },
      activatedAt: this.activatedAt,
      infoRoot: Boolean(this.manifest.infoRoot),
      // 原项目自带网页时，管理台的「打开」直接落到这个地址，而不是接口索引
      webEntry: this.manifest.webEntry || '',
      webAlias: this.manifest.webAlias || '',
      // 给壳子/播放器用的对外地址：界面按它渲染，别再在页面里按模块 id 写特判
      outlets: this.manifest.outlets || []
    };
  }
}

/**
 * 服务型模块：合并进来的独立项目一律走这里。
 * 一个 manifest 就够；要加自定义动作（体检、刷新、站点列表）时才写 index.js。
 */
export class ServiceModule extends BaseModule {
  constructor(manifest, host) {
    super(manifest, host);
    this.serviceStatus = 'stopped';
    this.sourceIds = [];
  }

  get svc() {
    return this.manifest.service;
  }

  /** 依赖/架构/可执行体预检，失败原因要说人话。 */
  async preflight() {
    const svc = this.svc;
    try {
      const st = await fs.stat(svc.cwd);
      if (!st.isDirectory()) return { ok: false, status: MODULE_STATUS.MISSING, reason: `服务目录不是目录：${svc.cwd}` };
    } catch {
      return {
        ok: false,
        status: MODULE_STATUS.MISSING,
        reason: `服务目录不存在：${svc.cwd}（把项目放进 vendor/projects 或执行 module install）`
      };
    }
    if (svc.requireArch.length && !svc.requireArch.includes(process.arch)) {
      return {
        ok: false,
        status: MODULE_STATUS.UNSUPPORTED,
        reason: `只支持 ${svc.requireArch.join('/')}，当前是 ${process.arch}。可装到手机/arm64 设备上运行。`
      };
    }
    this.execPaths.clear();
    for (const bin of svc.requireBins) {
      const file = path.resolve(svc.cwd, bin);
      // 绿色包同时带 x64 与 *-arm64：按 process.arch 选对那份；
      // Android 的 /sdcard 是 noexec，resolveExecutable 会复制到可执行目录。
      const picked = await resolveExecutable(file, {
        arch: process.arch,
        dataDir: this.dataDir,
        forceCopy: isAndroidRuntime()
      });
      if (!picked.path) {
        return {
          ok: false,
          status: picked.mismatch ? MODULE_STATUS.UNSUPPORTED : MODULE_STATUS.ERROR,
          reason: picked.reason || `可执行体没有执行权限：${bin}`
        };
      }
      this.execPaths.set(bin, picked.path);
    }
    if (svc.requireDeps.length) {
      const missing = [];
      for (const dep of svc.requireDeps) {
        try {
          createRequire(path.join(svc.cwd, 'package.json')).resolve(dep);
        } catch {
          missing.push(dep);
        }
      }
      if (missing.length) {
        return {
          ok: false,
          status: MODULE_STATUS.NEED_DEPS,
          reason: `缺少依赖：${missing.join(', ')}（在该目录执行 npm install --omit=dev）`
        };
      }
    }
    if (svc.entry) {
      try {
        await fs.access(path.resolve(svc.cwd, svc.entry));
      } catch {
        return { ok: false, status: MODULE_STATUS.MISSING, reason: `入口文件不存在：${svc.entry}` };
      }
    }
    return { ok: true };
  }

  /** 清单里的 service.seedFiles：首次启动写进数据目录，已存在就跳过。 */
  async seedFiles() {
    const seeds = this.svc && this.svc.seedFiles;
    if (!seeds) return;
    await fs.mkdir(this.dataDir, { recursive: true }).catch(() => {});
    for (const [name, content] of Object.entries(seeds)) {
      const file = path.join(this.dataDir, name);
      try {
        await fs.access(file);
      } catch {
        await fs.mkdir(path.dirname(file), { recursive: true }).catch(() => {});
        await fs.writeFile(file, String(content), 'utf8').catch((err) =>
          this.logger?.warn(`写初始文件失败：${name} ${err.message}`, { module: this.id })
        );
      }
    }
  }

  async onActivate() {
    const svc = this.svc;
    const pre = await this.preflight();
    if (!pre.ok) {
      this.status = pre.status;
      this.serviceStatus = pre.status;
      this.error = pre.reason;
      await this.syncChannelsGuard();
      return;
    }
    await this.loadHooks().catch((err) => this.logger?.warn(err.message, { module: this.id }));
    // 首次启动的出厂文件：有些子服务不带配置文件就会走「青少年模式 / 空配置」，
    // 开包即用必须在拉起前把它们补上（已存在的不动，不覆盖用户改动）。
    await this.seedFiles();

    this.supervisor = trackSupervisor(
      new Supervisor({
        id: this.id,
        cwd: svc.cwd,
        entry: svc.entry,
        bin: svc.bin,
        binPath: this.execPaths.get(svc.bin) || '',
        args: svc.args,
        env: { ...svc.env, DATA_DIR: this.dataDir },
        port: svc.port,
        host: svc.host,
        healthPath: svc.healthPath,
        shim: svc.shim ? fileURLToPath(new URL('./listen-shim.cjs', import.meta.url)) : '',
        startMs: svc.startMs,
        restartLimit: svc.restartLimit,
        logDir: path.join(this.dataDir, 'logs'),
        logger: this.logger
      })
    );
    // 子服务从头就按自己的根路径写前端（djnode 的 /__jdd/...）时，挂在别名下才不用改写：
    // 改写会把 /__jdd/frame 拼成 /m/jdd/__jdd/frame，子服务自己就 404 了。
    this.#setBridges(svc.port);

    if (svc.lazy) {
      this.status = MODULE_STATUS.READY;
      this.serviceStatus = 'lazy';
      return;
    }
    const info = await this.supervisor.start();
    this.serviceStatus = info.status;
    if (info.status === 'running') {
      this.status = MODULE_STATUS.RUNNING;
      this.#setBridges(info.port);
      await this.syncServiceSources(info.port);
      try {
        await this.importExportSources(info.port);
      } catch (err) {
        this.logger?.warn('模块源清单并入失败', { module: this.id, err: err.message });
      }
    } else {
      this.status = info.status === 'missing' ? MODULE_STATUS.MISSING : MODULE_STATUS.ERROR;
      this.error = info.error || '服务没有启动';
    }
    await this.#syncOutlet();
  }

  /**
   * 服务起来/挂掉都会改变「圣人出口算不算开放」，所以每次状态变化都回报一次宿主。
   * 少了这一步就会出现：服务明明 running，出口还停在「服务未在运行」。
   */
  async #syncOutlet() {
    try {
      await this.host.syncChannels?.();
    } catch (err) {
      this.logger?.warn('出口状态同步失败', { module: this.id, err: err.message });
    }
  }

  /** 子服务自带 CMＳ/T4 接口时，把它登记成一个普通源，壳子里就多一个入口。 */
  async syncServiceSources(port) {
    if (!port || !this.svc?.sources?.length) return this.sourceIds;
    for (const def of this.svc.sources) {
      let api = def.api
        .replace(/\{port\}/g, String(port))
        // 适配层跑在主进程上，不是子服务端口
        .replace(/\{mainPort\}/g, String(this.ctx?.config?.port || 7788));
      // 模块自带的适配层（/jdd/cms、/hg/cms）也在主服务上，要过主服务口令。
      // 这串 token 只存在源表里供网关内部拉取，不会出现在 T4 配置中。
      const mainBase = `http://127.0.0.1:${this.ctx?.config?.port || 7788}`;
      if (api.startsWith(mainBase) && !/[?&]token=/.test(api)) {
        const token = this.ctx?.config?.token || '';
        if (token) api += `${api.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
      }
      const baseId = `${this.id}-${def.engine}-${def.name}`.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-');
      // 同一个模块可能被 activate / start 各调一次；主端口变化时 endpointKey 不同，
      // register 会把它当成「同名不同站」再加一条带哈希的。按 module + name 找回原条目，热更新地址。
      const existing = this.registry
        .list({ channel: 'all' })
        .find((e) => e.module === this.id && e.name === def.name && e.pack === this.id);
      const id = existing ? existing.id : baseId;
      const old = this.registry.get(id);
      if (old) {
        this.registry.patch(id, {
          url: api,
          engine: def.engine,
          mediaType: def.mediaType,
          group: def.group,
          channel: def.channel,
          searchable: def.searchable !== false,
          enabled: true
        });
        if (!this.sourceIds.includes(id)) this.sourceIds.push(id);
        continue;
      }
      const entry = await this.registry.register({
        id,
        name: def.name,
        engine: def.engine,
        mediaType: def.mediaType,
        url: api,
        group: def.group,
        channel: def.channel,
        searchable: def.searchable !== false,
        module: this.id,
        pack: this.id,
        enabled: true
      });
      // url 型 TVBox 源不做预拉取，register 只记账；这里显式记下 id 便于停用
      this.sourceIds.push(entry.id);
    }
    // 登记完要落盘，但落盘失败不该把「服务已经跑起来」判成模块出错：
    // 源下次启动会重新登记，进程挂了才是真问题。
    try {
      await this.registry.save();
    } catch (err) {
      this.logger?.warn('模块源登记落盘失败', { module: this.id, err: err.message });
    }
    return this.sourceIds;
  }

  /**
   * 子服务自带一份 TVBox 配置（子服务自带的 /config）：拉下来按 source.channel 分流，
   * 纯净进纯净、圣人进圣人，避免把整包圣人源塞进纯净出口。
   */
  async importExportSources(port) {
    const exp = this.svc?.sourceExport;
    if (!exp || !exp.path || !port) return this.sourceIds;
    const res = await fetch(`http://127.0.0.1:${port}${exp.path}`, {
      signal: AbortSignal.timeout(exp.timeout || 20_000)
    });
    if (!res.ok) throw new Error(`读取源清单失败：HTTP ${res.status}`);
    const payload = await res.json();
    const sites = Array.isArray(payload?.sites) ? payload.sites : [];
    if (!sites.length) return this.sourceIds;
    // 子服务配置里的 api 是它自己的随机端口，换成总服务 7788 的模块前缀，重启后地址不变。
    const base = `http://127.0.0.1:${this.ctx?.config?.port || 7788}/m/${this.id}`;
    const rewrite = (s) => ({ ...s, api: String(s.api || '').replace(/^https?:\/\/[^/]+/, base) });
    // 上游 /config 每条都带 enabled:true；直接透传会把用户在源池里手动停用的
    // 模块源重新点亮（模块源曾被重启复活）。按接入点继承上一次的启停。
    const prevEnabled = new Map();
    for (const e of this.registry.list()) {
      if (e.module !== this.id) continue;
      const k = endpointKey(e);
      if (k) prevEnabled.set(k, e.enabled !== false);
    }
    const keep = new Set();
    for (const channel of ['pure', 'adult']) {
      const part = sites.filter((s) => (s.channel === 'adult' ? 'adult' : 'pure') === channel).map(rewrite)
        .map((s) => ({ ...s, enabled: prevEnabled.has(endpointKey(s)) ? prevEnabled.get(endpointKey(s)) : true }));
      if (!part.length) continue;
      const wasQuiet = this.registry.quiet;
      this.registry.quiet = true;
      let added;
      try {
        added = await this.registry.importPayload(
          { ...payload, sites: part },
          {
            origin: `module:${this.id}`,
            dedupe: true,
            extra: { module: this.id, channel, pack: this.id }
          }
        );
      } finally {
        this.registry.quiet = wasQuiet;
      }
      for (const e of added) keep.add(e.id);
    }
    // 上游删掉的源要一起摘掉，否则源表会越并越多；只动本模块名下的，不碰别人的源。
    for (const e of this.registry.list()) {
      if (e.module === this.id && !keep.has(e.id)) {
        this.registry.remove(e.id);
        this.gateway.invalidate(e.id);
      }
    }
    this.sourceIds = [...keep];
    try {
      await this.registry.save();
    } catch (err) {
      this.logger?.warn('模块导出源落盘失败', { module: this.id, err: err.message });
    }
    return this.sourceIds;
  }

  async onDeactivate() {
    if (this.supervisor) {
      await this.supervisor.stop({ silent: true });
      this.serviceStatus = 'stopped';
    }
    // 停用不等于卸载：源记录保留，源池才能显示“模块离线”的可观察行；
    // T4/DS 出口已经按 moduleOffline 过滤，不会把死地址导给壳子。
    // 真正卸载走 cleanup()，那里会按 module 字段把源摘干净。
    this.sourceIds = [];
  }

  /** WebSocket 升级：需要子服务已经在跑，否则回 503（与 HTTP 桥同口径）。 */
  handleUpgrade(req, socket, head, rest) {
    if (!this.upgrade || this.status !== MODULE_STATUS.RUNNING) {
      try { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }
    this.upgrade(req, socket, head, rest);
  }

  /** 建/重建模块的三座桥：/m/<id> 改写版、webAlias 原样版、同端口 WebSocket。 */
  #setBridges(port) {
    const host = this.svc.host;
    const label = (this.manifest && this.manifest.name) || this.id;
    // supervisor 自动重启会换端口；桥每次请求向 supervisor 取当前端口，
    // 不能把启动那一刻的 port 闭包死。
    const portOf = () => this.supervisor?.port || port;
    this.bridge = createBridge({ host, port: portOf, prefix: `/m/${this.id}`, keepPrefix: Boolean(this.manifest.service?.keepPrefix), upstreamHeaders: this.manifest.service?.headers || null, rewriteHtml: Boolean(this.manifest.bridgeRewrite), rewriteUrls: Boolean(this.manifest.service?.rewriteUrls),
      rewriteManifest: Boolean(this.manifest.service?.rewriteManifest), roots: this.manifest.bridgeRoots || null, name: label, logger: this.logger });
    this.rawBridge = createBridge({ host, port: portOf, prefix: '', upstreamHeaders: this.manifest.service?.headers || null, rewriteHtml: false, name: label, logger: this.logger });
    this.upgrade = proxyUpgrade({ host, port: portOf, prefix: `/m/${this.id}`, name: this.name, logger: this.logger });
  }


  async handleRaw(req, res, rest) {
    if (!this.bridge) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><p>模块 ${escapeHtml(this.name)} 还没启动，回管理台「模块」页启用。</p>`);
      return;
    }
    if (this.isService()) await this.#waitRunning(40_000);
    return this.rawBridge(req, res, rest);
  }

  async handle(req, res, rest) {
    const wantIndex = this.manifest.infoRoot && (req.method === 'GET' || req.method === 'HEAD') && (rest === '/' || rest === '');
    if (!this.bridge) {
      // 模块没开时 /m/<id>/ 别甩一段 JSON 给浏览器：给张「去启用」的说明页，
      // 但接口调用（非 HTML）仍回原来的 JSON 错误，脚本好判断。
      if (wantIndex) {
        const body = renderModuleNotice(this);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'MODULE_DISABLED', msg: `模块 ${this.name} 未启用` }));
      return;
    }
    // 开包那一刻子服务还在起（三个 Node 服务并行拉依赖、抢端口），
    // 用户这时点「打开」会拿到 502。这里等一会儿，比直接回错误体面：
    // 起得来就正常转发，起不来再把真实原因回给用户。
    if (this.isService()) await this.#waitRunning(40_000);
    // 纯 API 的子服务（聚多多这种）没有能用的首页：根路径给一张接口索引，
    // 别让管理台的「接口」按钮打开一段 JSON。
    if (this.manifest.infoRoot && (req.method === 'GET' || req.method === 'HEAD') && (rest === '/' || rest === '')) {
      const body = renderServiceIndex(this);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    return this.bridge(req, res, rest);
  }

  /** 服务型模块（kind=service/binary）才需要等进程；原生模块是同步的。 */
  isService() {
    const kind = this.manifest && this.manifest.kind;
    return kind === 'service' || kind === 'binary';
  }

  /** 轮询到 running / 失败为止；超时也返回，让桥把当前状态说清楚。 */
  async #waitRunning(timeoutMs) {
    const bad = new Set([MODULE_STATUS.ERROR, MODULE_STATUS.MISSING, MODULE_STATUS.UNSUPPORTED, MODULE_STATUS.NEED_DEPS, MODULE_STATUS.DISABLED]);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.status === MODULE_STATUS.RUNNING) return true;
      if (bad.has(this.status)) return false;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.status === MODULE_STATUS.RUNNING;
  }

  async start() {
    // 手动 start 等价于「启用并拉起」：不然会出现「服务在跑、模块说没启用」，
    // 出口闸门按模块状态判，就会把正在服务的圣人出口判成关闭。
    this.enabled = true;
    if (!this.supervisor) return this.onActivate();
    const info = await this.supervisor.start();
    this.serviceStatus = info.status;
    if (info.status === 'running') {
      this.status = MODULE_STATUS.RUNNING;
      // 同一端口上的 WebSocket：LX 音乐同步、部分弹幕通道走这里，不再额外暴露 7794
      this.#setBridges(info.port);
      await this.syncServiceSources(info.port);
      try {
        await this.importExportSources(info.port);
      } catch (err) {
        this.logger?.warn('模块源清单并入失败', { module: this.id, err: err.message });
      }
    } else {
      this.error = info.error || '';
    }
    await this.syncChannelsGuard();
    return this.statusInfo();
  }

  async stop() {
    if (this.supervisor) {
      const info = await this.supervisor.stop();
      this.serviceStatus = info.status;
    }
    this.status = this.enabled ? MODULE_STATUS.READY : MODULE_STATUS.DISABLED;
    await this.syncChannelsGuard();
    return this.statusInfo();
  }

  statusInfo() {
    const base = super.statusInfo();
    const sup = this.supervisor?.statusInfo();
    return {
      ...base,
      // 子服务后来居上也能救回来：进程在跑就别再挂着上一次的健康检查失败文案
      error: sup?.status === 'running' ? '' : base.error,
      service: this.svc
        ? {
            cwd: this.svc.cwd,
            port: sup?.port || this.svc.port,
            state: this.serviceStatus,
            url: sup?.port ? `/m/${this.id}/` : '',
            restarts: sup?.restarts || 0,
            logs: sup?.logs || []
          }
        : null,
      sources: this.sourceIds
    };
  }
}

/** 子服务页面共用的样式：说明页和接口索引以前各抄一遍，改一次得改两处。 */
const PAGE_CSS = `
:root{--acc:#2f6df6;--acc-2:#59a7ff;--ink:#14181f;--muted:#69707d;--line:#e6e9ef;--bg:#f6f8fb;--warn:#b45309}
*{box-sizing:border-box}
body{margin:0;padding:22px 18px 48px;background:var(--bg);color:var(--ink);
font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.top{max-width:860px;margin:0 auto 22px;display:flex;align-items:center;gap:10px}
.mark{width:30px;height:30px;border-radius:9px;background:linear-gradient(135deg,#2f6df6,#59a7ff);
display:grid;place-items:center;box-shadow:0 3px 10px rgba(47,109,246,.22);flex:none}
.mark svg{width:17px;height:17px;fill:none;stroke:#fff;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}
.brand{font-weight:650;letter-spacing:.01em}.brand small{font-weight:500;color:var(--muted);margin-left:6px}
.top .spacer{flex:1}.top a{font-size:13px;color:var(--muted);padding:6px 10px;border-radius:8px}
.top a:hover{background:#eef2f8;color:var(--ink)}
main{max-width:860px;margin:0 auto}
h1{font-size:23px;line-height:1.3;letter-spacing:-.01em;margin:0 0 7px}
.lead{color:var(--muted);margin:0 0 16px;max-width:680px}
.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px 22px;
box-shadow:0 1px 2px rgba(20,24,31,.03),0 10px 30px rgba(20,24,31,.035)}
.card p{margin:0 0 14px;color:var(--muted)}
.meta{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 16px;color:var(--muted);font-size:13px}
.meta span{display:inline-flex;align-items:center;gap:6px;background:#f6f8fb;border:1px solid var(--line);
border-radius:999px;padding:4px 10px}
b{color:var(--ink);font-weight:600}
code{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--acc);
background:#f3f6fc;border-radius:5px;padding:1px 5px;word-break:break-all}
a{color:var(--acc);text-decoration:none}
a.btn{display:inline-flex;align-items:center;min-height:38px;margin:2px 0 14px;background:var(--acc);color:#fff;
padding:8px 16px;border-radius:9px;font-size:14px;font-weight:550;box-shadow:0 4px 12px rgba(47,109,246,.2)}
a.btn:hover{background:#245bda}
.tip{margin-top:16px;padding-top:14px;border-top:1px solid var(--line);font-size:13px;color:var(--muted)}
.tip.warn{border-top:0;padding:12px 14px;border-radius:10px;background:#fff8ed;color:var(--warn)}
table{width:100%;border-collapse:collapse;font-size:14px;margin-top:4px}
td{padding:11px 0;border-top:1px solid var(--line);vertical-align:top}
tr:first-child td{border-top:0}
td:first-child{width:58%;padding-right:18px}
td:last-child{color:var(--muted)}
@media(max-width:560px){
 body{padding:16px 12px 36px}.top{margin-bottom:16px}.brand small{display:none}
 h1{font-size:20px}.card{padding:16px 15px;border-radius:12px}
 td:first-child{width:52%;padding-right:10px}td{padding:10px 0;font-size:13px}
 .top a{padding:6px 8px}
}
`;

/** 页面骨架：只留「标题 + 一块卡片」，两份模板共用。 */
function pageHtml(title, body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>${PAGE_CSS}</style></head><body>
<header class="top">
  <span class="mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3 7.5 12 12l9-4.5L12 3Zm-9 9 9 4.5 9-4.5M3 16.5 12 21l9-4.5"/></svg></span>
  <span class="brand">万源归一<small>模块</small></span>
  <span class="spacer"></span>
  <a href="/#modules">← 返回控制台</a>
</header>
<main>${body}</main></body></html>`;
}

/** manifest.apiIndex → 表格行；link=false 时给纯文本（模块没跑，点了也白点）。 */
function apiIndexRows(mod, link) {
  return (mod.manifest?.apiIndex || [])
    .map((a) => {
      const p = escapeHtml(a.path);
      const cell = link ? `<a href=".${p}"><code>${p}</code></a>` : `<code>${p}</code>`;
      return `<tr><td>${cell}</td><td>${escapeHtml(a.desc || '')}</td></tr>`;
    })
    .join('');
}

/**
 * 模块没启用 / 架构不对时的说明页：别让人对着 502 猜。
 * 只讲三件事——现在什么状态、为什么、去哪里开。
 */
export function renderModuleNotice(mod) {
  const m = mod.manifest || {};
  const id = escapeHtml(mod.id || '');
  const name = escapeHtml(m.name || mod.id || '');
  const state = escapeHtml(mod.status || '');
  const reason = escapeHtml(mod.error || (m.kind === 'binary' ? '可执行体不在或没有执行权限' : '模块当前是停用状态'));
  const rows = apiIndexRows(mod, false);
  return pageHtml(`${name} · 未启用`, `
<h1>${name}</h1>
<p class="lead">这个模块现在没在跑，所以没有可转发的接口。</p>
<div class="card">
  <div class="meta"><span>状态 <b>${state || '未启用'}</b></span><span>模块 <b>${id}</b></span></div>
  <p>原因：${reason}</p>
  <a class="btn" href="/#modules">去「模块」页启用</a>
  ${rows ? `<table>${rows}</table>` : ''}
  <div class="tip">启用后地址不变，还是 <code>/m/${id}/</code>；对外永远只有 7788 一个端口。</div>
</div>`);
}

/** 纯 API 子服务的根页面：说清「这里不是内容出口」，把真实接口列出来。 */
export function renderServiceIndex(mod) {
  const m = mod.manifest || {};
  const id = escapeHtml(mod.id || '');
  const name = escapeHtml(m.name || mod.id || '');
  const rows = apiIndexRows(mod, true);
  return pageHtml(`${name} · 接口`, `
<h1>${name}</h1>
<p class="lead">这是子服务自带的接口，不是内容出口；给播放器/壳子的地址仍是统一出口。</p>
<div class="card">
  <div class="meta"><span>状态 <b>${escapeHtml(mod.status || '')}</b></span><span>模块 <b>${id}</b></span><span>对外 <b>仅 7788</b></span></div>
  ${m.webEntry ? `<p><a class="btn" href="${escapeHtml(m.webEntry)}">打开网页版</a></p>` : ''}
  ${rows ? `<table>${rows}</table>` : '<p>这个服务没有登记接口清单，直接按子项目文档调用。</p>'}
  <div class="tip">统一出口：<code>/json/all.json</code>、<code>/json/pure.json</code>、<code>/t4.json</code>、<code>/api.php/provide/vod</code></div>
</div>`);
}

/** 原生模块：index.js 里只写业务，能力从 mod.api 拿。 */
export class NativeModule extends BaseModule {
  async onActivate() {
    const hooks = await this.loadHooks();
    if (hooks?.activate) await hooks.activate(this);
  }

  async onDeactivate() {
    const hooks = await this.loadHooks().catch(() => null);
    if (hooks?.deactivate) await hooks.deactivate(this);
  }

  async handle(req, res) {
    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 'NOT_FOUND', msg: `模块 ${this.name} 没有桥梁入口，请走 /api/v1/modules/${this.id}/...` }));
  }
}

/** 按 manifest 造实例：有 index.js 用原生，否则服务型。 */
export function createModule(manifest, host) {
  const hasEntry = Boolean(manifest.entry);
  if (hasEntry && manifest.kind === 'native') return new NativeModule(manifest, host);
  if (hasEntry) {
    // 服务型也能带 index.js（自定义动作），继承 ServiceModule 即可
    return new HookedServiceModule(manifest, host);
  }
  if (manifest.kind === 'native') return new NativeModule(manifest, host);
  return new ServiceModule(manifest, host);
}

/** 服务型 + 自定义动作：hooks 由 index.js 的 actions 提供，handle 仍走桥。 */
class HookedServiceModule extends ServiceModule {}

export { describePack };
