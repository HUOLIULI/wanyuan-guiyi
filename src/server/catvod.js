/**
 * 猫源对外出口与管理接口。
 *
 *   GET  /cat/            目录页（实例状态、站点表、可复制地址、一键导入）
 *   GET  /cat/all.json    只含猫源站点的 TVBox/T4 配置
 *   GET  /cat/sites       站点平表（JSON）
 *   GET  /api/v1/cat      实例 + 统计（管理台用）
 *   POST /api/v1/cat/hosts            新增猫源
 *   POST /api/v1/cat/hosts/:id        启停 / 重下 / 刷新
 *   DELETE /api/v1/cat/hosts/:id      删除
 *   POST /api/v1/cat/probe            探活（后台跑，快的排前面）
 *   POST /api/v1/cat/import           把站点导入源库
 */
import { AppError, ErrorCode } from '../core/errors.js';
import { readJsonBody } from './http.js';
import { catEntriesOf } from '../catvod/entries.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function need(ctx) {
  if (!ctx.catvod) throw new AppError(ErrorCode.UNSUPPORTED, '猫源未启用（config.sources.json 里 catvod.enabled=false）', 400);
  return ctx.catvod;
}

export function registerCat(router, ctx) {
  router.get('/api/v1/cat', async () => {
    const m = need(ctx);
    return {
      enabled: true,
      basePort: m.store.state.basePort,
      // rawSites = 这个源自己有多少站点；status() 里的 sites 是去重后归到它名下的数量
      hosts: m.status().map((h) => ({
        ...h,
        sourceHost: h.sourceHost || m.store.host(h.id)?.sourceHost || '',
        firstSourceAt: h.firstSourceAt || m.store.host(h.id)?.firstSourceAt || '',
        trust: m.store.trustSummary(h.id),
        rawSites: (m.sitesCache?.list || []).filter((x) => x.hostId === h.id).length
      })),
      stats: statsOf(m)
    };
  });

  // 信任详情：钉住的 sha256/md5/主机/时间与放行 history（不含 URL 凭据）。
  router.get('/api/v1/cat/hosts/:id/trust', async (req, url, params) => {
    const m = need(ctx);
    const host = m.store.host(params.id);
    if (!host) throw new AppError(ErrorCode.NOT_FOUND, `猫源不存在：${params.id}`, 404);
    return { hostId: params.id, trust: m.store.trustSummary(params.id) };
  });

  // 人工放行摘要变更：reason 必填，旧→新摘要与时间/操作人写入 history。
  router.post('/api/v1/cat/hosts/:id/trust/approve', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need(ctx);
    const id = params.id;
    const host = m.store.host(id);
    if (!host) throw new AppError(ErrorCode.NOT_FOUND, `猫源不存在：${id}`, 404);
    const result = await m.store.approveBundle(id, {
      reason: body.reason,
      by: String(body.by || 'admin').slice(0, 40) || 'admin'
    });
    // 已启用且正在跑的宿主：放行落盘后重启才能加载新执行体；停用源不主动拉起。
    const h = m.host(id);
    let startError = '';
    if (h) {
      await h.stop({ quiet: true });
      h.configCache = { at: 0, data: null };
      h.lastError = '';
      if (host.enabled !== false) {
        try {
          await h.ensure();
        } catch (err) {
          startError = String(err?.message || err).slice(0, 200);
        }
      }
    }
    return {
      ...result,
      started: Boolean(h?.ready),
      startError,
      host: h?.status?.() || null
    };
  });

  router.get('/api/v1/cat/sites', async (req, url) => {
    const m = need(ctx);
    const force = url.searchParams.get('force') === '1';
    const sites = await m.allSites({ force });
    // total 是去重后的可选项数量；raw 是六个 bundle 实际吐出来的条数，差值就是镜像
    return { total: sites.length, raw: m.sitesCache?.list?.length || sites.length, sites };
  });

  router.post('/api/v1/cat/hosts', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url', 400);
    const m = need(ctx);
    const host = await m.store.upsert(body);
    await m.reload();
    return host;
  });

  router.post('/api/v1/cat/hosts/:id', async (req, url, params) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need(ctx);
    const host = m.store.host(params.id);
    if (!host) throw new AppError(ErrorCode.NOT_FOUND, `猫源不存在：${params.id}`, 404);
    if (body.action === 'restart' || body.action === 'refresh') {
      await m.store.ensureBundle(host, { force: Boolean(body.force) });
      // 只重启这一条。以前这里走 m.reload()，会把其余 5 个猫源一起停掉，
      // 在页面上表现为「点一个重启，其他全变成未运行」。
      const h = m.host(params.id);
      await h.stop({ quiet: true });
      h.configCache = { at: 0, data: null };
      h.lastError = '';
      await h.ensure();
      if (body.action === 'restart') return h.status();
      const sites = await h.sites({ force: true });
      return { ...h.status(), sites: sites.length };
    }
    if (body.enabled !== undefined) {
      host.enabled = !!body.enabled;
      await m.store.save();
      if (!host.enabled) await m.host(params.id)?.stop({ quiet: true });
      return m.store.host(params.id);
    }
    throw new AppError(ErrorCode.BAD_REQUEST, '没说要干什么（action=restart/refresh 或 enabled=true/false）', 400);
  });

  router.delete('/api/v1/cat/hosts/:id', async (req, url, params) => {
    const m = need(ctx);
    await m.host(params.id)?.stop({ quiet: true });
    const ok = await m.store.remove(params.id);
    await m.reload();
    return { removed: ok };
  });

  // 探活：只打 home，拿到分类就算活；耗时即速度，快的排前面
  router.post('/api/v1/cat/probe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need(ctx);
    const limit = Number(body.limit) || 0;
    const run = async () => {
      const sites = await m.allSites();
      const list = limit ? sites.slice(0, limit) : sites;
      const concurrency = Math.min(Math.max(Number(body.concurrency) || 12, 1), 32);
      const results = new Array(list.length);
      let cursor = 0;
      const done = () => results.filter(Boolean).length;
      m.probeProgress = { total: list.length, done: 0, at: Date.now() };
      // 先挂上去：跑的过程中也能查到已完成的部分，不用等 325 个全回来
      m.probeResult = { at: Date.now(), results };
      const worker = async () => {
        while (cursor < list.length) {
          const i = cursor++;
          const s = list[i];
          const started = Date.now();
          let ok = false;
          let classes = 0;
          let err = '';
          try {
            const host = await m.ensure(s.hostId);
            // 探活只看首页：拿到分类或条目就算活，耗时即速度
            const home = await host.clientForKey(s.key).home({ timeout: 15_000 });
            classes = (home.class || []).length;
            ok = classes > 0 || (home.list || []).length > 0;
          } catch (e) {
            err = e.message || String(e);
          }
          results[i] = { hostId: s.hostId, key: s.key, name: s.name, mediaType: s.mediaType, ok, classes, ms: Date.now() - started, err: err.slice(0, 160) };
          m.probeProgress.done = done();
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
      const sorted = results.filter(Boolean).sort((a, b) => Number(b.ok) - Number(a.ok) || a.ms - b.ms);
      m.probeResult = { at: Date.now(), results: sorted };
      m.probeProgress = null;
      m.probeError = '';
      await m.saveProbe?.();
      return m.probeResult;
    };
    if (body.background === false) return run();
    run().catch((e) => {
      m.probeError = String(e?.message || e);
      ctx.logger?.warn?.('猫源探活失败', { err: m.probeError });
    });
    return { started: true };
  });

  router.get('/api/v1/cat/probe', async () => {
    const m = need(ctx);
    return { ...(m.probeResult || { at: 0, results: [] }), progress: m.probeProgress || null, error: m.probeError || '' };
  });

  router.post('/api/v1/cat/import', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need(ctx);
    const sites = await m.allSites();
    const want = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids) : null;
    const probed = new Map((m.probeResult?.results || []).map((r) => [`${r.hostId}/${r.key}`, r]));
    const picked = sites.filter((s) => {
      if (want) return want.has(`${s.hostId}/${s.key}`);
      if (body.onlyOk) {
        const p = probed.get(`${s.hostId}/${s.key}`);
        return p ? p.ok : false;
      }
      return true;
    });
    const entries = catEntriesOf(picked);
    let added = 0;
    for (const e of entries) {
      await ctx.registry.register(e);
      added++;
    }
    await ctx.registry.save?.();
    return { total: sites.length, imported: added };
  });
}

