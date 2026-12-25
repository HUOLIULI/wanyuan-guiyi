/**
 * 源巡检（patrol）：让「源自动维护」这件事有个固定节奏，而不是等人想起来点一下。
 *
 * 与 health.js 的分工：
 *   health  —— 体检怎么跑、怎么判、结果落 health.json。这里是唯一的判据实现。
 *   patrol  —— 什么时候跑、跑完拿结果做什么（连败就停用、复检通过就开回来、
 *              整个站都没了就清掉）。
 * 所以 patrol 不自己判源好不好，只消费 runRecheck 的返回值，判据不出现第二份。
 *
 * 一轮的顺序是有讲究的：
 *   1. 先把上一轮被自己停用的源单独跑一遍（priorityPass）。停用的源如果还排在末尾，
 *      要等一整轮才轮到它，用户看到的就是「关了就一直关着，除非手动启用」。
 *   2. 再按板块跑剩下的。已经在上一步跑过的源从板块批次里排除，否则同一个站
 *      一轮被打两次，连续失败计数也会一轮加两次，等于把阈值腰斩。
 *   3. 复检通过的立刻启用；仍失败且整个主机下已经没有任何可用入口的，
 *      连续 removeAfter 轮判定后删除。
 *
 * 三条边界是刻意的：
 *   1. 停用/删除都要达阈值，且同域多条一起挂算「站点问题」不计到单源头上——
 *      网络抖动一次就把源删掉，用户会发现「怎么越用越少」。
 *   2. 单次巡检串行分板块跑，不并发开多批——同一时间两条线在打同一批站点，
 *      上游会把我们当攻击。
 *   3. 定时器 unref，不挡进程退出。
 */
import fs from 'node:fs';
import path from 'node:path';
import { runRecheck } from '../server/health.js';
import { isPatrolDisabled } from '../core/enabled-state.js';
import { ENGINE } from '../core/registry.js';
import { jitterDelay } from '../core/jitter.js';
import { stemOf } from './stem.js';

const DEFAULTS = {
  enabled: true,
  // 6 小时一轮：源站配置变化通常以天为单位，比这更勤只会白耗流量
  intervalMin: 360,
  // 连败即关闭。关掉就只报数不动源（换网络排障时用得上）
  autoDisable: true,
  // 连续失败几次才停用。3 次 ≈ 至少跨一两轮巡检，能滤掉偶发抖动与临时 503
  threshold: 3,
  // 站点级失效且整站已无可用入口时删源。删是不可逆操作，所以默认要两轮证据
  autoRemove: true,
  removeAfter: 2,
  // 站点下至少有几条源才按「整站失效」删。单源站的「整站」等于那条源本身，
  // 删它跟「一条源连败两轮就删」没区别——那是停用线该管的事，别抢。
  // 实测教训：park 下线后 52 个单源站被整站判死一次性删光，而它们只是当时 503。
  removeMinSites: 2,
  concurrency: 6,
  keyword: '测试',
  deep: false,
  // 定时巡检的随机抖动比例：多实例/多用户同时部署时，别在同一秒一起打上游
  jitterPct: 0.1,
  // 永不停用/永不删除的源（手动留着的、暂时挂但还得用的）。id 列表
  keep: [],
  // 同一域名下这么多源一起失败，就不再算「单源坏了」，见 clusterOfFailures
  clusterMin: 3,
  // 影视参数级自愈未单独实现：V0.5 删除了引用不存在模块的死分支；
  // V2 按《修源 v1 适用面》只做 Legado 规则级与 Catvod 宿主级（参数级 0/31，见 KNOWN-GAPS）。
};

/**
 * 给固定周期加对称随机抖动：pct=0.1 时结果落在 0.9x～1.1x。
 * 实现在 core/jitter.js，巡检与仓库同步共用。
 */

/**
 * 巡检分板块串行，顺序按「源多、坏得多」排前面，让报告尽早有结论。
 * 注意这里用的是**板块**名，不是引擎名：引擎到板块的映射在 registry 的
 * BOARD_BY_ENGINE，写引擎名会过滤出 0 条源、一轮巡检什么都不做。
 */
// music 也要进巡检：音源同样是「上游一改就废」的东西（作者弃更、平台换签名），
// 不查就永远不知道自己收藏的音源已经出不了链。
// iptv 也在里面：直播源同样是「上游地址 + 定期拉取」，没有人管它的话，
// 一个订阅地址 404 了界面上只是少几台台，看不出是它坏了，也没人知道该删。
const BOARDS = ['legado', 'tvbox', 'music', 'iptv'];

// IPTV 拉订阅失败的「不是源坏」那一档：与音源同一套口径，网络抖动不累计连败
const IPTV_NET_FAIL = /fetch failed|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|aborted|50[234]|网络|超时/i;

