/**
 * Legado 规则里的 @js: 执行器（主线程侧）。
 *
 * 设计要点：
 * - JS 规则在独立 worker 里用 vm 同步执行，符合 Legado（Rhino）同步语义；
 * - 规则里调用 java.ajax() 时，worker 通过 SharedArrayBuffer + Atomics.wait 阻塞，
 *   主线程收到消息后用该源的 HttpClient 发请求并回填，从而实现“同步网络调用”；
 * - 单个 worker 串行处理所有求值，避免并发写共享内存。
 */
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { AppError, ErrorCode } from '../../core/errors.js';
import { refHtml, refText } from './selector.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = path.join(__dirname, 'js-worker.js');

const SAB_SIZE = 2 * 1024 * 1024 + 16;
const HEADER = 16;

let worker = null;
let sab = null;
let ctrl = null;
let data = null;
let seq = 0;
const pending = new Map();
const clients = new Map();
const engines = new Map();
let currentSourceId = null;
let currentClient = null;
let currentEngine = null;

function ensureWorker() {
  if (worker) return worker;
  sab = new SharedArrayBuffer(SAB_SIZE);
  ctrl = new Int32Array(sab, 0, 4);
  data = new Uint8Array(sab, HEADER);
  worker = new Worker(WORKER_FILE, { workerData: { sab } });

  worker.on('message', async (msg) => {
    if (msg.type === 'http') {
      await handleHttpRequest();
      return;
    }
    if (msg.type === 'rule') {
      await handleRuleRequest();
      return;
    }
    if (msg.type === 'result') {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (!msg.ok) {
        p.reject(new AppError(ErrorCode.RULE_ERROR, `JS 规则执行失败：${msg.error}`, 502));
        return;
      }
      // legado 模式会带回 {value, vars}：vars 是 source.setVariable 写下的东西
      const payload = msg.value;
      if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'vars' in payload) {
        if (payload.vars && currentEngine?.mergeVars) currentEngine.mergeVars(payload.vars);
        p.resolve(payload.value);
        return;
      }
      p.resolve(payload);
      return;
    }
    if (msg.type === 'fatal') {
      for (const p of pending.values()) p.reject(new AppError(ErrorCode.RULE_ERROR, `JS worker 异常：${msg.error}`, 502));
      pending.clear();
    }
  });

  worker.on('error', (err) => {
    for (const p of pending.values()) p.reject(new AppError(ErrorCode.RULE_ERROR, `JS worker 崩溃：${err.message}`, 502));
    pending.clear();
    resetWorker();
  });

  worker.on('exit', () => {
    worker = null;
  });

  return worker;
}

function resetWorker() {
  try {
    worker?.terminate();
  } catch {
    /* ignore */
  }
  worker = null;
}

async function handleHttpRequest() {
  const len = Atomics.load(ctrl, 1);
  const raw = Buffer.from(data.subarray(0, len)).toString('utf8');
  let req = {};
  try {
    req = JSON.parse(raw);
  } catch {
    /* ignore */
  }
  let status = 0;
  let body = '';
  try {
    const client = currentClient;
    if (!client) throw new Error('没有可用的 HTTP 客户端');
    const res = await client.request(req.url, {
      method: req.method || 'GET',
      headers: req.headers || {},
      body: req.body,
      timeout: req.timeout || 12_000,
      allowPrivate: true
    });
    status = res.status;
    body = res.text ?? '';
  } catch (err) {
    status = 599;
    body = `ERR:${err.message}`;
  }
  const bytes = Buffer.from(body, 'utf8').subarray(0, SAB_SIZE - HEADER);
  data.set(bytes, 0);
  Atomics.store(ctrl, 1, bytes.length);
  Atomics.store(ctrl, 2, status);
  Atomics.store(ctrl, 0, 2);
  Atomics.notify(ctrl, 0);
}

export function registerHttpClient(sourceId, client) {
  clients.set(sourceId, client);
}

export function registerRuleEngine(sourceId, engine) {
  engines.set(sourceId, engine);
}

/**
 * java.getString()/getElements() 的落地：worker 里同步等待，主线程用同一套规则引擎求值。
 * 这样 JS 规则里的子规则与书源主规则语义完全一致，不用在 worker 里再造一个引擎。
 */
async function handleRuleRequest() {
  const len = Atomics.load(ctrl, 1);
  let req = {};
  try {
    req = JSON.parse(Buffer.from(data.subarray(0, len)).toString('utf8'));
  } catch {
    /* ignore */
  }
  let out = { ok: true, value: '' };
  try {
    const engine = engines.get(req.sourceId) || (engines.size === 1 ? [...engines.values()][0] : null);
    if (!engine) throw new Error('规则引擎未注册');
    if (req.mode === 'list') {
      const refs = await engine.getElements(req.rule, req.html ?? '', req.baseUrl || engine.baseUrl);
      out.value = (refs || []).map((ref) => refText(ref)).filter((x) => x !== '');
    } else if (req.mode === 'elements') {
      const refs = await engine.getElements(req.rule, req.html ?? '', req.baseUrl || engine.baseUrl);
      out.value = (refs || []).map((ref) => refHtml(ref, req.baseUrl || engine.baseUrl));
    } else {
      out.value = await engine.getString(req.rule, req.html ?? '', req.baseUrl || engine.baseUrl);
    }
  } catch (err) {
    out = { ok: false, error: err.message };
  }
  const bytes = Buffer.from(JSON.stringify(out), 'utf8').subarray(0, SAB_SIZE - HEADER);
  data.set(bytes, 0);
  Atomics.store(ctrl, 1, bytes.length);
  Atomics.store(ctrl, 0, 2);
  Atomics.notify(ctrl, 0);
}

/** 在 worker 中同步执行一段 Legado JS 规则。 */
/**
 * 串行队列：currentSourceId/currentClient 是全局的，两个源同时求值会互相串 client/cookie，
 * 聚合搜索 6 并发时真的会遇到。这里把所有 JS 求值排队，和 Legado 的单线程语义一致。
 */
let runChain = Promise.resolve();

export function runJs(options) {
  const task = runChain.then(() => runJsOne(options));
  runChain = task.then(
    () => {},
    () => {}
  );
  return task;
}

async function runJsOne({ code, context = {}, sourceId = 'unknown', client = null, timeout = 8000, mode = 'legado' }) {
  ensureWorker();
  const id = ++seq;
  currentSourceId = sourceId;
  currentClient = client || clients.get(sourceId) || null;
  currentEngine = engines.get(sourceId) || null;
  const payload = { type: 'eval', id, code, context, sourceId, timeout, mode };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resetWorker();
        reject(new AppError(ErrorCode.RULE_ERROR, 'JS 规则执行超时', 504));
      }
    }, timeout + 3000);
    timer.unref?.();
    const done = (fn) => (v) => {
      clearTimeout(timer);
      fn(v);
    };
    pending.set(id, { resolve: done(resolve), reject: done(reject) });
    worker.postMessage(payload);
  });
}

export function closeJsWorker() {
  resetWorker();
}
