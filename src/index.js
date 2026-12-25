#!/usr/bin/env node
/**
 * 万源归一 CLI。
 *
 *   npx wanyuan serve            启动服务（默认）
 *   npx wanyuan import <url|file>  导入源（书源 JSON / TVBox 配置 / js / py）
 *   npx wanyuan ls               列出已注册源
 *   npx wanyuan test <id> [关键词] 对单个源跑冒烟链路
 *   npx wanyuan doctor           自检：Node 版本、Python、依赖、端口
 *   npx wanyuan repo ls|add|sync|probe|rm|candidates   源仓库（拉取→去重→探活→入库）
 *   npx wanyuan ai make <url>     AI 造源（自动探测结构并自检入库）
 *   npx wanyuan ai fix <id>       AI 修源（诊断→重建→回归→入库→沉淀技能）
 *   npx wanyuan ai skills|check|diagnose              技能库 / 批量体检 / 单源诊断
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync } from 'node:child_process';
import { createLogger } from './core/logger.js';
import { SourceRegistry, expandXmlConfig } from './core/registry.js';
import { parseLooseJson } from './core/json-loose.js';
import { AuditLog } from './core/audit.js';
import { MetricsHistory } from './core/metrics-history.js';
import { AccessLog } from './server/access-log.js';
import { AlertService } from './core/alerts.js';
import { Gateway } from './core/gateway.js';
import { startServer } from './server/app.js';
import { RepoManager } from './repo/manager.js';
import { AiService } from './ai/service.js';
import { IptvManager } from './iptv/store.js';
import { closeJsWorker } from './adapters/legado/jsbridge.js';
import { defaultEnvPaths, loadEnvFile } from './core/env.js';
import { assertSafeBind } from './core/http.js';
import { ChannelService } from './kernel/channel.js';
import { ProfileStore } from './server/profiles.js';
import { JxStore } from './jx/store.js';
import { killAllSupervisors } from './kernel/supervisor.js';
import { exists } from './core/fs.js';
import dns from 'node:dns';
import net from 'node:net';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VERSION = await readVersion();

async function readVersion() {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export async function boot({ configDir = process.env.WANYUAN_CONFIG || path.join(ROOT, 'config'), logger, withUpdates = false } = {}) {
  const log = logger || createLogger('wanyuan');
  // 启动阶段计时：接上几百个源之后，「卡在哪一步」比「起了多久」更有用，
  // 出问题时光看这一串就能定位是预热、订阅还是某个模块在拖。
  const bootAt = Date.now();
  const mark = (stage) => log.info(`启动 · ${stage}`, { ms: Date.now() - bootAt });
  // 手机/软路由上很常见：域名同时有 A 和 AAAA，但网络没有 IPv6 出口，
  // 内核先试 IPv6 失败才回落，表现为"fetch failed"且偶发。优先 IPv4 省掉这段。
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch {
    /* 老版本 Node 没有这个 API，忽略 */
  }
  // .env 要在读配置之前吃进来：命令行环境变量优先，其次是 .env，最后才是 sources.json
  const envFile = loadEnvFile(defaultEnvPaths({ configDir, root: ROOT }));
  if (envFile) log.debug?.('已读取 .env', { file: envFile });
  const file = path.join(configDir, 'sources.json');
  const fileConfig = await readJson(file, {});
  const config = {
    configDir,
    port: 7788,
    host: '127.0.0.1',
    timeout: 15_000,
    searchConcurrency: 6,
    sourceConcurrency: 2,
    // 前端/老壳子的快首包预算；不传 fast/budget 的第三方接口仍按 searchDeadlineMs 全量跑
    searchFastDeadlineMs: 6_500,
    // CMS 首页目录与搜索预算：目录不再是固定 8×10，搜索也不再拖到 18 秒
    cmsSourceLimit: 20,
    cmsItemsPerSource: 20,
    cmsConcurrency: 8,
    cmsSearchDeadlineMs: 6_000,
    proxyMedia: true,
    // 漫画/图片正文怎么给壳子：
    // direct = 给图片站真实地址 + Referer 尾缀，壳子直连（少一跳，省网关带宽）
    // proxy  = 一律走 /proxy（老行为，图站强防盗链时更稳）
    picsMode: 'direct',
    // 听书音频怎么给壳子：direct = 给直链（壳子自己播，少一跳）；
    // proxy = 一律走 /proxy（上游只认 Cookie / 强防盗链时更稳）。
    audioMode: 'direct',
    ...(fileConfig.server || {}),
    // T4 线路择优允许配置在 config.t4；同时兼容历史上把源仓库开关放在 config.repo 的习惯。
    repo: fileConfig.repo || {},
    t4: fileConfig.t4 || {},
    ...(process.env.WANYUAN_PORT ? { port: Number(process.env.WANYUAN_PORT) } : {}),
    ...(process.env.WANYUAN_HOST ? { host: process.env.WANYUAN_HOST } : {}),
    ...(process.env.WANYUAN_TOKEN ? { token: process.env.WANYUAN_TOKEN } : {}),
    ...(process.env.WANYUAN_PICS_MODE ? { picsMode: String(process.env.WANYUAN_PICS_MODE) } : {}),
    ...(process.env.WANYUAN_AUDIO_MODE ? { audioMode: String(process.env.WANYUAN_AUDIO_MODE) } : {})
  };
  // 本机回环可以空口令；一旦监听 0.0.0.0/局域网，必须先有 token，避免管理面裸奔。
  assertSafeBind(config);

  const registry = new SourceRegistry({ configDir, logger: log, persist: config.persist !== false });
  await registry.load();

  // 频道（纯净 / 圣人）：必须在网关 bootstrap 之前判完 —— 出口过滤读的是 entry.channel，
  // 判晚了就会出现「圣人源先被装了个运行时、之后才被打上 adult」的窗口。
  const channels = new ChannelService({ configDir, logger: log });
  await channels.load();
  // 访问配置档：独立只读令牌，不能当主令牌用。
  const profiles = await new ProfileStore({ configDir, logger: log }).load();
  let classified = 0;
  for (const entry of registry.list()) {
    const before = entry.channel;
    channels.attach(entry);
    if (entry.channel !== before) classified += 1;
  }
  if (classified && config.persist !== false) await registry.save();
  if (classified) log.info('源频道已归类', { pure: registry.list({ channel: 'pure' }).length, adult: registry.list({ channel: 'adult' }).length });

  mark('注册表/频道');
  const gateway = new Gateway({ registry, logger: log, config });
  // 预热放后台：源一多，谁也不能保证某个源的 init 不超时，
  // 但它只影响「第一个请求快不快」，不该影响「服务什么时候能监听」。
  const warming = gateway.bootstrap().then(() => mark('网关预热')).catch(() => {});
  gateway.warming = warming;

  // 源仓库 + AI 助手（config.repo / config.ai 可关）
  let repo = null;
  let ai = null;
  if (fileConfig.repo?.enabled !== false) {
    repo = new RepoManager({ configDir, registry, gateway, logger: log, config: fileConfig });
    await repo.load();
  }
  if (fileConfig.ai?.enabled !== false) {
    ai = await new AiService({ configDir, registry, gateway, config: fileConfig, logger: log }).load();
  }
  mark('仓库/AI');

  // IPTV 直播源：拉上游 txt/m3u → 合并去重 → 测速排序 → /tv 出口。
  // 默认关闭：这套系统的定位是「万源归一」的点播聚合（书/漫/影视），直播是另一条产品线。
  // 想用就在 config/config.json 里写 "iptv": {"enabled": true}，页面会自动多出 IPTV 页签。
  let iptv = null;
  if (fileConfig.iptv?.enabled === true) {
    // 订阅地址常指向局域网自建 IPTV（txt/m3u）：allowPrivate 必须从全局配置透传，
    // 默认 null 一律不放行，保持 SSRF 拦截。EPG 由 IptvManager 一并继承。
    iptv = new IptvManager({
      configDir,
      logger: log,
      allowPrivate: fileConfig.allowPrivate === true || fileConfig.server?.allowPrivate === true
    });
    await iptv.load();
  }
  mark('直播源');

  // 猫源：一个猫源 = 一个本地子进程（CatVod/T3 协议），站点按需启动，不占开机时间
  let catvod = null;
  if (fileConfig.catvod?.enabled !== false) {
    const { CatVodStore } = await import('./catvod/store.js');
    const { CatHosts, setCatHosts } = await import('./catvod/host.js');
    catvod = new CatHosts({ store: new CatVodStore({ configDir, logger: log, config: fileConfig }), logger: log });
    await catvod.load();
    setCatHosts(catvod);
  }
  // AI 修源的猫源宿主动作执行器：ai 包不能反向 import catvod，这里在 server
  // 装配层把「仅四类宿主动作」的执行器注入队列/批量修复服务。
  if (ai && catvod) {
    const { executeCatvodHostRepair } = await import('./repair/catvod-host.js');
    ai.catvodHosts = catvod;
    ai.hostRepair = (opts) => executeCatvodHostRepair({ ...opts, catvod, logger: log });
  }
  mark('猫源');

  // 外部接口：嗷呜这类「一份配置里几十个 csp 站点」的壳子入口。
  // 它们不是可执行源，不塞注册表；单独存、单独检测，管理台显示在影视 / 猫源下。
  let endpoints = null;
  if (fileConfig.endpoints?.enabled !== false) {
    const { EndpointStore } = await import('./endpoints/store.js');
    endpoints = new EndpointStore({ configDir, logger: log });
    await endpoints.load();
  }
  mark('外部接口');

  // 告警：订阅连败、巡检批量失效、T4/聚合出口生成失败共用同一 webhook、冷却与阈值配置。
  // 提前到订阅之前创建，订阅管理器刷新失败时即可直接调用。
  const alerts = new AlertService({ config: fileConfig.alerts || {}, logger: log });

  // 订阅：把地址记下来定时再拉（和「导入一次」只差一个「再」字）
  let subs = null;
  if (fileConfig.subscriptions?.enabled !== false) {
    const { SubscriptionManager } = await import('./subscriptions.js');
    subs = new SubscriptionManager({
      configDir,
      registry,
      gateway,
      catvod,
      iptv,
      logger: log,
      alerts,
      jitterPct: fileConfig.subscriptions?.jitterPct,
      // 订阅常指向局域网自建配置：allowPrivate 必须从全局配置透传，默认 false 保持拦截。
      allowPrivate: fileConfig.allowPrivate === true || fileConfig.server?.allowPrivate === true
    });
    await subs.load();
  }
  mark('订阅');

  // 分类体检：只信实测，把「分类表里有、点开是空白」的空壳类在下发时去掉。
  // 结果带 TTL，扫描失败或没扫过一律原样下发，绝不猜。
  const { ClassScan } = await import('./classescan/index.js');
  const classScan = new ClassScan({ configDir, gateway, logger: log, conf: fileConfig.classScan || {} });
  await classScan.load();
  gateway.classScan = classScan;
  mark('分类体检');

  // JX 解析规则：drpy-node `/parse/:jx` 的可配置版本，默认随包目录 + 用户 config/jx。
  // 没有规则时不注册任何解析器，T4 的 parses 保持空数组，不影响现有直链播放。
  const jx = fileConfig.jx?.enabled === false
    ? null
    : new JxStore({ configDir, rootDir: ROOT, logger: log, config: fileConfig.jx || {} });
  if (jx) await jx.load();
  mark('JX 解析');

  const audit = new AuditLog({ file: path.join(configDir, 'audit.jsonl'), logger: log });
  const metricsHistory = new MetricsHistory({ file: path.join(configDir, 'metrics-history.jsonl'), logger: log, max: fileConfig.metrics?.keep || 2000 });
  const accessLog = new AccessLog({ file: path.join(configDir, 'access.jsonl'), logger: log });
  const ctx = { config, registry, gateway, repo, ai, iptv, catvod, endpoints, subs, channels, profiles, classScan, jx, audit, metricsHistory, accessLog, alerts, patrol: null, modules: null, configDir, logger: log, version: VERSION };

  // 内置音乐音源：随包音源补齐 + 星澜随上游 Release 更新。
  // 只在 serve 时装载；`import` / `module ls` 这类短命令不写运行数据。
  if (withUpdates && fileConfig.modules?.enabled !== false) {
    const { MusicSourceManager } = await import('./server/music-sources.js');
    ctx.musicSources = await new MusicSourceManager({
      root: ROOT,
      configDir,
      logger: log,
      config: fileConfig
    }).load();
  }

  // 本体自更新：只读 GitHub Release，校验 sha256 后交给独立进程替换。
  if (withUpdates && fileConfig.selfUpdate?.enabled !== false) {
    const { SelfUpdateManager } = await import('./server/self-update.js');
    ctx.selfUpdate = await new SelfUpdateManager({
      root: ROOT,
      configDir,
      version: VERSION,
      logger: log,
      config: fileConfig
    }).load();
  }

  // 巡检：定时体检 + 连败停用。默认只报告不动源（autoDisable/autoRemove 关闭），
  // 想让它自动清理再在 config/sources.json 的 patrol 里显式打开。
  if (fileConfig.patrol?.enabled !== false) {
    const { Patrol } = await import('./patrol/index.js');
    const patrol = new Patrol({
      configDir,
      rootCtx: { registry, gateway, logger: log, config, iptv, classScan, catvod, endpoints, repo, ai, subs, alerts },
      conf: { autoDisable: false, autoRemove: false, ...(fileConfig.patrol || {}) }
    });
    await patrol.load();
    ctx.patrol = patrol;
    patrol.start();
    mark('巡检');
  }

  // 模块宿主：合并进来的项目全部以模块形态挂在这里（大模块 suite + 可卸载子模块）
  if (fileConfig.modules?.enabled !== false) {
    // 音乐模块开箱能播：LX 没音源时只能搜、不能放，首次启动补一个随包音源。
    const { ensureMusicSource } = await import('./server/music-bootstrap.js');
    await ensureMusicSource({ root: ROOT, logger: log }).catch((err) =>
      log.warn('装载内置音乐音源失败', { err: err.message })
    );
    const { ModuleHost } = await import('./kernel/host.js');
    const root = ROOT;
    const host = new ModuleHost({
      ctx,
      configDir,
      dataRoot: path.join(root, 'data', 'modules'),
      roots: [
        { path: path.join(root, 'src', 'modules'), scope: 'builtin' },
        { path: path.join(root, 'src', 'modules', 'builtin'), scope: 'builtin' },
        // 通用应用：内置项目放 apps/builtin，用户自己的 Node 项目丢 apps/local 就会被自动识别
        { path: path.join(root, 'apps', 'builtin'), scope: 'builtin', apps: true },
        { path: path.join(root, 'apps', 'local'), scope: 'app', apps: true },
        { path: path.join(root, 'data', 'modules'), scope: 'data' }
      ],
      logger: log,
      channels
    });
    await host.load();
    ctx.modules = host;
    await host.activateAll();
    host.upstreams.startAuto();
    // 兜底：不管是 serve 正常退出，还是 `module ls` 这种「起来看一眼就走」的命令，
    // 退出时都不能把子服务留在后台占端口
    process.once('exit', () => killAllSupervisors());
    mark('模块宿主');
    log.info('模块宿主就绪', host.summary());
  } else {
    // 模块整体关掉时，圣人出口只能跟着关：没有模块就没有闸门
    await channels.setAdult(false, '模块系统已关闭');
  }

  // 自动化：内置调度器（不依赖系统 cron）。默认开，作业各自有开关；
  // 配置里 automation.enabled === false 时整体不启动，接口回 503。
  if (fileConfig.automation?.enabled !== false) {
    const { Automation } = await import('./automation/scheduler.js');
    const automation = new Automation({ ctx, configDir, logger: log });
    await automation.load();
    ctx.automation = automation;
    automation.start();
    mark('自动化');
  }

  repo?.startAutoSync?.();
  subs?.start(Number(fileConfig.subscriptions?.intervalMs) || undefined, {
    jitterPct: fileConfig.subscriptions?.jitterPct
  });
  return ctx;
}