function statsOf(m) {
  const hosts = m.status();
  const probed = m.probeResult?.results || [];
  return {
    hosts: hosts.length,
    running: hosts.filter((h) => h.running).length,
    sites: hosts.reduce((n, h) => n + h.sites, 0),
    probed: probed.length,
    ok: probed.filter((r) => r.ok).length
  };
}

/** `/cat/*` 出口。 */
export async function handleCat(ctx, name, url, baseUrl) {
  const m = need(ctx);
  const only = url.searchParams.get('only') || '';

  if (name === 'sites') {
    const sites = await m.allSites();
    return { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify({ total: sites.length, sites }, null, 2) };
  }

  if (name === 'all.json') {
    const sites = await m.allSites();
    const probed = new Map((m.probeResult?.results || []).map((r) => [`${r.hostId}/${r.key}`, r]));
    const entries = catEntriesOf(sites).filter((e) => {
      if (only !== 'ok') return true;
      const p = probed.get(`${e.raw.hostId}/${e.raw.key}`);
      return p?.ok === true;
    });
    const body = {
      name: '万源归一 · 猫源',
      sites: entries.map((e) => ({
        key: e.id,
        name: e.name,
        type: 4,
        api: `${baseUrl}/api/${encodeURIComponent(e.id)}`,
        searchable: e.raw.searchable ? 1 : 0,
        quickSearch: 1,
        filterable: e.raw.filterable ? 1 : 0,
        ext: ''
      }))
    };
    return { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify(body, null, 2) };
  }

  // 目录页
  const hosts = m.status();
  const probed = m.probeResult?.results || [];
  const okMap = new Map(probed.map((r) => [`${r.hostId}/${r.key}`, r]));
  const sites = await m.allSites().catch(() => []);
  const rows = sites
    .map((s) => {
      const p = okMap.get(`${s.hostId}/${s.key}`);
      const state = !p ? '<span class="pill wait">未测</span>' : p.ok ? '<span class="pill ok">可用</span>' : '<span class="pill bad">不通</span>';
      return `<tr><td>${esc(s.hostName)}</td><td><code>${esc(s.key)}</code></td><td>${esc(s.name)}</td><td>${state}</td><td class="num">${p ? p.ms + 'ms' : '—'}</td><td class="num">${p ? p.classes : '—'}</td></tr>`;
    })
    .join('\n');

  const hostCards = hosts
    .map(
      (h) => `<div class="card">
  <div class="hd"><b>${esc(h.name)}</b><span class="pill ${h.running ? 'ok' : 'bad'}">${h.running ? '运行中' : '未启动'}</span></div>
  <div class="meta"><span>端口 ${h.port || '—'}</span><span>站点 ${h.sites}</span><span>${esc(h.lastError || '')}</span></div>
  <div class="url"><code>${esc(h.base || '未启动')}</code></div>
</div>`
    )
    .join('\n');

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>猫源 · 万源归一</title>
<style>
:root{color-scheme:dark;--bg:#080b11;--panel:#0e141d;--line:#1d2836;--tx:#dbe7f5;--dim:#6f8299;--acc:#3fe0c0;--warn:#ffc35c;--bad:#ff6b81}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(1200px 500px at 20% -10%,#12263a 0%,var(--bg) 60%);color:var(--tx);font:14px/1.6 ui-sans-serif,system-ui,"PingFang SC",sans-serif}
.wrap{max-width:1100px;margin:0 auto;padding:28px 20px 60px}
h1{font-size:20px;letter-spacing:.5px;margin:0 0 4px}.sub{color:var(--dim);font-size:12px;margin-bottom:22px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px;margin-bottom:26px}
.card{background:linear-gradient(180deg,#101823,#0c121b);border:1px solid var(--line);border-radius:12px;padding:14px}
.card .hd{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px}
.meta{color:var(--dim);font-size:12px;display:flex;gap:10px;flex-wrap:wrap}
.url code{font-size:11px;color:#8fb6d8;word-break:break-all}
.pill{font-size:11px;padding:1px 8px;border-radius:99px;border:1px solid var(--line)}
.pill.ok{color:var(--acc);border-color:#1e5f52;background:#0d2420}
.pill.bad{color:var(--bad);border-color:#5f2130;background:#240d12}
.pill.wait{color:var(--dim)}
table{width:100%;border-collapse:collapse;font-size:13px;background:var(--panel);border-radius:12px;overflow:hidden}
th,td{padding:9px 12px;text-align:left;border-bottom:1px solid var(--line)}
th{color:var(--dim);font-weight:500;font-size:12px;letter-spacing:.4px}
td.num{text-align:right;color:var(--dim);font-variant-numeric:tabular-nums}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#9fd8ff;font-size:12px}
.bar{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 18px}
.bar a{color:var(--acc);text-decoration:none;border:1px solid #1e5f52;border-radius:8px;padding:5px 10px;font-size:12px;background:#0d2420}
@media(max-width:640px){.wrap{padding:18px 14px 40px}th:nth-child(1),td:nth-child(1){display:none}table{font-size:12px}th,td{padding:8px}}
</style></head><body><div class="wrap">
<h1>猫源</h1>
<div class="sub">CatVod / T3 协议 · ${hosts.length} 个实例 · ${sites.length} 个站点 · 已测 ${probed.length}（可用 ${probed.filter((r) => r.ok).length}）</div>
<div class="bar"><a href="all.json">all.json</a><a href="all.json?only=ok">仅可用</a><a href="sites">站点表</a></div>
<div class="grid">${hostCards || '<div class="card">还没有猫源，去管理台加一个</div>'}</div>
<table><thead><tr><th>猫源</th><th>key</th><th>站点</th><th>状态</th><th>耗时</th><th>分类</th></tr></thead><tbody>
${rows || '<tr><td colspan="6" style="color:#6f8299">暂无站点</td></tr>'}
</tbody></table></div></body></html>`;

  return { status: 200, type: 'text/html; charset=utf-8', body: html };
}
