/**
 * 子进程托管：被合并进来的项目（聚多多、圣人源、弹幕、LX 同步）
 * 不重写它们的引擎，只当一个「模块服务」拉起来、看住、挂在同一个端口后面。
 *
 * 为什么要有这一层，而不是各模块自己 spawn：
 *   - 端口冲突、启动超时、崩溃重启、日志落盘、退出清理这四件事每个服务都要做一遍，
 *     写四份就是四份 bug；这里一份。
 *   - 卸载模块时必须保证「进程真的死了、端口真的放了」，不能留孤儿吃内存。
 *
 * 状态机：missing（目录/依赖不在）→ starting → running → error（连续重启失败）→ stopped
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

import { moduleChildEnv } from '../core/module-env.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 找一个可用端口：从 prefer 开始往上试，最多 30 个，避免和 wanyuan 自己/别的模块打架。 */
export function findFreePort(prefer = 7790, host = '127.0.0.1', tries = 30) {
  return new Promise((resolve, reject) => {
    let i = 0;
    const attempt = () => {
      if (i >= tries) return reject(new Error(`端口 ${prefer} 起 ${tries} 个都被占用`));
      // prefer=0 时每次都用 0（内核随机），不能去试 1/2/3 这些特权端口
      const port = Number(prefer) === 0 ? 0 : Number(prefer) + i;
      i += 1;
      const srv = net.createServer();
      srv.once('error', attempt);
      srv.listen(port, host, () => {
        const actual = srv.address().port;
        srv.close(() => resolve(actual));
      });
    };
    attempt();
  });
}