export class Patrol {
  /**
   * @param {object} deps
   * @param {object} deps.rootCtx   { registry, gateway, logger, config } —— runRecheck 需要的运行期上下文
   * @param {object} [deps.conf]    config/sources.json 里的 patrol 段
   * @param {Function} [deps.recheck] 测试注入用，默认走 health.runRecheck
   */
  constructor({ configDir = 'config', rootCtx, conf = {}, recheck = runRecheck } = {}) {
    this.file = path.join(configDir, '..', '.runtime', 'patrol.json');
    // 删源是不可逆动作，所以每条被删源的完整配置都追加归档一份。
    // 只在 state.removed 里留瘦身摘要（最多 50 条、不含规则）根本没法找回。
    this.archive = path.join(configDir, '..', 'data', 'backup', 'removed-sources.jsonl');
    // 删音源时要把脚本文件一起清掉，得知道工程根在哪（configDir 的上一级）
    this.configDir = configDir;
    this.rootCtx = rootCtx;
    this.recheck = recheck;
    this.logger = rootCtx?.logger || null;
    this.conf = { ...DEFAULTS, ...pickConf(conf) };
    this.state = {
      running: false,
      lastRunAt: 0,
      lastMs: 0,
      summary: null,
      // 当前批次进度。只在内存里，不落盘：进程重启后 old progress 没有意义。
      progress: null,
      boards: {},
      // id → 连续失败次数。成功一次就清零，连续达到 threshold 才动它
      streak: {},
      // 被巡检关掉的源。下一轮优先复检，通过就自动开回来
      disabledByPatrol: [],
      // 上一轮复检通过、刚开回来的源（只用于展示，不参与判定）
      revived: [],
      // 主机名 → 连续几轮判定「整站没救」。达到 removeAfter 才删
      siteStreak: {},
      // 删掉的源留个凭据：用户要知道「我那条源去哪了」
      removed: [],
      // 每轮小结，最多留 40 轮：趋势看得见，文件也不会一直长
      history: [],
      // 本轮「疑似站点/网络问题」的分组
      clusters: [],
      // 上一轮真实判失败（dead/empty，不含 timeout 这类无证据超时）的源 id。
      // 用于批量失效告警的「新增」口径：持续失败的源不每轮重复告警。
      lastFailedIds: []
    };
    this.timer = null;
    // 定时器代号：stop/start 时递增，用来阻止「停止后旧回调还续排」。
    this.generation = 0;
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      if (raw && typeof raw === 'object') {
        // 只认自己写的字段，配置文件里的 interval 之类仍以 conf 为准
        if (raw.streak && typeof raw.streak === 'object') this.state.streak = raw.streak;
        if (Number.isFinite(raw.lastRunAt)) this.state.lastRunAt = raw.lastRunAt;
        if (Number.isFinite(raw.lastMs)) this.state.lastMs = raw.lastMs;
        if (raw.summary) this.state.summary = raw.summary;
        // 只留当前板块：改动板块划分后（比如某类源换了归属板块），旧文件里的键
        // 会让状态页显示一个永远不会再更新的「0 条」格子
        if (raw.boards) {
          const keep = {};
          for (const b of BOARDS) if (raw.boards[b]) keep[b] = raw.boards[b];
          this.state.boards = keep;
        }
        if (Array.isArray(raw.disabledByPatrol)) this.state.disabledByPatrol = raw.disabledByPatrol;
        if (Array.isArray(raw.revived)) this.state.revived = raw.revived;
        if (raw.siteStreak && typeof raw.siteStreak === 'object') this.state.siteStreak = raw.siteStreak;
        if (Array.isArray(raw.removed)) this.state.removed = raw.removed.slice(-50);
        if (Array.isArray(raw.history)) this.state.history = raw.history.slice(-40);
        // keep 是用户点出来的，和 streak 一样属于运行期状态：配置里写的算初始值，
        // 点过的也要留着。以前只存不读，重启后「受保护」全丢，界面上又变回「连续失败 N」
        if (Array.isArray(raw.conf?.keep)) {
          this.conf.keep = [...new Set([...(this.conf.keep || []), ...raw.conf.keep.filter(Boolean)])];
        }
        if (Array.isArray(raw.clusters)) this.state.clusters = raw.clusters;
        if (Array.isArray(raw.lastFailedIds)) {
          // 不能截断：新增失效是逐 id 的集合差，基线必须覆盖本轮全部真实失败。
          // 旧实现 slice(-500) 在源数超过 500 且大面积失败时会丢掉最早的 id，
          // 下一轮这些仍失败的源被误判为「新增」，冷却过期后可能重复告警（V56）。
          this.state.lastFailedIds = raw.lastFailedIds
            .filter((id) => typeof id === 'string');
        }
      }
    } catch {
      /* 没跑过就是空的 */
    }
    this.reconcile();
    this.state.progress = null;
    return this;
  }

  /**
   * 开机对账：把「enabled=false 且是巡检关的」源重新认回 disabledByPatrol。
   *
   * 光靠 .runtime/patrol.json 里那个数组是不可靠的——它会被手动清、被旧版本覆盖、
   * 被配置文件改写。一丢，那些源就既不进优先复检、也不会被复活，永远关着，
   * 而界面上只显示一句「已停用」，没人知道是谁关的。真源以每条源自己身上的
   * disabledBy 为准，这里只是把它同步回内存。
   */
  reconcile() {
    const known = new Set(this.state.disabledByPatrol || []);
    const reg = this.rootCtx?.registry;
    if (reg?.list) {
      for (const e of reg.list()) {
        if (isPatrolDisabled(e)) known.add(e.id);
      }
    }
    const m = this.rootCtx?.iptv;
    if (m?.listSources) {
      for (const s of m.listSources()) {
        if (isPatrolDisabled(s)) known.add(s.id);
      }
    }
    const next = [...known];
    if (next.length !== (this.state.disabledByPatrol || []).length) {
      this.logger?.info?.('巡检对账：认回被自己停用的源', { count: next.length });
    }
    this.writeDisabledByPatrol(next);
  }

  catSummary() {
    const m = this.rootCtx?.catvod;
    if (!m?.status) return null;
    try {
      const hosts = m.status() || [];
      const sites = m.sitesCache?.list || [];
      // 「没探过」和「探过都不通」必须分开：325 个站点直接报 alive 0
      // 等于告诉用户「猫源全死了」，而事实是一条都还没探
      const probedList = sites.filter((x) => x && typeof x.alive === 'boolean');
      const alive = probedList.filter((x) => x.alive).length;
      return {
        hosts: hosts.length,
        running: hosts.filter((h) => h && (h.running || h.alive)).length,
        sites: sites.length,
        probed: probedList.length,
        alive: probedList.length ? alive : null,
        note: '猫源不参与自动停用：探活要起子进程，走「猫源 → 深度探活」手动触发'
      };
    } catch {
      return null;
    }
  }

  /** 给每个板块补一个「现在有多少条」，快照与现况分开看。 */
  withBoardCounts(boards = {}) {
    const out = {};
    for (const [b, v] of Object.entries(boards || {})) {
      let now = 0;
      try {
        now = b === 'iptv'
          ? (this.rootCtx?.iptv?.listSources?.() || []).length
          : this.rootCtx?.registry?.list?.({ board: b })?.length || 0;
      } catch {
        now = 0;
      }
      out[b] = { ...v, now };
    }
    return out;
  }

  /** 统一取一条源（registry 与 iptv 两套库），只暴露巡检用得到的字段。 */
  entryOf(id) {
    const e = this.rootCtx?.registry?.get?.(id);
    if (e) return { id: e.id, name: e.name, engine: e.engine, enabled: e.enabled !== false };
    const s = this.rootCtx?.iptv?.listSources?.().find((x) => x?.id === id);
    if (s) return { id: s.id, name: s.name, engine: 'iptv', enabled: s.enabled !== false };
    return null;
  }

  /** 停用/启用一条源，两套库各走各的写入口，但都记 by='patrol'。 */
  async setSourceEnabled(id, enabled) {
    const reg = this.rootCtx?.registry;
    if (reg?.get?.(id)) {
      reg.setEnabled(id, enabled, { by: 'patrol', reason: enabled ? '' : 'patrol', clearQuarantine: enabled });
      this.rootCtx?.gateway?.invalidate?.(id);
      return true;
    }
    const m = this.rootCtx?.iptv;
    if (m?.listSources?.().some((x) => x?.id === id)) {
      await m.setEnabled(id, enabled, { by: 'patrol' });
      return true;
    }
    return false;
  }

  /** 只读入口：其它模块要知道“谁被巡检关了”，读这里，不要碰 state。 */
  listDisabledByPatrol() {
    return [...(this.state.disabledByPatrol || [])];
  }

  isDisabledByPatrol(id) {
    return (this.state.disabledByPatrol || []).includes(String(id || '').trim());
  }

  /**
   * disabledByPatrol 的唯一写入口。
   * 去重、去空、保持原顺序；外部启用只能调 clearDisabledByPatrol*，
   * 这样“源已经开了但名单还挂着”的状态不可能再出现。
   */
  writeDisabledByPatrol(ids = []) {
    const next = [];
    const seen = new Set();
    for (const raw of ids) {
      const id = String(raw || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      next.push(id);
    }
    this.state.disabledByPatrol = next;
    return next;
  }

  markDisabledByPatrol(id) {
    const key = String(id || '').trim();
    if (!key) return this.listDisabledByPatrol();
    if (!this.isDisabledByPatrol(key)) this.state.disabledByPatrol.push(key);
    return this.listDisabledByPatrol();
  }

  async clearDisabledByPatrol(id) {
    return this.clearDisabledByPatrolMany([id]);
  }

  /** 批量清名单，只写一次盘：池子一次启用 100 条时不要 100 次落盘。 */
  async clearDisabledByPatrolMany(ids = []) {
    const drop = new Set((Array.isArray(ids) ? ids : [ids]).map((x) => String(x || '').trim()).filter(Boolean));
    if (!drop.size) return this.listDisabledByPatrol();
    const before = this.listDisabledByPatrol();
    const next = before.filter((id) => !drop.has(id));
    for (const id of drop) delete this.state.streak[id];
    if (next.length !== before.length) {
      this.writeDisabledByPatrol(next);
      await this.save();
    }
    return this.listDisabledByPatrol();
  }

  async save() {
    try {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify({ ...this.state, conf: this.conf }, null, 2));
      await fs.promises.rename(tmp, this.file);
    } catch (err) {
      this.logger?.warn?.('巡检状态写不出去', { err: err?.message || String(err) });
    }
  }

  /** 定时开跑。启用了才起定时器；关掉时顺手清掉。 */
  start(intervalMin) {
    const min = Number(intervalMin || this.conf.intervalMin) || DEFAULTS.intervalMin;
    this.conf.intervalMin = min;
    this.stop();
    if (!this.conf.enabled) return this;
    this.#scheduleNext(min, this.generation);
    return this;
  }

  /**
   * 递归定时而不是 setInterval：每轮都能重新抽抖动，且上一轮跑完再排下一轮，
   * 不会出现「上一轮还没跑完，下一轮又在同一秒叠上来」。
   */
  #scheduleNext(min, generation = this.generation) {
    if (generation !== this.generation) return;
    const base = Math.max(60_000, min * 60_000);
    const delay = jitterDelay(base, this.conf.jitterPct);
    this.state.nextRunAt = Date.now() + delay;
    const timer = setTimeout(async () => {
      if (this.timer !== timer || generation !== this.generation) return;
      this.timer = null;
      try {
        await this.runOnce();
      } catch (err) {
        this.logger?.warn?.('定时巡检失败', { err: err?.message || String(err) });
      } finally {
        // 运行期间用户可能 stop() 或关掉 enabled；只有同一代且仍启用才续排。
        if (generation === this.generation && this.conf.enabled) this.#scheduleNext(min, generation);
      }
    }, delay);
    timer.unref?.();
    this.timer = timer;
  }

  stop() {
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.state.nextRunAt = null;
    return this;
  }

  setConf(patch = {}) {
    const next = pickConf(patch);
    Object.assign(this.conf, next);
    if ('enabled' in next || 'intervalMin' in next) this.start();
    this.save();
    return this.conf;
  }

  /** 单个源加/取消「永不停用」。配置里一次性改也行，但这个更贴近用户操作。 */
  async setKeep(id, on = true) {
    const key = String(id || '').trim();
    if (!key) return this.conf.keep;
    const set = new Set(this.conf.keep);
    if (on) set.add(key);
    else set.delete(key);
    this.conf.keep = [...set];
    // 必须等落盘：不等的话「刚加完保护就重启」会丢，测试里也会读到空文件
    await this.save();
    return this.conf.keep;
  }

  status() {
    const entries = this.rootCtx?.registry?.list?.() || [];
    const seen = new Set(entries.map((e) => e.id));
    // 源被删了，连续失败计数别一直留着
    for (const id of Object.keys(this.state.streak)) if (!seen.has(id)) delete this.state.streak[id];
    this.writeDisabledByPatrol(this.listDisabledByPatrol().filter((id) => seen.has(id)));
    // 主机级连败计数同理：模块下线或整站源被清空后，键别一直留着占位
    const hosts = new Set(entries.map((e) => hostOf(e)).filter(Boolean));
    for (const host of Object.keys(this.state.siteStreak)) if (!hosts.has(host)) delete this.state.siteStreak[host];
    // 只暴露「够格停用」的那几条，但总数要给真的——以前前端拿 slice(0,30) 的长度当总数，
    // 111 条会显示成「30 个源在连续失败计数中」，等于报了个假数
    // 只统计「还开着、正在攒失败」的源：已经停用的不该再算「在连续失败计数中」——
    // 否则界面上会出现「已停用 1」+「2 个源在计数中」，而那 2 个里就有它自己
    const pend = Object.entries(this.state.streak)
      .filter(([id, n]) => n > 0 && this.entryOf(id)?.enabled !== false)
      .sort((a, b) => b[1] - a[1]);
    const sites = Object.entries(this.state.siteStreak)
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([host, n]) => ({ host, rounds: n }));
    return {
      ...this.conf,
      running: this.state.running,
      progress: this.state.progress,
      lastRunAt: this.state.lastRunAt,
      lastMs: this.state.lastMs,
      summary: this.state.summary,
      // now = 这个板块现在库里有多少条，和上轮快照（total）分开给：
      // 导了 11 条新源之后，快照还是上一轮的数，用户对不上就会以为统计是假的
      boards: this.withBoardCounts(this.state.boards),
      pendingTotal: pend.length,
      keep: this.conf.keep,
      history: this.state.history,
      clusters: this.state.clusters,
      sites,
      removed: this.state.removed.slice(-30),
      revived: this.state.revived,
      pending: pend.slice(0, 30).map(([id, n]) => ({
        id,
        streak: n,
        name: this.rootCtx?.registry?.get?.(id)?.name || ''
      })),
      disabledByPatrol: this.state.disabledByPatrol,
      // 猫源只报数、不处置：它们是一个个子进程 + 站点，探活要起进程、几分钟一轮，
      // 硬塞进巡检会把一轮从几分钟拉到十几分钟。自动停用更是不能做——猫源关了
      // 就等于那条线路彻底没有入口，得先有人验证过。所以这里只让管理台有口径，
      // 真要探走「猫源 → 深度探活」（/api/v1/cat/deep-probe）
      cat: this.catSummary(),
      // 下次自动巡检的时间点。只写「每 360 分钟一轮」的话，用户没法判断
      // 「现在点一次」会不会和定时器撞上
      nextRunAt: this.state.nextRunAt || null,
      timer: Boolean(this.timer)
    };
  }

  /**
   * 跑一轮。board 只给一个就只跑那一块；不给就按 BOARDS 串行跑完。
   * deep 会额外查翻页/搜索/详情/正文，慢很多，定时任务默认不开。
   */
  async runOnce({ board = '', deep = this.conf.deep, concurrency = this.conf.concurrency, keyword = this.conf.keyword, dryRun = false } = {}) {
    if (this.state.running) return { reused: true, ...this.status() };
    this.state.running = true;
    const t0 = Date.now();
    // 进度条不追求精确到每条，只要让人看见「现在在跑哪一块、走到哪了」。
    // 真正的每条计数由 runRecheck 的 onProgress 回填，iptv 是整表拉取，按批记。
    this.state.progress = {
      running: true,
      phase: 'prepare',
      label: '准备巡检',
      total: 0,
      done: 0,
      startedAt: t0
    };
    const boards = board ? [board] : BOARDS.slice();
    const opts = {
      deep: Boolean(deep),
      concurrency: Math.max(1, Math.min(12, Number(concurrency) || 6)),
      keyword: String(keyword || '测试')
    };
    const summary = { total: 0, ok: 0, dead: 0, boards: {}, revived: 0, removed: 0, dryRun: dryRun === true };
    // 上一轮失败集合：本轮仍失败的老源不算「新增失效」，避免持续故障每轮重复告警。
    const priorFailed = new Set(this.state.lastFailedIds || []);
    const preview = dryRun === true;
    const round = []; // 本轮所有行，站点级判定要用
    const done = new Set(); // 已经查过的 id，板块那批别再打一遍
    try {
      // ① 优先复检被自己关掉的源：通过就立刻开回来，不等下一轮
      const prio = await this.priorityPass({ ...opts, dryRun: preview });
      prio.ids.forEach((id) => done.add(id));
      round.push(...prio.rows);
      if (prio.ids.length) summary.priority = { total: prio.ids.length, ok: prio.ok, dead: prio.dead, revived: prio.revived.length };
      // 优先批必须并入顶层 total/ok/dead：板块批用 exclude 跳过了这些源，
      // 只累加板块会让分母偏小（120 源 + 优先 30 时顶层只有 90），
      // 批量失效告警阈值 max(5, ceil(total*10%)) 于是被算小（实测 12 → 9），
      // 同时也让「巡检了 N 条」的对外数字和真实探活条数不一致。
      summary.priorityTotal = prio.ids.length;
      summary.total += prio.ids.length;
      summary.ok += prio.ok;
      summary.dead += prio.dead;

      // ② 板块全量。排除上一步已查的，避免同站一轮被打两次
      for (const b of boards) {
        // 进度标签用用户能看懂的板块名；engine 名（legado/tvbox）在界面上太生。
        const boardLabel = { legado: '阅读源', tvbox: '影视源', music: '音源', iptv: '直播源' }[b] || b;
        this.state.progress = {
          running: true,
          phase: b,
          label: boardLabel,
          total: 0,
          done: 0,
          startedAt: t0
        };
        // 音源探活是「下载脚本 + 初始化 + 搜索 + 换地址 + 拉字节」，一条顶采集站的五条请求。
        // 并发照 6 打，上游一律限流，探出来全是 fetch failed——那不是源坏，是我们自己打太狠
        const conc = b === 'music' ? Math.min(opts.concurrency, 2) : opts.concurrency;
        // iptv 不按条数并发：一条源就是一次整表拉取，串行拉既省流量也不会被上游当抓取
        // exclude 同样要传：优先复检已经拉过的直播源不能在板块批里再拉一次，
        // 否则 summary.total 和 dead 都会重复计，批量失效告警的分母就虚高。
        const res = b === 'iptv'
          ? await this.recheckIptv({
            ids: (this.rootCtx?.iptv?.listSources?.() || []).filter((x) => x?.enabled !== false).map((x) => x.id),
            exclude: [...done]
          })
          : await this.recheck(this.rootCtx, {
            board: b,
            ...opts,
            concurrency: conc,
            exclude: [...done],
            onProgress: (p) => {
              if (!this.state.progress) return;
              this.state.progress.done = Number(p.done) || 0;
              this.state.progress.total = Number(p.total) || 0;
            }
          });
        if (b === 'iptv' && this.state.progress) {
          this.state.progress.total = Number(res.total) || 0;
          this.state.progress.done = Number(res.total) || 0;
        }
        summary.total += res.total || 0;
        summary.ok += res.ok || 0;
        summary.dead += res.dead || 0;
        summary.boards[b] = { total: res.total || 0, ok: res.ok || 0, dead: res.dead || 0 };
        this.state.boards[b] = { ...summary.boards[b], at: Date.now() };
        // done 里是本轮优先复检过的源：路径上已经排除，这里再挡一次。
        // 少这一道，同一源一轮会被记两次失败，3 次阈值等于 1.5 轮就到了
        const rows = (res.rows || []).filter((r) => !r || !r.id || !done.has(r.id));
        const clusters = clusterOfFailures(rows, this.rootCtx, this.conf.clusterMin);
        if (clusters.length) this.state.clusters = clusters;
        summary.clusters = (summary.clusters || []).concat(clusters);
        // 整站级别的失败不记到单源头上：一个 CDN 挂了不该让下面二十个源各自攒到阈值
        const held = new Set();
        for (const c of clusters) for (const id of c.ids) held.add(id);
        this.accumulate(rows, held);
        round.push(...rows);
        // 一批跑完先落一次盘：中途进程被杀也不至于整轮白跑
        await this.save();
      }

      summary.disabled = await this.applyAutoDisable(preview);
      summary.revived = prio.revived.length;
      // ③ 整站没救的收掉。放在停用之后：这一步只看「已经关掉且复检仍全挂」的站
      //    音源没有「站点」这个概念（一条脚本就是一个源），走下面那条单独的线
      summary.removedList = preview ? [] : [...this.sweepDeadSites(round), ...this.sweepDeadMusic(round)];
      summary.removed = summary.removedList.length;
      // ④ 分类跟着刷：采集站的分类表长期「前几个大类是空壳」，
      // 不扫的话壳子里点「电视剧」永远是空白页。只在有源过期/没扫过时才动，且限量。
      summary.classScan = preview ? 0 : this.refreshClasses();

      // ⑤ 批量失效告警：只统计本轮真实判失败（dead/empty；timeout 是「没证据」，
      // 与 accumulate 的口径一致）且上一轮不在失败集合里的源。试跑（dryRun）不发、不更新基线。
      if (!preview) {
        const failedRows = round.filter(
          (r) => r && r.id && r.ok === false && r.status !== 'timeout'
        );
        const newFailed = failedRows.filter((r) => !priorFailed.has(r.id));
        // 基线=本轮全部非超时失败；不做条数截断（理由见 load()），
        // 否则超过 500 个同时失败时最早的 id 会丢失，下一轮被误判为新增。
        this.state.lastFailedIds = failedRows.map((r) => r.id);
        const threshold = typeof this.rootCtx?.alerts?.batchDeadThreshold === 'function'
          ? this.rootCtx.alerts.batchDeadThreshold(summary.total)
          : Math.max(5, Math.ceil((summary.total || 0) * 0.1));
        summary.batchInvalid = {
          total: summary.total,
          failed: failedRows.length,
          newCount: newFailed.length,
          threshold,
          samples: newFailed.slice(0, 5).map((r) => ({
            id: r.id,
            name: r.name || this.entryOf(r.id)?.name || r.id
          }))
        };
        if (newFailed.length) {
          const alerts = this.rootCtx?.alerts;
          if (alerts?.notifyBatchDead) {
            // 告警是旁路动作：webhook 慢/失败都不能拖垮巡检收尾。
            Promise.resolve(alerts.notifyBatchDead({
              count: newFailed.length,
              total: summary.total,
              board: boards.join(','),
              samples: summary.batchInvalid.samples
            })).catch((err) => {
              this.logger?.warn?.('批量失效告警发送失败', { err: err?.message || String(err) });
            });
          }
        }
      }
    } finally {
      this.state.running = false;
      this.state.lastRunAt = Date.now();
      this.state.lastMs = Date.now() - t0;
      // 完成态保留下来给前端收尾（100%），下一次 start 会覆盖。
      this.state.progress = {
        running: false,
        phase: 'done',
        label: '巡检完成',
        total: summary.total,
        done: summary.total,
        startedAt: t0,
        finishedAt: Date.now(),
        ok: summary.ok,
        dead: summary.dead
      };
      // 手动跑一次也顺延下次自动巡检：刚查完就没必要十分钟后再全量打一遍上游
      this.state.nextRunAt = this.timer
        ? Date.now() + (Number(this.conf.intervalMin) || DEFAULTS.intervalMin) * 60_000
        : null;
      this.state.summary = summary;
      this.state.history = [
        ...this.state.history,
        {
          at: this.state.lastRunAt,
          total: summary.total,
          ok: summary.ok,
          dead: summary.dead,
          revived: summary.revived || 0,
          removed: summary.removed || 0
        }
      ].slice(-40);
      await this.save();
    }
    this.logger?.info?.('巡检完成', {
      total: summary.total,
      ok: summary.ok,
      dead: summary.dead,
      disabled: (summary.disabled || []).length,
      revived: summary.revived,
      removed: summary.removed
    });
    return summary;
  }

  /**
   * 上一轮被巡检关掉的源，单独先跑一遍。这是「下次体检优先体检」的落点：
   * 它们本来排在全量批次里，一轮下来要几分钟才轮到，关上之后又没人再问。
   * 通过的当场开回来并清计数；失败的照常加一，交给 sweepDeadSites 判站点死。
   */
  /**
   * 直播源批次：IPTV 订阅不在 registry 里，版本库、体检、巡检各有一套实现，
   * 所以这里单独给它们一条批次，而不是硬塞进 registry 做假条目。
   * 判据和别的板块一致：拉得到且真拿到频道 = 活；拉不到分「网络没通」（不累计）
   * 和「上游给了空表 / 404 / 反复失败」（累计，达阈值停用）。
   */
  async recheckIptv({ ids = null, exclude = null } = {}) {
    const m = this.rootCtx?.iptv;
    if (!m?.listSources || !m?.refresh) return { total: 0, ok: 0, dead: 0, rows: [] };
    const want = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    const skip = Array.isArray(exclude) && exclude.length ? new Set(exclude.map(String)) : null;
    const srcs = (m.listSources() || []).filter(
      (s) => s && (s.enabled !== false || want?.has(s.id)) && (!want || want.has(s.id)) && !skip?.has(String(s.id))
    );
    const rows = [];
    for (const s of srcs) {
      const t0 = Date.now();
      try {
        const r = await m.refresh(s.id);
        const lines = Number(r?.lines ?? r?.channels ?? 0) || 0;
        rows.push({
          id: s.id,
          name: s.name,
          engine: 'iptv',
          ms: Date.now() - t0,
          ok: lines > 0,
          // empty = 拉到了但一个频道都没有。这不是「能用只是搜不到」，
          // 直播源没有频道就是空的，和 dead 一样处置
          status: lines > 0 ? 'alive' : 'empty',
          detail: lines > 0 ? `${lines} 个频道` : '上游返回空表'
        });
      } catch (err) {
        const msg = String(err?.message || err);
        rows.push({
          id: s.id,
          name: s.name,
          engine: 'iptv',
          ms: Date.now() - t0,
          ok: false,
          status: IPTV_NET_FAIL.test(msg) ? 'timeout' : 'dead',
          error: msg
        });
      }
    }
    return { total: rows.length, ok: rows.filter((r) => r.ok).length, dead: rows.filter((r) => !r.ok).length, rows };
  }

  async priorityPass(opts = {}) {
    const dryRun = opts.dryRun === true;
    const ids = this.listDisabledByPatrol().filter((id) => this.entryOf(id));
    this.writeDisabledByPatrol(ids);
    if (!ids.length) {
      this.state.revived = [];
      return { ids: [], rows: [], ok: 0, dead: 0, revived: [] };
    }
    // 两套库分开跑：registry 的源走 probe，直播源走拉订阅
    const regIds = ids.filter((id) => this.rootCtx?.registry?.get?.(id));
    const tvIds = ids.filter((id) => !this.rootCtx?.registry?.get?.(id));
    const rows = [];
    this.state.progress = {
      running: true,
      phase: 'priority',
      label: '优先复检',
      total: ids.length,
      done: 0,
      startedAt: Date.now()
    };
    if (regIds.length) {
      rows.push(...((await this.recheck(this.rootCtx, {
        ids: regIds,
        ...opts,
        onProgress: (p) => {
          if (this.state.progress?.phase !== 'priority') return;
          this.state.progress.done = Number(p.done) || 0;
          this.state.progress.total = ids.length;
        }
      })).rows || []));
    }
    if (tvIds.length) {
      rows.push(...((await this.recheckIptv({ ids: tvIds })).rows || []));
      if (this.state.progress?.phase === 'priority') this.state.progress.done = ids.length;
    }
    const back = new Set(this.listDisabledByPatrol());
    const revived = [];
    for (const r of rows) {
      if (!r || !r.id) continue;
      if (r.ok) {
        const entry = this.entryOf(r.id);
        // dryRun 只给结论：不开源、不动名单、不消连败计数
        if (!dryRun) {
          if (entry && entry.enabled === false) await this.setSourceEnabled(r.id, true);
          back.delete(r.id);
          delete this.state.streak[r.id];
        }
        revived.push({ id: r.id, name: entry?.name || r.name || r.id, status: r.status || '' });
      } else if (!dryRun) {
        this.state.streak[r.id] = (this.state.streak[r.id] || 0) + 1;
      }
    }
    if (!dryRun) this.writeDisabledByPatrol([...back]);
    this.state.revived = revived;
    if (!dryRun && revived.length) {
      this.logger?.info?.('巡检复检通过，已自动重新启用', { count: revived.length });
      await this.save();
    }
    return {
      ids,
      rows,
      ok: rows.filter((r) => r.ok).length,
      dead: rows.filter((r) => r && !r.ok).length,
      revived
    };
  }

  /**
   * 连续失败计数。判据来自 runRecheck 的 ok，这里只做累计。
   * held：本轮被判定为「整站/网络问题」的源，不动它们的计数。
   */
  accumulate(rows, held = new Set()) {
    for (const r of rows) {
      if (!r || !r.id) continue;
      if (r.ok) {
        delete this.state.streak[r.id];
        continue;
      }
      // 超时是「没证据」，不是「坏了」：手机网络、上游限流都会这样。
      // 拿它累计，一轮抖动就能把阈值顶满，三小时后再看源少了一半。
      if (r.status === 'timeout') continue;
      if (held.has(r.id)) continue;
      this.state.streak[r.id] = (this.state.streak[r.id] || 0) + 1;
    }
  }

  /** 达到阈值才停用；没开 autoDisable 就只报数不动源。白名单不碰。 */
  async applyAutoDisable(dryRun = false) {
    if (!this.conf.autoDisable) return [];
    const done = [];
    const threshold = Math.max(1, Number(this.conf.threshold) || DEFAULTS.threshold);
    const keep = new Set(this.conf.keep || []);
    for (const [id, n] of Object.entries(this.state.streak)) {
      if (n < threshold) continue;
      // 白名单：用户明确要留的，巡检不碰
      if (keep.has(id)) continue;
      const entry = this.entryOf(id);
      if (!entry || entry.enabled === false) continue;
      if (!dryRun) {
        await this.setSourceEnabled(id, false);
        this.markDisabledByPatrol(id);
      }
      done.push({ id, name: entry.name, streak: n });
      this.logger?.warn?.('巡检停用源（连续失败达阈值）', { id, name: entry.name, streak: n });
    }
    return done;
  }

  /**
   * 删源前把完整配置追加进归档。一行一个 JSON，读的时候不用整文件解析。
   * 归档失败只记日志、不阻断删除——删源是为了止损，不能因为磁盘满就卡住整轮。
   */
  archiveRemoved(entry, reason) {
    try {
      fs.mkdirSync(path.dirname(this.archive), { recursive: true });
      fs.appendFileSync(this.archive, JSON.stringify({ at: Date.now(), reason, source: entry }) + '\n');
    } catch (err) {
      this.logger?.warn?.('删源归档写入失败', { id: entry?.id, err: err?.message || String(err) });
    }
  }

  /**
   * 分类体检的自动补扫：只补「没扫过」和「过期（默认 14 天）」的影视/漫画源，
   * 每轮最多 15 个——分类扫描一个源要发十几个请求，一轮全扫会把上游打得很明显。
   *
   * 返回本轮排进队列的源数；没有 classScan（未启用/测试环境）返回 0。
   */
  refreshClasses(limit = 15) {
    const cs = this.rootCtx?.classScan;
    const registry = this.rootCtx?.registry;
    if (!cs || cs.scanning || !registry?.list) return 0;
    let status;
    try {
      status = cs.status();
    } catch {
      return 0;
    }
    const known = new Map((status.sources || []).map((s) => [s.id, s]));
    const targets = [];
    for (const e of registry.list({ enabled: true })) {
      if (e.mediaType !== 'video' && e.mediaType !== 'comic') continue;
      const rec = known.get(e.id);
      // 没扫过、或者记录过期，都算待扫
      if (!rec || rec.stale) targets.push(e.id);
      if (targets.length >= limit) break;
    }
    if (!targets.length) return 0;
    cs.scanMany({ ids: targets })
      .then((r) => this.logger?.info?.('巡检补扫分类完成', { ok: r.ok, failed: r.failed }))
      .catch((err) => this.logger?.warn?.('巡检补扫分类失败', { err: err?.message || String(err) }));
    return targets.length;
  }

  /**
   * 站点级失效收尾：一个主机下所有源都已经被关掉、本轮复检也没有任何一条通过，
   * 说明这个站整体没救了（域名废了、站关了、换了域名）。这种源留着只会一直报错，
   * 连续 removeAfter 轮确认后删掉，并在 removed 里留凭据。
   *
   * 「无可替换」= 同一主机下没有任何启用的源。只要还有一条开着，就说明站还在，
   * 那是单条规则的问题，该去修源而不是删源。
   */
  /**
   * 音源版的死源清理。
   *
   * sweepDeadSites 靠「同一个 host 下所有源都挂」来判站点死，而音源没有 host——
   * 一条 js 就是一个源，站点概念不存在，所以那条线对 84 个音源一个字都不会做，
   * 它们挂了只会一直躺在库里，体检结果永远是红的。
   *
   * 这条线的门槛刻意更高（停用阈值 + removeAfter 轮），且先确认「没有同名的可用源」：
   * 删是拿不回来的，删之前得确认库里真没有能顶上的。
   */
  sweepDeadMusic(roundRows = []) {
    const registry = this.rootCtx?.registry;
    if (!this.conf.autoRemove || !registry?.list) return [];
    const rowsById = new Map();
    for (const r of roundRows) if (r && r.id) rowsById.set(r.id, r);
    const keep = new Set(this.conf.keep || []);
    const need =
      (Number(this.conf.threshold) || DEFAULTS.threshold) + (Number(this.conf.removeAfter) || DEFAULTS.removeAfter);
    const all = registry.list().filter((e) => e.engine === ENGINE.LXMUSIC);
    // 「有替身」= 还有一个同名（去版本号后的主干）且开着的音源
    const aliveStems = new Set(
      all.filter((e) => e.enabled !== false).map((e) => stemOf(`${e.name || e.id}.js`))
    );
    const removed = [];
    for (const e of all) {
      if (keep.has(e.id)) continue;
      if (e.enabled !== false) continue; // 还开着的交给停用线
      const row = rowsById.get(e.id);
      // 必须本轮真查过且真失败：没证据不能删
      if (!row || row.ok) continue;
      if (row.status === 'timeout') continue;
      const streak = Number(this.state.streak[e.id]) || 0;
      if (streak < need) continue;
      const stem = stemOf(`${e.name || e.id}.js`);
      if (aliveStems.has(stem)) continue; // 有能用的同款，留着这条不删
      const reason = `音源连续 ${streak} 轮不可用，且没有同款可用源`;
      this.archiveRemoved(e, reason);
      // 脚本文件也一起清：不清的话 data/lx-sources 会攒一堆死脚本，
      // 但只删「没有别的条目在引用」的那份
      const file = typeof e.file === 'string' ? e.file : '';
      const shared = file && all.some((o) => o.id !== e.id && o.file === file);
      registry.remove(e.id);
      if (file && !shared) {
        try {
          fs.rmSync(path.isAbsolute(file) ? file : path.resolve(this.configDir || '.', '..', file), { force: true });
        } catch {
          /* 删不掉就算了，死文件不影响功能 */
        }
      }
      delete this.state.streak[e.id];
      removed.push({ id: e.id, name: e.name, engine: e.engine, at: Date.now(), reason });
    }
    return removed;
  }

  sweepDeadSites(roundRows = []) {
    const registry = this.rootCtx?.registry;
    if (!this.conf.autoRemove || !registry?.list) return [];
    const rowsById = new Map();
    for (const r of roundRows) if (r && r.id) rowsById.set(r.id, r);
    const byHost = new Map();
    for (const e of registry.list()) {
      const host = hostOf(e);
      if (!host) continue;
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(e);
    }
    const need = Math.max(1, Number(this.conf.removeAfter) || DEFAULTS.removeAfter);
    const keep = new Set(this.conf.keep || []);
    const removed = [];
    for (const [host, list] of byHost) {
      // 只要还有一条开着，站就还在：不删，交给停用/修复那条线
      if (list.some((e) => e.enabled !== false)) {
        delete this.state.siteStreak[host];
        continue;
      }
      // 单源站：这一条就是「整站」，删它等于给单源加了个更快的死刑。
      // 这种交给停用线（连败 3 次停用 + 下轮优先复检），源留在库里还能救回来。
      if (list.length < (Number(this.conf.removeMinSites) || DEFAULTS.removeMinSites)) {
        delete this.state.siteStreak[host];
        continue;
      }
      // 必须本轮真查过，否则「没证据」不能删
      const probed = list.filter((e) => rowsById.has(e.id));
      if (!probed.length) continue;
      if (probed.some((e) => rowsById.get(e.id).ok)) {
        delete this.state.siteStreak[host];
        continue;
      }
      // 本轮有源是「超时」而不是「明确失败」：那叫没证据，不能拿来累计删除。
      // 删源不可逆，宁可下一轮再说——15 秒超时在手机网络下很常见
      if (probed.some((e) => rowsById.get(e.id).status === 'timeout')) {
        delete this.state.siteStreak[host];
        continue;
      }
      const n = (this.state.siteStreak[host] || 0) + 1;
      this.state.siteStreak[host] = n;
      if (n < need) continue;
      for (const e of list) {
        if (keep.has(e.id)) continue;
        this.archiveRemoved(e, `站点连续 ${n} 轮无任何可用入口`);
        removed.push({
          id: e.id,
          name: e.name,
          engine: e.engine,
          host,
          url: e.url || '',
          at: Date.now(),
          reason: `站点连续 ${n} 轮无任何可用入口`
        });
        registry.remove(e.id);
        this.rootCtx?.gateway?.invalidate?.(e.id);
        delete this.state.streak[e.id];
        this.writeDisabledByPatrol(this.listDisabledByPatrol().filter((x) => x !== e.id));
      }
      delete this.state.siteStreak[host];
    }
    if (removed.length) {
      this.state.removed = [...this.state.removed, ...removed].slice(-50);
      this.logger?.warn?.('巡检删除失效站点下的源', { count: removed.length, hosts: [...new Set(removed.map((r) => r.host))] });
    }
    return removed;
  }

  /** 批量直接启用：把巡检停用的源一次性启用回来（换网络/挂代理后常用）。 */
  async reviveAll() {
    const back = [];
    for (const id of this.listDisabledByPatrol()) {
      const entry = this.rootCtx?.registry?.get?.(id);
      if (!entry) continue;
      this.rootCtx.registry.setEnabled(id, true, { by: 'patrol', reason: '', clearQuarantine: true });
      back.push({ id, name: entry.name });
      delete this.state.streak[id];
    }
    this.writeDisabledByPatrol([]);
    await this.save();
    return back;
  }

  /** 单源直接启用（列表里点「巡检停用」那个徽标时用）。 */
  async revive(id) {
    const key = String(id || '').trim();
    const entry = this.rootCtx?.registry?.get?.(key);
    if (!entry) return null;
    this.rootCtx.registry.setEnabled(key, true, { by: 'patrol', reason: '', clearQuarantine: true });
    this.rootCtx?.gateway?.invalidate?.(key);
    this.writeDisabledByPatrol(this.listDisabledByPatrol().filter((x) => x !== key));
    delete this.state.streak[key];
    await this.save();
    return { id: key, name: entry.name };
  }
}

