/** 告警：只往用户自己配的 webhook 发，默认关；同类告警有冷却，避免刷屏。 */

/** 新增阈值的默认值；config/alerts 段可覆盖，status() 原样暴露给管理台。 */
export const ALERT_DEFAULTS = Object.freeze({
  playFailRatio: 0.3,
  minIntervalMinutes: 30,
  // 同一条订阅连续失败几次才告警（与订阅退避阶梯相互独立：退避管重试节奏，这里管通知）
  subscriptionFailThreshold: 3,
  // 一次巡检/同步里「新增失效」的最少条数；最终阈值 = max(batchDeadMin, 参与数 × batchDeadRatio)
  batchDeadMin: 5,
  batchDeadRatio: 0.1
});

function positiveInt(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

function ratio01(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fallback;
}

export class AlertService {
  constructor({ config = {}, logger = null } = {}) {
    this.config = config || {};
    this.logger = logger;
    this.last = new Map();
    // 最近实际进入发送决策的通知（含冷却/禁用/发送失败），供 GET /api/v1/alerts 观测。
    this.recent = [];
    this.thresholds = {
      subscriptionFailThreshold: positiveInt(
        this.config.subscriptionFailThreshold,
        ALERT_DEFAULTS.subscriptionFailThreshold
      ),
      batchDeadMin: positiveInt(this.config.batchDeadMin, ALERT_DEFAULTS.batchDeadMin),
      batchDeadRatio: ratio01(this.config.batchDeadRatio, ALERT_DEFAULTS.batchDeadRatio)
    };
  }

  get enabled() {
    return Boolean(this.config.enabled && this.config.webhook);
  }

  status() {
    return {
      enabled: this.enabled,
      webhook: this.config.webhook ? String(this.config.webhook).replace(/\/\/[^/]+\//, '//***/') : '',
      playFailRatio: Number(this.config.playFailRatio) || ALERT_DEFAULTS.playFailRatio,
      minIntervalMinutes: Number(this.config.minIntervalMinutes) || ALERT_DEFAULTS.minIntervalMinutes,
      cooldownSeconds:
        Math.max(1, Number(this.config.minIntervalMinutes) || ALERT_DEFAULTS.minIntervalMinutes) * 60,
      // 各告警类型最近一次真正进入发送决策的时间（冷却锚点）。命中冷却时不会刷新，
      // 因为 notify() 在冷却判断之后才 set。只在内存：重启即清空；持久的防重靠巡检
      // 的 lastFailedIds（见 src/patrol/index.js），两者语义不同，不要混用。
      lastAlertAt: Object.fromEntries(
        [...this.last.entries()].map(([type, ms]) => [type, new Date(ms).toISOString()])
      ),
      // 最新在前，最多保留 20 条；只记录真正调用 notify 的决策（阈值未达/4xx 等业务跳过见订阅记录）。
      recent: this.recent.slice(0, 20),
      ...this.thresholds
    };
  }

  /** 记录一次 notify 终态；环形保留最近 30 条，避免长期运行无界增长。 */
  #record(type, title, result) {
    const row = {
      at: new Date().toISOString(),
      type: String(type || ''),
      title: String(title || ''),
      sent: Boolean(result?.sent),
      reason: String(result?.reason || ''),
      status: Number(result?.status) || 0
    };
    this.recent.unshift(row);
    if (this.recent.length > 30) this.recent.length = 30;
    return result;
  }

  /** 批量失效阈值：max(最小条数, 参与数 × 比例)。参与数非法时按 0 处理，结果至少是 min。 */
  batchDeadThreshold(total) {
    const participants = Math.max(0, Math.floor(Number(total) || 0));
    return Math.max(
      this.thresholds.batchDeadMin,
      Math.ceil(participants * this.thresholds.batchDeadRatio)
    );
  }

  shouldAlertBatchDead({ count = 0, total = 0 } = {}) {
    const failed = Math.max(0, Math.floor(Number(count) || 0));
    return failed > 0 && failed >= this.batchDeadThreshold(total);
  }

  /**
   * 出口生成故障分级。
   * - 有错误且是 4xx（参数错误、成人出口未开的 403 闸门等）：这是客户端请求问题，
   *   不是服务端生成故障，不告警；
   * - 其它错误（5xx、网络/序列化/未知异常）：error；
   * - 没报错但产物为 0 条：empty（是否算异常由调用方按业务决定，阈值只做条数判断）。
   */
  exportAlertKind({ error = null, count = 0 } = {}) {
    if (error) {
      const status = Number(error?.status ?? error?.statusCode) || 0;
      if (status >= 400 && status < 500) return null;
      return 'error';
    }
    const n = Number(count);
    if (Number.isFinite(n) && n <= 0) return 'empty';
    return null;
  }

  async notify(type, title, text, data = {}) {
    if (!this.enabled) {
      return this.#record(type, title, { sent: false, reason: 'disabled' });
    }
    const every = Math.max(1, Number(this.config.minIntervalMinutes) || ALERT_DEFAULTS.minIntervalMinutes) * 60_000;
    const now = Date.now();
    if (now - (this.last.get(type) || 0) < every) {
      return this.#record(type, title, { sent: false, reason: 'cooldown' });
    }
    this.last.set(type, now);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(this.config.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type, title, text, data, at: new Date().toISOString() }),
        signal: ctrl.signal
      });
      return this.#record(type, title, { sent: res.ok, status: res.status });
    } catch (err) {
      this.logger?.warn?.('告警发送失败', { type, err: err.message });
      return this.#record(type, title, { sent: false, reason: err.message });
    } finally {
      clearTimeout(timer);
    }
  }

  /** 订阅连续失败。4xx 是地址/权限等客户端问题，不算上游服务故障，不发告警；其余按阈值与冷却处理。 */
  async notifySubscriptionFailure(payload = {}) {
    const {
      id = '',
      name = '',
      failCount = 0,
      nextRetryAt = 0,
      error = '',
      httpStatus = 0,
      at = Date.now()
    } = payload;
    const n = Math.max(0, Math.floor(Number(failCount) || 0));
    const statusCode = Number(httpStatus) || 0;
    if (statusCode >= 400 && statusCode < 500) {
      return {
        sent: false,
        reason: 'client-error',
        httpStatus: statusCode,
        failCount: n,
        threshold: this.thresholds.subscriptionFailThreshold
      };
    }
    if (n < this.thresholds.subscriptionFailThreshold) {
      return { sent: false, reason: 'below-threshold', threshold: this.thresholds.subscriptionFailThreshold, failCount: n };
    }
    const retryText = nextRetryAt
      ? new Date(Number(nextRetryAt)).toISOString()
      : '未知（未安排退避）';
    const title = `订阅连续失败：${name || id || '未命名订阅'}`;
    const text =
      `订阅「${name || id || '未命名'}」已连续失败 ${n} 次，` +
      `下次可重试时间：${retryText}。` +
      (error ? `最近错误：${String(error).slice(0, 200)}` : '');
    return this.notify('subscription.fail', title, text, {
      id,
      name,
      failCount: n,
      nextRetryAt: Number(nextRetryAt) || 0,
      error: String(error || '').slice(0, 300),
      httpStatus: statusCode,
      threshold: this.thresholds.subscriptionFailThreshold,
      at: new Date(at).toISOString()
    });
  }

  /** 一次巡检/同步中新增失效源达到批量阈值。样例最多带 5 个源名。 */
  async notifyBatchDead(payload = {}) {
    const { count = 0, total = 0, samples = [], board = '', at = Date.now() } = payload;
    const n = Math.max(0, Math.floor(Number(count) || 0));
    if (!this.shouldAlertBatchDead({ count: n, total })) {
      return { sent: false, reason: 'below-threshold' };
    }
    const threshold = this.batchDeadThreshold(total);
    const sampleRows = (Array.isArray(samples) ? samples : [])
      .map((s) => (typeof s === 'string' ? { id: '', name: s } : { id: s?.id || '', name: s?.name || s?.id || '' }))
      .filter((s) => s.name)
      .slice(0, 5);
    const names = sampleRows.map((s) => s.name);
    const title = `源批量失效：新增 ${n} 个（阈值 ${threshold}）`;
    const text =
      `本轮${board ? `（${board}）` : ''}巡检/同步新增失效源 ${n} 个，` +
      `参与检查 ${Math.max(0, Math.floor(Number(total) || 0))} 个，阈值 ${threshold}。` +
      (names.length ? `样例：${names.join('、')}` : '');
    return this.notify('sources.batch_dead', title, text, {
      count: n,
      total: Math.max(0, Math.floor(Number(total) || 0)),
      threshold,
      board,
      samples: sampleRows,
      at: new Date(at).toISOString()
    });
  }

  /**
   * T4/TVBox/Legado 等出口构建异常或产出为空。
   * type 按「出口 + 结果」拆开，使纯净/成人或不同格式的冷却互不串扰；
   * 但仍统一走 notify() 的同一套 webhook 冷却。
   */
  async notifyExportFailure(payload = {}) {
    const {
      kind = 't4',
      channel = 'pure',
      error = null,
      count = 0,
      at = Date.now()
    } = payload;
    const outcome = this.exportAlertKind({ error, count });
    if (!outcome) {
      return { sent: false, reason: error ? 'client-error' : 'not-empty' };
    }
    const outlet = String(kind || 'export').toLowerCase();
    const type = `export.${outlet}.${outcome}`;
    const title = `${outlet.toUpperCase()} 出口${outcome === 'empty' ? '产出为空' : '生成失败'}`;
    let text;
    if (outcome === 'error') {
      text = `出口 ${outlet}（${channel}）构建抛出异常：${String(error?.message || error || '未知错误').slice(0, 200)}`;
    } else {
      text = `出口 ${outlet}（${channel}）构建完成但站点/源数量为 0；请检查源启用状态、体检可信过滤、出口闸门与订阅参数。`;
    }
    return this.notify(type, title, text, {
      kind: outlet,
      channel,
      outcome,
      count: Number(count) || 0,
      error: error ? String(error?.message || error).slice(0, 300) : '',
      status: Number(error?.status ?? error?.statusCode) || 0,
      at: new Date(at).toISOString()
    });
  }
}
