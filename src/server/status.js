/**
 * 公开只读状态页：给「服务还活着吗」这类问题一个不暴露 token/源明细的入口。
 * 只显示聚合数字：源池、体检、出口、访问量、最近错误类别；不列源名、不列 URL。
 */
import { loadHealth } from './health.js';

function esc(value = '') {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pct(part, total) {
  return total > 0 ? `${Math.round((part / total) * 100)}%` : '—';
}

export function renderStatus(ctx) {
  const list = ctx.registry?.list?.() || [];
  const enabled = list.filter((s) => s.enabled !== false);
  const modules = ctx.modules?.list?.() || [];
  const access = ctx.accessLog?.stats?.({ limit: 8 }) || { total: 0, byStatus: {}, topRoutes: [] };
  const history = ctx.accessHistory || null;
  const health = ctx.healthCache || null;
  const checked = health?.sources ? Object.values(health.sources) : [];
  const ok = checked.filter((r) => r && r.ok === true).length;
  const bad = checked.filter((r) => r && r.ok === false).length;
  const rows = [
    ['版本', ctx.version || ''],
    ['运行时长', `${Math.max(0, Math.round(process.uptime() / 60))} 分钟`],
    ['源池', `${enabled.length} / ${list.length}`],
    ['模块', `${modules.filter((m) => m.enabled !== false).length} / ${modules.length}`],
    ['体检', checked.length ? `${ok} 正常 / ${bad} 失败（${pct(ok, checked.length)}）` : '暂无快照'],
    ['本次进程访问', String(access.total || 0)],
    ['近 7 天访问', history ? `${history.total} 次 / 失败 ${history.failed}（${history.failRate}%）` : '暂无记录'],
    ['最近失败', Object.entries(access.byStatus || {}).filter(([code]) => Number(code) >= 400).map(([code, n]) => `${code}:${n}`).join(' ') || '无']
  ];
  const top = (access.topRoutes || []).map((r) => `<li><code>${esc(r.path)}</code><span>${esc(r.count)}</span></li>`).join('');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>万源归一 · 状态</title>
<style>
  :root{color-scheme:dark}body{margin:0;background:#0b0f17;color:#d8e2f0;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
  main{max-width:720px;margin:0 auto;padding:32px 20px 56px}h1{font-size:20px;margin:0 0 4px}
  .sub{color:#7d8ca3;margin:0 0 24px}table{width:100%;border-collapse:collapse;background:#111827;border:1px solid #1f2a3a;border-radius:12px;overflow:hidden}
  td{padding:11px 14px;border-top:1px solid #1b2433}tr:first-child td{border-top:0}td:first-child{color:#8fa1b8;width:42%}
  ul{list-style:none;padding:0;margin:18px 0 0;border:1px solid #1f2a3a;border-radius:12px;overflow:hidden;background:#111827}
  li{display:flex;justify-content:space-between;padding:9px 14px;border-top:1px solid #1b2433}li:first-child{border-top:0}
  code{color:#9fd0ff}span{color:#8fa1b8}
</style></head><body><main>
  <h1>万源归一 · 运行状态</h1>
  <p class="sub">公开只读页，不展示源地址与访问凭据。</p>
  <table>${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>
  ${top ? `<ul>${top}</ul>` : ''}
</main></body></html>`;
}

/** 供 status 页复用的体检缓存读取；失败时返回 null，页面不因体检文件损坏而 500。 */
export async function statusHealth(ctx) {
  try {
    ctx.healthCache = await loadHealth(ctx);
    return ctx.healthCache;
  } catch {
    return null;
  }
}
