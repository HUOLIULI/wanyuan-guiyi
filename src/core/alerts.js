/** 告警：只往用户自己配的 webhook 发，默认关；同类告警有冷却，避免刷屏。 */
export class AlertService {
  constructor({ config = {}, logger = null } = {}) {
    this.config = config || {};
    this.logger = logger;
    this.last = new Map();
  }

  get enabled() {
    return Boolean(this.config.enabled && this.config.webhook);
  }

  status() {
    return {
      enabled: this.enabled,
      webhook: this.config.webhook ? String(this.config.webhook).replace(/\/\/[^/]+\//, '//***/') : '',
      playFailRatio: Number(this.config.playFailRatio) || 0.3,
      minIntervalMinutes: Number(this.config.minIntervalMinutes) || 30
    };
  }

  async notify(type, title, text, data = {}) {
    if (!this.enabled) return { sent: false, reason: 'disabled' };
    const every = Math.max(1, Number(this.config.minIntervalMinutes) || 30) * 60_000;
    const now = Date.now();
    if (now - (this.last.get(type) || 0) < every) return { sent: false, reason: 'cooldown' };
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
      return { sent: res.ok, status: res.status };
    } catch (err) {
      this.logger?.warn?.('告警发送失败', { type, err: err.message });
      return { sent: false, reason: err.message };
    } finally {
      clearTimeout(timer);
    }
  }
}