/** 只挑认识的键，配置里多写别的不会带进来。 */
function pickConf(src = {}) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (src[k] !== undefined) out[k] = src[k];
  out.intervalMin = Math.max(5, Number(out.intervalMin ?? DEFAULTS.intervalMin) || DEFAULTS.intervalMin);
  out.concurrency = Math.max(1, Math.min(12, Number(out.concurrency ?? DEFAULTS.concurrency) || DEFAULTS.concurrency));
  out.threshold = Math.max(1, Number(out.threshold ?? DEFAULTS.threshold) || DEFAULTS.threshold);
  out.removeAfter = Math.max(1, Number(out.removeAfter ?? DEFAULTS.removeAfter) || DEFAULTS.removeAfter);
  out.removeMinSites = Math.max(1, Number(out.removeMinSites ?? DEFAULTS.removeMinSites) || DEFAULTS.removeMinSites);
  out.jitterPct = Math.max(0, Math.min(0.5, Number(out.jitterPct ?? DEFAULTS.jitterPct) || 0));
  out.enabled = out.enabled ?? DEFAULTS.enabled;
  out.autoDisable = Boolean(out.autoDisable ?? DEFAULTS.autoDisable);
  out.autoRemove = Boolean(out.autoRemove ?? DEFAULTS.autoRemove);
  out.deep = Boolean(out.deep ?? DEFAULTS.deep);
  out.keep = [...new Set((Array.isArray(out.keep) ? out.keep : []).map(String).filter(Boolean))].slice(0, 300);
  out.clusterMin = Math.max(2, Number(out.clusterMin ?? DEFAULTS.clusterMin) || DEFAULTS.clusterMin);
  return out;
}