/** TCP 探活：没有 health 路径的服务（比如纯二进制）用它判断「起来了」。 */
export function probeTcp(port, host = '127.0.0.1', timeout = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/**
 * 托管一个本地服务。一个模块一个实例；同一模块的多个功能共用一个进程（聚多多就是四合一）。
 */
export class Supervisor {
  constructor({
    id,
    cwd,
    entry = '',
    bin = '',
    binPath = '',
    args = [],
    env = {},
    port = 0,
    host = '127.0.0.1',
    healthPath = '',
    shim = '',
    healthTimeout = 2500,
    startMs = 25_000,
    restartLimit = 3,
    logDir = '',
    logger = null
  } = {}) {
    this.id = id;
    this.cwd = cwd;
    this.entry = entry;
    this.bin = bin;
    // Android noexec 目录里原地不可执行时，模块层会复制到 tmp/应用目录，这里用副本启动。
    this.binPath = binPath;
    this.args = args;
    this.env = env;
    this.wantPort = Number(port) || 0;
    this.host = host;
    this.healthPath = healthPath;
    this.shim = String(shim || '');
    this.healthTimeout = healthTimeout;
    this.startMs = startMs;
    this.restartLimit = restartLimit;
    this.logDir = logDir;
    this.logger = logger;

    this.child = null;
    this.port = 0;
    this.status = 'stopped';
    this.error = '';
    this.startedAt = 0;
    this.restarts = 0;
    this.logs = [];
    this.stopping = false;
    this.timer = null;
  }

  get running() {
    return this.status === 'running' && Boolean(this.child);
  }

  url(pathname = '/') {
    return `http://${this.host}:${this.port}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
  }

  #append(line) {
    const text = String(line || '').replace(/\s+$/, '');
    if (!text) return;
    for (const one of text.split('\n')) {
      this.logs.push(one);
      if (this.logs.length > 300) this.logs.shift();
    }
    if (!this.logDir) return;
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      fs.appendFileSync(path.join(this.logDir, `${this.id}.log`), `${new Date().toISOString()} ${text}\n`);
    } catch {
      /* 日志写不出去不能影响服务 */
    }
  }

  /** 依赖/目录预检：不在就返回原因，让模块状态显示「未安装」而不是启动一个空进程。 */
  async preflight() {
    if (!this.cwd) return { ok: false, status: 'missing', reason: '模块没有配置服务目录' };
    if (this.bin) {
      const target = this.binPath || path.resolve(this.cwd, this.bin);
      try {
        await fsp.access(target, fs.constants.X_OK);
      } catch {
        return { ok: false, status: 'missing', reason: `可执行体不存在或没有执行权限：${this.bin}` };
      }
    }
    try {
      const st = await fsp.stat(this.cwd);
      if (!st.isDirectory()) return { ok: false, status: 'missing', reason: `服务目录不是目录：${this.cwd}` };
    } catch {
      return { ok: false, status: 'missing', reason: `服务目录不存在：${this.cwd}` };
    }
    if (this.entry) {
      const file = path.resolve(this.cwd, this.entry);
      try {
        await fsp.access(file);
      } catch {
        return { ok: false, status: 'missing', reason: `入口文件不存在：${this.entry}` };
      }
    }
    return { ok: true };
  }

  /**
   * 启动是幂等的：同一个模块同时被「开机激活」「出口开关」「管理台点一下」三个入口叫，
   * 以前会各起一个进程（后一个还会把前一个当残留杀掉），表现为「服务明明在跑，
   * 模块状态却是 error」。这里合并成一次，后来者等同一个 promise。
   */
  async start() {
    if (this.running) return this.statusInfo();
    if (this.starting) return this.starting;
    this.starting = this.#doStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async #doStart() {
    if (this.running) return this.statusInfo();
    const pre = await this.preflight();
    if (!pre.ok) {
      this.status = pre.status;
      this.error = pre.reason;
      return this.statusInfo();
    }
    // 上一次进程可能是被 kill -9 收走的，pid 文件还在、端口还占着。
    // 不先清掉就会出现「新实例换端口、旧实例还在服务」的鬼故事（弹幕的 5321 就这么炸的）。
    await this.#reclaimStale();
    // wantPort=0 表示「不要固定端口」：listen(0) 让内核挑一个空闲回环端口，
    // 模块之间的差别只体现在 /m/<id> 这条路径上，不再对外占用 7790/7793/7794。
    this.port = await findFreePort(this.wantPort || 0, this.host);
    if (this.wantPort && this.port !== this.wantPort) {
      this.#append(`[supervisor] 端口 ${this.wantPort} 被占用，改用 ${this.port}`);
    }
    const args = this.args.map((a) => String(a).replace(/\{port\}/g, String(this.port)).replace(/\{dataDir\}/g, this.env.DATA_DIR || ''));
    // 三种启动形态：二进制插件直接执行；node 服务用当前 node 解释器；都没有则把 cwd 当命令
    const cmd = this.bin ? (this.binPath || path.resolve(this.cwd, this.bin)) : this.entry ? process.execPath : this.cwd;
    const argv = this.bin ? args : this.entry ? [this.entry, ...args] : args;
    this.status = 'starting';
    this.error = '';
    this.stopping = false;
    this.#append(`[supervisor] 启动 ${cmd} ${argv.join(' ')}（cwd=${this.cwd}）`);

    try {
      this.child = spawn(cmd, argv, {
        cwd: this.cwd,
        env: moduleChildEnv(process.env, {
          // 环境变量里的 {port} 也要替换：弹幕服务只认 DANMU_API_PORT，不吃命令行
          ...Object.fromEntries(Object.entries(this.env || {}).map(([k, v]) => [k, String(v).replace(/\{port\}/g, String(this.port)).replace(/\{dataDir\}/g, String(this.env.DATA_DIR || ''))])),
          PORT: this.port ? String(this.port) : this.env.PORT || '',
          // 分配到的端口单独给 shim 看：即使项目不读 PORT，listen 也会被改到这个口
          WY_APP_PORT: this.port ? String(this.port) : '',
          ...(this.shim
            ? { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${JSON.stringify(this.shim)}`].filter(Boolean).join(' ') }
            : {}),
          // 子服务一律只监听回环：对外只留主服务的 7788，不要再让用户去映射 7790/7793/7794。
          // 各家项目的变量名不统一，常见的三个都喂上；认不认由它自己决定（manifest 里再按项目补）。
          HOST: '127.0.0.1',
          BIND: '127.0.0.1',
          BIND_IP: '127.0.0.1',
          BIND_HOST: '127.0.0.1',
          ...(this.env.HOST ? { HOST: this.env.HOST } : {}),
          NODE_ENV: process.env.NODE_ENV || 'production'
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      this.status = 'error';
      this.error = `启动失败：${err.message}`;
      return this.statusInfo();
    }

    const child = this.child;
    this.#writePid(child.pid);
    child.stdout?.on('data', (buf) => this.#append(buf.toString('utf8')));
    child.stderr?.on('data', (buf) => this.#append(`[err] ${buf.toString('utf8')}`));
    child.once('exit', (code, signal) => this.#onExit(code, signal, child));
    child.once('error', (err) => {
      this.status = 'error';
      this.error = err.message;
      this.#append(`[supervisor] 进程错误：${err.message}`);
    });

    const ok = await this.#waitHealthy(child);
    // 等待期间进程已经退出并排了自动重启：不能再按「本次启动失败」去 stop，
    // 否则会把刚起来的新进程一起杀掉，表现为重启一次就永久 error。
    if (this.child !== child) return this.statusInfo();
    if (ok) {
      this.status = 'running';
      this.error = '';
      this.startedAt = Date.now();
      this.restarts = 0;
      this.#append('[supervisor] 健康检查通过');
    } else if (this.status !== 'error') {
      this.status = 'error';
      this.error = this.error || `启动 ${this.startMs}ms 内没有通过健康检查`;
      this.#append(`[supervisor] ${this.error}`);
      await this.stop({ silent: true });
    }
    return this.statusInfo();
  }

  /** pid 文件路径：每个模块一份，放在它自己的数据目录里。 */
  get pidFile() {
    return path.join(this.logDir, '..', `${this.id}.pid`);
  }

  #writePid(pid) {
    try {
      fs.mkdirSync(path.dirname(this.pidFile), { recursive: true });
      fs.writeFileSync(this.pidFile, String(pid || ''), 'utf8');
    } catch {
      /* pid 文件写不了不影响启动 */
    }
  }

  #readPid() {
    try {
      const pid = Number(fs.readFileSync(this.pidFile, 'utf8').trim());
      return Number.isInteger(pid) && pid > 1 ? pid : 0;
    } catch {
      return 0;
    }
  }

  /**
   * 收尸：pid 文件里那个进程如果还活着，说明是上一次没退干净的自己，直接杀掉。
   * 只认 pid 文件，不做「扫端口杀进程」—— 那会误伤别人的服务。
   */
  async #reclaimStale() {
    const pid = this.#readPid();
    if (!pid) return;
    try {
      process.kill(pid, 0);
    } catch {
      this.#clearPid();
      return;
    }
    // pid 会被系统复用：上次的 1562 可能已经是别的模块（甚至是用户自己的进程）。
    // 杀之前必须确认命令行里确实带着本模块的目录/入口，否则只清 pid 文件不动进程。
    if (!this.#looksLikeMine(pid)) {
      this.#append(`[supervisor] pid ${pid} 已被别的进程复用，跳过清理`);
      this.#clearPid();
      return;
    }
    // 同一个项目目录可以起第二个实例（换端口做兼容测试）。两个实例的 pid 文件
    // 曾经共用一个路径，第二个实例启动时会把第一个实例的模块当成「上次残留」杀掉。
    // 父进程还活着且不是自己 → 这个子进程属于另一个主实例，不能收尸。
    const parent = this.#parentPid(pid);
    if (parent > 1 && parent !== process.pid && this.#alive(parent)) {
      this.#append(`[supervisor] pid ${pid} 属于另一个实例（父进程 ${parent}），保留不动`);
      this.#clearPid();
      return;
    }
    this.#append(`[supervisor] 发现上次残留进程 ${pid}，先清理`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已经没了 */
    }
    this.#clearPid();
    await new Promise((r) => setTimeout(r, 300));
  }

  /** Linux 下读 /proc/<pid>/cmdline 认领进程；其它平台宁可不杀，也不误伤。 */
  #looksLikeMine(pid) {
    if (process.platform !== 'linux') return false;
    try {
      const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (cmd.includes(this.cwd)) return true;
      return Boolean(this.entry && cmd.includes(this.entry));
    } catch {
      return false;
    }
  }

  /** Linux 下读 /proc/<pid>/stat 的 ppid；其它平台返回 0，宁可不清也不误杀。 */
  #parentPid(pid) {
    if (process.platform !== 'linux') return 0;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      if (end < 0) return 0;
      // ) 之后依次是 state、ppid；用空白切，避免进程名里有空格
      const parts = stat.slice(end + 1).trim().split(/\s+/);
      return Number(parts[1]) || 0;
    } catch {
      return 0;
    }
  }

  #alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  #clearPid() {
    try {
      fs.rmSync(this.pidFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  async #waitHealthy(child = this.child) {
    const deadline = Date.now() + this.startMs;
    while (Date.now() < deadline) {
      if (this.child !== child) return false;
      if (this.healthPath) {
        const ok = await this.#httpHealth();
        if (ok) return true;
      } else if (this.port) {
        if (await probeTcp(this.port, this.host)) return true;
      } else {
        // 没有端口也没有 health：只能确认进程还活着
        return true;
      }
      await sleep(350);
    }
    return false;
  }

  async #httpHealth() {
    try {
      const res = await fetch(this.url(this.healthPath), {
        signal: AbortSignal.timeout(this.healthTimeout),
        headers: { 'user-agent': 'wanyuan-supervisor/1.0' },
        redirect: 'manual'
      });
      // 4xx 也算「服务活着」：有的上游对未登录请求回 401/403，进程本身是好的
      return res.status < 500;
    } catch {
      return false;
    }
  }

  #onExit(code, signal, child) {
    if (this.child === child) this.#clearPid();
    if (this.child !== child) return;
    this.child = null;
    this.#append(`[supervisor] 进程退出 code=${code} signal=${signal}`);
    if (this.stopping) {
      this.status = 'stopped';
      return;
    }
    if (this.restarts < this.restartLimit) {
      this.restarts += 1;
      this.status = 'starting';
      this.#append(`[supervisor] 第 ${this.restarts} 次自动重启`);
      this.timer = setTimeout(() => {
        this.start().catch((err) => this.#append(`[supervisor] 重启失败：${err.message}`));
      }, 800 * this.restarts);
      this.timer.unref?.();
      return;
    }
    this.status = 'error';
    this.error = `连续 ${this.restartLimit} 次启动后退出，已停止自动重启`;
  }

  async stop({ silent = false } = {}) {
    this.stopping = true;
    clearTimeout(this.timer);
    const child = this.child;
    if (!child) {
      this.status = 'stopped';
      return this.statusInfo();
    }
    child.kill('SIGTERM');
    const deadline = Date.now() + 4000;
    while (this.child && Date.now() < deadline) await sleep(120);
    if (this.child) {
      this.#append('[supervisor] SIGTERM 超时，强制结束');
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已经退了 */
      }
      const hard = Date.now() + 2000;
      while (this.child && Date.now() < hard) await sleep(100);
    }
    this.child = null;
    this.status = 'stopped';
    if (!silent) this.#append('[supervisor] 已停止');
    return this.statusInfo();
  }

  async restart() {
    await this.stop({ silent: true });
    return this.start();
  }

  statusInfo() {
    // 健康检查晚到一步时，error 里会留着「启动 20s 没通过」的旧话；
    // 只要进程已经在跑，这句话就是误导，直接清掉。
    if (this.status === 'running' && this.error) this.error = '';
    return {
      id: this.id,
      status: this.status,
      running: this.running,
      port: this.port,
      url: this.port ? this.url('/') : '',
      startedAt: this.startedAt,
      restarts: this.restarts,
      error: this.error,
      logs: this.logs.slice(-40)
    };
  }
}

/** 进程退出时兜底清理：wanyuan 被 kill -9 时至少 SIGTERM 过一遍子进程。 */
const live = new Set();
export function trackSupervisor(sup) {
  live.add(sup);
  return sup;
}
export function killAllSupervisors() {
  for (const sup of live) {
    try {
      sup.child?.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  live.clear();
}
process.once('exit', killAllSupervisors);