/**
 * 端口预检必须在 boot 之前：模块宿主会先起一批子进程，等 listen 失败再报错，
 * 用户看到的是「模块全坏了」，真正的原因只是另一个实例占着端口。
 */
function probePort(host, port, timeout = 900) {
  return new Promise((resolve) => {
    const target = !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    const socket = net.createConnection({ host: target, port });
    let done = false;
    const finish = (busy) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(busy);
    };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function preflightPort(configDir) {
  // 与 boot 完全同源：命令行 > .env > config/sources.json > 默认 7788
  loadEnvFile(defaultEnvPaths({ configDir, root: ROOT }));
  const fileConfig = await readJson(path.join(configDir, 'sources.json'), {});
  const port = Number(process.env.WANYUAN_PORT || fileConfig.server?.port || 7788);
  const host = process.env.WANYUAN_HOST || fileConfig.server?.host || '127.0.0.1';
  if (!port || port === 0) return;
  if (!(await probePort(host, port))) return;
  console.error(`执行失败： 端口 ${port} 已被占用（可能已经有一个万源归一在跑）。`);
  console.error('两种处理：');
  console.error('  1) 停掉旧实例后再启动；');
  console.error(`  2) 换一个端口启动：WANYUAN_PORT=${port + 1} npm start（或改 config/sources.json 的 server.port）`);
  process.exit(1);
}

async function cmdServe(args) {
  const configDir = argValue(args, '--config') || process.env.WANYUAN_CONFIG || path.join(ROOT, 'config');
  await preflightPort(configDir);
  const ctx = await boot({ configDir, withUpdates: true });

  // 插件跑在手机壳子里，进程一挂用户看到的就是「服务没了、要手动重启」。
  // 单个请求里的漏网异常不该带走整个服务：记下来继续跑。
  const keepAlive = (tag) => (err) => {
    try {
      ctx.logger?.warn(`未捕获异常（${tag}），已忽略并继续`, {
        err: err?.message || String(err),
        stack: String(err?.stack || '').split('\n')[1]?.trim() || ''
      });
    } catch {
      /* 日志都写不出去也不能再抛 */
    }
  };
  process.on('uncaughtException', keepAlive('uncaughtException'));
  process.on('unhandledRejection', keepAlive('unhandledRejection'));

  const server = await startServer(ctx);
  const shutdown = async () => {
    ctx.logger.info('正在关闭…');
    server.close();
    closeJsWorker();
    // 子进程必须先停：wanyuan 退了但聚多多/圣人源还占着端口，下次启动会以为是别人的
    try {
      await ctx.modules?.deactivateAll?.();
    } catch {
      /* 关机路径不再抛 */
    }
    for (const rt of ctx.gateway.runtimes.values()) {
      try {
        await rt.adapter.dispose?.();
      } catch {
        /* ignore */
      }
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // 自更新只在「真正 serve」时接重启入口；`module ls` 这类短命令不参与替换。
  if (ctx.selfUpdate) {
    ctx.selfUpdate.onReadyToRestart = shutdown;
    ctx.selfUpdate.startAutoCheck();
  }
  ctx.musicSources?.startAutoCheck?.();
  return server;
}

async function cmdImport(args) {
  const target = args[0];
  if (!target) {
    console.error('用法：wanyuan import <url|file> [--engine legado|drpy3|tvbox-py] [--no-dedupe]');
    process.exit(2);
  }
  const engine = argValue(args, '--engine');
  const dedupe = !hasFlag(args, '--no-dedupe');
  const ctx = await cliBoot(args);
  let entries = [];

  if (/^https?:\/\//i.test(target)) {
    const res = await fetch(target, { headers: { 'User-Agent': 'Mozilla/5.0 wanyuan/0.1' } });
    if (!res.ok) throw new Error(`拉取失败：HTTP ${res.status}`);
    const text = await res.text();
    const isJson = /^\s*(?:\{|\[|\/\/|\/\*)/.test(text);
    const isXml = !isJson && !!expandXmlConfig(text);
    if (isJson || isXml) {
      const payload = isJson ? parseLooseJson(text) : null;
      if (isJson && !payload) throw new Error('JSON 解析失败（含注释/尾逗号也无法修复）');
      entries = await ctx.registry.importPayload(payload || text, { origin: target, dedupe });
    } else {
      entries = [
        await ctx.registry.register({ engine, url: target, raw: text, origin: target })
      ];
    }
  } else {
    const abs = path.resolve(process.cwd(), target);
    const text = await fs.readFile(abs, 'utf8');
    const isXmlFile = /\.xml$/i.test(abs) && !!expandXmlConfig(text);
    if (/\.json$/i.test(abs) || isXmlFile) {
      const payload = isXmlFile ? text : parseLooseJson(text);
      if (!isXmlFile && !payload) throw new Error('JSON 解析失败（含注释/尾逗号也无法修复）');
      entries = await ctx.registry.importPayload(payload, { origin: abs, dedupe });
    } else {
      entries = [await ctx.registry.register({ engine, file: abs, raw: text, origin: abs })];
    }
  }

  await ctx.registry.save();
  const skipped = entries.skipped || 0;
  console.log(`已导入 ${entries.length} 个源${skipped ? `，跳过 ${skipped} 个重复接入点` : ''}：`);
  for (const e of entries) console.log(`  ${e.id}\t${e.engine}\t${e.name}`);
  if (skipped) console.log('如需保留同站多份规则，追加 --no-dedupe');
}

async function cmdList(args) {
  const ctx = await cliBoot(args);
  for (const e of ctx.registry.list()) {
    console.log(`${e.id}\t${e.engine}\t${e.mediaType}\t${e.enabled ? 'on' : 'off'}\t${e.name}`);
  }
}

async function cmdTest(args) {
  const id = args[0];
  if (!id) {
    console.error('用法：wanyuan test <sourceId> [关键词]');
    process.exit(2);
  }
  const keyword = args[1] || '诡秘';
  const ctx = await cliBoot(args);
  const entry = ctx.registry.get(id);
  if (!entry) throw new Error(`源不存在：${id}`);
  console.log(`→ ${entry.name} (${entry.engine}/${entry.mediaType})`);

  const caps = (await ctx.gateway.runtime(id)).adapter.capabilities();
  console.log('能力：', caps);

  if (caps.search) {
    const r = await ctx.gateway.search({ keyword, sources: [id], page: 1 });
    console.log(`搜索「${keyword}」：${r.items.length} 条`);
    const first = r.items[0];
    if (first) {
      console.log('  首条：', first.title, first.author || '', first.id);
      const detail = await ctx.gateway.detail(id, { id: first.id });
      console.log('  详情：', detail.title, `章/集 ${detail.chapters.length}/${detail.lines.length}`);
      if (detail.chapters[0]) {
        const content = await ctx.gateway.content(id, {
          id: detail.chapters[0].url,
          chapterUrl: detail.chapters[0].url
        });
        console.log('  正文：', content.type, (content.text || '').length, '字', (content.text || '').slice(0, 50));
      }
      if (detail.lines[0]?.episodes[0]) {
        const ep = detail.lines[0].episodes[0];
        const play = await ctx.gateway.play(id, { id: ep.url, flag: detail.lines[0].name });
        console.log('  播放：', play.url, 'parse=', play.parse);
      }
    }
  } else {
    const home = await ctx.gateway.home(id);
    console.log('首页：', home.classes.length, '分类', home.items.length, '条');
  }
  process.exit(0);
}

function hasFlag(args, flag) {
  return args.includes(flag);
}

/** CLI 默认只保留 warn/error，避免每条命令都刷一屏「源已注册」；要完整日志加 --verbose。 */
function cliBoot(args) {
  const logger = hasFlag(args, '--verbose')
    ? undefined
    : {
        debug() {},
        info() {},
        warn: (...a) => console.warn(...a),
        error: (...a) => console.error(...a)
      };
  return boot({ configDir: argValue(args, '--config'), logger });
}

async function cmdRepo(args) {
  const sub = args[0] || 'ls';
  const ctx = await cliBoot(args);
  const repo = ctx.repo;
  if (!repo) throw new Error('源仓库未启用：检查 config/sources.json 的 repo.enabled');

  if (sub === 'ls') {
    const stat = repo.stats();
    console.log(`上游 ${repo.listUpstreams().length} 个 · 候选 ${stat.candidates ?? 0} · 已入库 ${stat.imported ?? 0}`);
    for (const up of repo.listUpstreams()) {
      console.log(`  ${up.id}\t${up.enabled === false ? 'off' : 'on'}\t${up.kind || 'json'}\t${up.name || ''}\t${up.url}`);
    }
    return process.exit(0);
  }

  if (sub === 'add') {
    const url = args[1];
    if (!url) throw new Error('用法：wanyuan repo add <url或文件> [--name 名称]');
    const up = await repo.addUpstream({
      url,
      name: argValue(args, '--name') || '',
      kind: argValue(args, '--kind'),
      max: argValue(args, '--max'),
      pages: argValue(args, '--pages'),
      mediaType: argValue(args, '--media')
    });
    console.log(`已添加上游：${up.id}\t${up.name || ''}\t${up.url}`);
    return process.exit(0);
  }

  if (sub === 'bootstrap') {
    // 一条命令把常用上游装进来：yck 源仓库索引（默认只取前 10 个，避免一次灌 5000 条）
    const max = Number(argValue(args, '--max')) || 10;
    const pages = Number(argValue(args, '--pages')) || 1;
    const url = argValue(args, '--url') || 'https://www.yck2026.fun/yuedu/shuyuan/index.html';
    let up = null;
    try {
      up = await repo.addUpstream({ url, name: 'yck 源仓库', kind: 'index', max, pages });
    } catch (err) {
      if (/上游已存在/.test(err.message)) {
        console.log(`上游已存在：${url}`);
        console.log('直接同步即可：wanyuan repo sync --dry-run');
        return process.exit(0);
      }
      throw err;
    }
    console.log(`已添加上游：${up.id}\t${up.name}\t${up.url}\t上限 ${max} 条 / ${pages} 页`);
    console.log('下一步：wanyuan repo sync --id ' + up.id + ' --dry-run 先预演，确认后再去掉 --dry-run');
    return process.exit(0);
  }

  if (sub === 'rm') {
    const id = args[1] || argValue(args, '--id');
    if (!id) throw new Error('用法：wanyuan repo rm <upstreamId> [--remove-sources]');
    await repo.removeUpstream(id, { removeSources: hasFlag(args, '--remove-sources') });
    console.log(`已移除上游：${id}`);
    return process.exit(0);
  }

  if (sub === 'sync') {
    const result = await repo.sync({
      id: argValue(args, '--id'),
      force: hasFlag(args, '--force'),
      deep: hasFlag(args, '--deep'),
      dryRun: hasFlag(args, '--dry-run'),
      keyword: argValue(args, '--keyword') || '测试',
      concurrency: Number(argValue(args, '--concurrency')) || undefined,
      repair: hasFlag(args, '--repair') ? true : undefined
    });
    printSync(result, hasFlag(args, '--dry-run'));
    return process.exit(0);
  }

  if (sub === 'probe') {
    const result = await repo.probeAll({
      deep: hasFlag(args, '--deep'),
      keyword: argValue(args, '--keyword') || '测试'
    });
    const buckets = groupBy(result.items || result, (r) => r.status);
    for (const [status, rows] of Object.entries(buckets)) console.log(`${status}: ${rows.length}`);
    for (const row of (result.items || result).slice(0, 30)) {
      console.log(`  ${row.status}\t${row.ms}ms\t${row.id}\t${(row.failing || []).join(',')}`);
    }
    return process.exit(0);
  }

  if (sub === 'candidates') {
    const rows = repo.listCandidates({ limit: Number(argValue(args, '--limit')) || 50, cause: argValue(args, '--cause') });
    for (const c of rows) {
      const cause = c.cause ? `\t${c.cause}` : '';
      console.log(`${c.status}\t${c.engine}\t${c.name || ''}\t${c.fp}${cause}\t${c.endpoint || ''}`);
    }
    console.log(`共 ${rows.length} 条候选`);
    return process.exit(0);
  }

  if (sub === 'repair') {
    const fp = args[1];
    if (!fp) throw new Error('用法：wanyuan repo repair <候选指纹fp> [--keyword 关键词] [--dry-run]');
    const result = await repo.repairCandidate(fp, {
      keyword: argValue(args, '--keyword') || '测试',
      dryRun: hasFlag(args, '--dry-run')
    });
    if (result.ok) {
      console.log(`修复成功：${result.reason}`);
      if (result.sourceId) console.log(`  已入库：${result.sourceId}`);
    } else if (result.cause === 'site') {
      console.log(`站点侧故障，未修复（只报告）：${result.reason}`);
    } else {
      console.log(`修复失败：${result.reason}`);
    }
    return process.exit(result.ok ? 0 : 1);
  }

  throw new Error(`未知子命令：repo ${sub}（可用 ls/add/rm/sync/probe/candidates/repair）`);
}

function printSync(result, dryRun = false) {
  const s = result || {};
  console.log(
    `${dryRun ? '预演完成' : '同步完成'}：上游 ${(s.upstreams || []).length} 个 · 抓取候选 ${s.pulled ?? 0} · 重复跳过 ${s.duplicated ?? 0} · 不可用 ${s.dead ?? 0} · 入库 ${s.imported ?? 0} · 自动修复 ${s.repaired ?? 0} · 站点侧故障 ${s.siteDown ?? 0} · 上游失败 ${s.failed ?? 0} · 耗时 ${s.ms ?? 0}ms`
  );
  for (const row of (s.items || []).slice(0, 40)) {
    const tag = row.imported ? (row.repaired ? '已修复入库' : '已入库') : '未入库';
    const cause = row.cause ? `[${row.cause}]` : '';
    console.log(`  ${row.status || ''}\t${tag}${cause}\t${row.engine || ''}\t${row.name || ''}\t${row.error || ''}`);
  }
  for (const up of s.upstreams || []) {
    if (up.error) console.log(`  上游失败：${up.name || up.url} — ${up.error}`);
  }
}

async function cmdAi(args) {
  const sub = args[0] || 'skills';
  const ctx = await cliBoot(args);
  const ai = ctx.ai;
  if (!ai) throw new Error('AI 助手未启用：检查 config/sources.json 的 ai.enabled');

  if (sub === 'make') {
    const url = args[1];
    if (!url) throw new Error('用法：wanyuan ai make <站点url> [--engine legado|json-rule] [--keyword 关键词] [--search 搜索模板] [--dry-run]');
    const result = await ai.make({
      url,
      keyword: argValue(args, '--keyword') || '测试',
      searchUrl: argValue(args, '--search') || '',
      name: argValue(args, '--name') || '',
      mediaType: argValue(args, '--media') || 'novel',
      engine: argValue(args, '--engine') || 'legado',
      register: !hasFlag(args, '--dry-run')
    });
    console.log(result.ok ? '造源成功' : result.cause === 'site' ? '站点侧故障，无法造源（只报告）' : '造源完成但自检未通过');
    if (result.reason) console.log(`  原因：${result.reason}`);
    if (result.entry) console.log(`  已入库：${result.entry.id}`);
    if (result.report?.verify) {
      console.log(`  搜索：${result.report.verify.steps?.search ?? 0} 条 · 详情 ${result.report.verify.steps?.detail ?? 0} · 正文 ${result.report.verify.steps?.content ?? 0} 字`);
    }
    if (result.report?.probe) {
      const p = result.report.probe;
      console.log(`  探活：${p.status} · 列表 ${p.count || 0} 条 · 搜索 ${p.searchCount || 0} 条 · 详情线路 ${p.detail?.lines || 0} 条`);
    }
    if (hasFlag(args, '--json')) console.log(JSON.stringify(result, null, 2));
    return process.exit(result.ok ? 0 : 1);
  }

  if (sub === 'fix') {
    const id = args[1];
    if (!id) throw new Error('用法：wanyuan ai fix <sourceId> [--keyword 关键词] [--dry-run]');
    const result = await ai.fix({
      id,
      keyword: argValue(args, '--keyword') || '测试',
      dryRun: hasFlag(args, '--dry-run')
    });
    const verdict = result.ok ? '修复成功' : result.cause === 'site' ? '站点侧故障，未修复（只报告）' : '修复失败';
    console.log(`${verdict}：${result.reason}`);
    if (result.triage && result.cause !== 'site') console.log(`  归因：${causeLabel(result.triage.cause)} · ${result.triage.note}`);
    if (result.before) console.log(`  修前：${result.before.status}（坏在 ${(result.before.failing || []).join(',') || '未知'}）`);
    if (result.after?.steps) console.log(`  修后：搜索 ${result.after.steps.search} · 详情 ${result.after.steps.detail} · 正文 ${result.after.steps.content}`);
    if (result.patch) console.log(`  改动：${Object.keys(result.patch).join(', ')}`);
    return process.exit(result.ok ? 0 : 1);
  }

  if (sub === 'diagnose') {
    const id = args[1];
    if (!id) throw new Error('用法：wanyuan ai diagnose <sourceId>');
    const report = await ai.diagnose({ id, keyword: argValue(args, '--keyword') || '测试' });
    if (report.triage) console.log(`归因：${causeLabel(report.triage.cause)} · ${report.triage.note}`);
    console.log(JSON.stringify(report, null, 2));
    return process.exit(0);
  }

  if (sub === 'check') {
    const rows = await ai.selfCheck({
      mediaType: argValue(args, '--media'),
      engine: argValue(args, '--engine'),
      keyword: argValue(args, '--keyword') || '测试',
      triage: hasFlag(args, '--triage'),
      concurrency: Number(argValue(args, '--concurrency')) || undefined
    });
    for (const row of rows) {
      const cause = row.cause ? `\t${causeLabel(row.cause)}` : '';
      console.log(`${row.status}\t${row.id}\t坏点:${(row.failing || []).join(',') || '-'}${cause}\t${row.note || row.error || ''}`);
    }
    console.log(`共 ${rows.length} 个源，有问题 ${rows.filter((r) => r.failing?.length).length} 个`);
    return process.exit(0);
  }

  if (sub === 'skills') {
    if (hasFlag(args, '--distill')) {
      const res = await ai.distillSkills();
      console.log(`技能压缩：${res.before} → ${res.after}`);
      return process.exit(0);
    }
    const rows = ai.listSkills({ kind: argValue(args, '--kind'), host: argValue(args, '--host') });
    for (const it of rows) {
      console.log(`${it.level}\t${it.score}\t${it.kind}\t${it.host}\t${it.success}/${it.success + it.fail}\t${it.note || ''}`);
    }
    console.log(`共 ${rows.length} 条技能`);
    return process.exit(0);
  }

  throw new Error(`未知子命令：ai ${sub}（可用 make/fix/diagnose/check/skills）`);
}

function causeLabel(cause) {
  if (cause === 'site') return '站点侧故障（不重建）';
  if (cause === 'source') return '源规则失效（可重建）';
  if (cause === 'ok') return '源可用';
  return '证据不足（保守不动）';
}

function groupBy(list, fn) {
  const out = {};
  for (const item of list) {
    const key = fn(item) || 'unknown';
    (out[key] = out[key] || []).push(item);
  }
  return out;
}

/**
 * 模块命令。合并进来的项目全都以模块形态管，CLI 与 API 走同一套宿主实现，
 * 不另写一份「命令行专用逻辑」——两份逻辑必然分叉。
 */
async function cmdModule(args) {
  const sub = args[0] || 'ls';

  // logs 走纯文件读取：不 boot、不激活模块，避免「在服务运行时看一眼日志，
  // 结果把正在跑的子服务全重启一遍」。日志由 supervisor 落到 data/modules/<id>/logs/。
  if (sub === 'logs') {
    const id = args[1];
    if (!id) throw new Error('用法：wanyuan module logs <id> [--lines 120]');
    const n = Number(argValue(args, '--lines')) || 120;
    const file = path.join(ROOT, 'data', 'modules', id, 'logs', `${id}.log`);
    let text = '';
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      throw new Error(`没有日志：${file}（模块未启动过，或不是子服务模块）`);
    }
    const lines = text.split(/\r?\n/).filter(Boolean);
    console.log(`${id}\t${file}`);
    console.log(lines.slice(-n).join('\n') || '（还没有日志）');
    return;
  }

  const ctx = await cliBoot(args);
  const host = ctx.modules;
  if (!host) throw new Error('模块系统未启用：检查 config/sources.json 的 modules.enabled');

  const printTree = (rows, depth = 0) => {
    for (const row of rows) {
      const flags = [row.enabled ? 'on' : 'off', row.status, row.channel].filter(Boolean).join('/');
      const sys = row.system ? ' [系统]' : '';
      console.log(`${'  '.repeat(depth)}${row.id}\t${row.name}${sys}\t${flags}${row.error ? `\t${row.error}` : ''}`);
      if (row.children?.length) printTree(row.children, depth + 1);
    }
  };

  const quit = async (code = 0) => {
    try {
      await host.deactivateAll();
    } catch {
      /* 退出路径不再抛 */
    }
    killAllSupervisors();
    process.exit(code);
  };

  if (sub === 'ls') {
    const s = host.summary();
    console.log(`模块 ${s.total} 个 · 启用 ${s.enabled} · 服务在跑 ${s.running} · 异常 ${s.error}`);
    printTree(host.list({ tree: true }));
    return quit(0);
  }

  if (sub === 'status') {
    const id = args[1];
    if (!id) throw new Error('用法：wanyuan module status <id>');
    console.log(JSON.stringify(await host.status(id), null, 2));
    return quit(0);
  }

  if (sub === 'enable' || sub === 'disable' || sub === 'start' || sub === 'stop') {
    const id = args[1];
    if (!id) throw new Error(`用法：wanyuan module ${sub} <id>`);
    const row = sub === 'enable' || sub === 'start' ? await host.enable(id) : await host.disable(id);
    console.log(`${row.id}\t${row.enabled ? 'on' : 'off'}\t${row.status}${row.error ? `\t${row.error}` : ''}`);
    return quit(0);
  }

  if (sub === 'uninstall' || sub === 'rm') {
    const id = args[1];
    if (!id) throw new Error('用法：wanyuan module uninstall <id> [--keep-data]');
    const report = await host.uninstall(id, { keepData: hasFlag(args, '--keep-data') });
    console.log(`已卸载：${report.id} · 摘掉源 ${report.sources.length} 个${report.trash ? ` · 包已移到 ${report.trash}` : ''}`);
    for (const child of report.children) console.log(`  子模块：${child.id} · 摘掉源 ${child.sources.length} 个`);
    return quit(0);
  }

  if (sub === 'install') {
    const target = args[1];
    if (!target) throw new Error('用法：wanyuan module install <模块id|模块目录>');
    const looksPath = target.includes('/') || target.includes('\\');
    const row = await host.install(looksPath ? { path: target } : { id: target });
    console.log(`${row.id}\t${row.enabled ? 'on' : 'off'}\t${row.status}${row.error ? `\t${row.error}` : ''}`);
    return quit(0);
  }

  if (sub === 'upstream') {
    const id = args[1];
    const action = args[2] || 'check';
    if (!id) throw new Error('用法：wanyuan module upstream <id> [check|update|auto on|off]');
    if (action === 'check') {
      const u = await host.checkUpstream(id);
      console.log(`${u.label}\t${u.status}\t最新 ${u.latestShort || '-'}\t当前 ${u.baselineShort || '-'}${u.error ? `\t${u.error}` : ''}`);
    } else if (action === 'update') {
      const r = await host.updateUpstream(id);
      console.log(r.result?.message || '更新完成');
      for (const c of r.result?.conflicts || []) console.log(`  保留本地：${c.path}（${c.reason}）`);
    } else if (action === 'auto') {
      const on = args[3] !== 'off';
      const u = await host.setAutoUpstream(id, on);
      console.log(`自动更新：${u.autoApply ? '开' : '关'}`);
    } else {
      throw new Error(`未知 upstream 动作：${action}`);
    }
    return quit(0);
  }

  if (sub === 'act' || sub === 'action') {
    const [id, name] = [args[1], args[2]];
    if (!id || !name) throw new Error('用法：wanyuan module act <id> <action> [k=v ...]');
    const params = {};
    for (const pair of args.slice(3)) {
      const i = pair.indexOf('=');
      if (i > 0) params[pair.slice(0, i)] = pair.slice(i + 1);
    }
    console.log(JSON.stringify(await host.action(id, name, params), null, 2));
    return quit(0);
  }

  if (sub === 'import') {
    const id = args[1];
    const pack = args[2] || 'all';
    if (!id) throw new Error('用法：wanyuan module import <模块id> [源包id|all] [--dry-run]');
    const mod = host.get(id);
    if (!mod) throw new Error(`模块不存在：${id}`);
    const packs = pack === 'all' ? mod.manifest.packs : [mod.packOf(pack)];
    for (const p of packs) {
      const res = await mod.importPack(p, { dryRun: hasFlag(args, '--dry-run') });
      console.log(`${p.id}\t扫描 ${res.scanned} · 导入 ${res.imported} · 重复 ${res.duplicated} · 失败 ${res.failed.length}`);
      for (const f of res.failed.slice(0, 5)) console.log(`  跳过：${path.basename(f.file)} — ${f.error}`);
    }
    return quit(0);
  }

  throw new Error(`未知子命令：module ${sub}（可用 ls/status/logs/enable/disable/uninstall/install/act/import/upstream）`);
}

async function cmdDoctor() {
  const checks = [];
  checks.push(['Node', process.version, Number(process.versions.node.split('.')[0]) >= 20]);
  const py = await run('python3 -V');
  checks.push(['Python', py.trim(), Boolean(py.trim())]);
  for (const dep of ['cheerio', 'jsonpath-plus', 'xpath', '@xmldom/xmldom', 'iconv-lite']) {
    try {
      await import(dep);
      checks.push([dep, 'ok', true]);
    } catch {
      checks.push([dep, '缺失', false]);
    }
  }
  checks.push(['config/sources.json', (await exists(path.join(ROOT, 'config/sources.json'))) ? '存在' : '缺失', true]);
  for (const [name, value, ok] of checks) console.log(`${ok ? '✓' : '✗'} ${name}: ${value}`);
  process.exit(checks.every((c) => c[2]) ? 0 : 1);
}

function argValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function run(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const commands = {
    serve: cmdServe,
    import: cmdImport,
    ls: cmdList,
    test: cmdTest,
    doctor: cmdDoctor,
    repo: cmdRepo,
    ai: cmdAi,
    module: cmdModule
  };

  // 壳子（DSPlayer 插件）拉起时会往 argv 里塞工作目录，`__sdcard__` 会被它替换成
  // /storage/emulated/0/ 之类。之前把路径当命令，直接「未知命令 + exit 2」起不来。
  // 现在：从第一个已知命令开始取；一个都没有就默认 serve（插件场景就是要起服务）。
  let args = process.argv.slice(2);
  const cmdAt = args.findIndex((a) => Object.prototype.hasOwnProperty.call(commands, a));
  if (cmdAt > 0) args = args.slice(cmdAt);
  else if (cmdAt === -1) args = [];

  const [cmd = 'serve', ...rest] = args;

  commands[cmd](rest).catch((err) => {
    console.error('执行失败：', err?.message || err);
    process.exit(1);
  });
}