/**
 * 取源的主机名，用于判断「一批源是不是同一个站在挂」。
 * 顺序按可靠性排：tvbox 的 api 在 entry.url；legado 在 raw.bookSourceUrl；
 * 站点脚本类在 raw.homepage；其余兜底看 raw.api / raw.url。
 */
export function hostOf(entry) {
  if (!entry) return '';
  const raw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
  const candidates = [entry.url, raw.bookSourceUrl, raw.rssSourceUrl, raw.api, raw.homepage, raw.url];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c.trim()) continue;
    try {
      return new URL(c.trim()).hostname.toLowerCase();
    } catch {
      /* 不是 URL（js 片段、相对路径）就跳过 */
    }
  }
  return '';
}

/**
 * 同一域名下失败源达到 clusterMin 个，就当成「站点/网络问题」而不是「这些源都坏了」。
 * 只有这一组里**全部**失败才算：如果同域还有活的，说明站没挂，那就是单源规则的问题。
 */
export function clusterOfFailures(rows, rootCtx, min = 3) {
  const byHost = new Map();
  for (const r of rows) {
    if (!r || !r.id || r.ok) continue;
    const host = hostOf(rootCtx?.registry?.get?.(r.id));
    if (!host) continue;
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(r);
  }
  const out = [];
  for (const [host, list] of byHost) {
    if (list.length < Math.max(2, Number(min) || 3)) continue;
    // 同域另有活源 → 站没挂，这些就是各自的规则问题，交给正常计数
    const hostAll = rows.filter((r) => r && r.id && hostOf(rootCtx?.registry?.get?.(r.id)) === host);
    if (hostAll.some((r) => r.ok)) continue;
    out.push({
      host,
      count: list.length,
      ids: list.map((r) => r.id),
      names: list.map((r) => r.name || r.id).slice(0, 6),
      at: Date.now()
    });
  }
  return out.sort((a, b) => b.count - a.count);
}
