import { escapeHtml as esc } from '../core/text.js';
/**
 * IPTV 出口与管理 API。
 *
 * 出口按 drpy-node 的习惯：直播列表就是纯文本，直接给 txt / m3u 地址，
 * 不转 T4、不做播放代理（直播流经网关会一直占着连接，且凭空多一跳）。
 *   /tv/                目录页（列出每个源的 txt/m3u 地址，手机浏览器点开能复制）
 *   /tv/all.txt         全部启用源合并，按实测速度排序（DIYP / TVBox）
 *   /tv/all.m3u         同上，m3u 版（Kodi / PotPlayer / 手机播放器）
 *   /tv/<源id>.txt|m3u  单个源
 */
import { parseQuery, readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { isFfmpegUrl } from '../iptv/probe.js';

export function registerIptv(router, ctx) {
  const need = () => {
    if (!ctx.iptv) throw new AppError(ErrorCode.UNSUPPORTED, 'IPTV 未启用', 400);
    return ctx.iptv;
  };

  router.get('/api/v1/iptv', async () => {
    const m = need();
    return { ...m.stats(), sources: m.listSources(), groups: m.groups().slice(0, 40) };
  });

  router.get('/api/v1/iptv/sources', async () => need().listSources());

  router.post('/api/v1/iptv/sources', async (req) => {
    const body = await readJsonBody(req);
    if (!body.url) throw new AppError(ErrorCode.BAD_REQUEST, '缺少 url', 400);
    return need().addSource({ url: body.url, name: body.name, enabled: body.enabled });
  });

  router.post('/api/v1/iptv/sources/:id', async (req, url, params) => {
    const body = await readJsonBody(req);
    const m = need();
    if (body.action === 'refresh') return m.refresh(params.id);
    if (body.enabled !== undefined) return m.setEnabled(params.id, body.enabled);
    throw new AppError(ErrorCode.BAD_REQUEST, '没说要干什么（action=refresh 或 enabled=true/false）', 400);
  });

  router.delete('/api/v1/iptv/sources/:id', async (req, url, params) => need().remove(params.id));

  router.post('/api/v1/iptv/refresh', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    const m = need();
    if (body.id) return m.refresh(body.id);
    return m.refreshAll();
  });

  // 测速：默认只测没测过/过期的线路，force 全量重测；background 立刻返回
  router.post('/api/v1/iptv/probe', async (req) => {
    const body = await readJsonBody(req).catch(() => ({}));
    return need().probe({
      ids: Array.isArray(body.ids) ? body.ids : [],
      force: Boolean(body.force),
      limit: Number(body.limit) || 0,
      concurrency: Number(body.concurrency) || 8,
      background: body.background !== false,
      timeout: Number(body.timeout) || 4000
    });
  });

  router.get('/api/v1/iptv/probe/status', async () => need().probeStatus());

  router.get('/api/v1/iptv/channels', async (req, url) => {
    const q = parseQuery(url);
    let list = need().channels({
      sourceId: q.source || '',
      group: q.group || '',
      q: q.q || ''
    });
    if (q.only === 'ok') list = list.filter((c) => c.alive > 0);
    const limit = Math.min(Number(q.limit) || 200, 2000);
    return {
      total: list.length,
      items: list.slice(0, limit).map((c) => ({
        group: c.group,
        name: c.name,
        logo: c.logo,
        lines: c.lines.length,
        alive: c.alive,
        bestKbps: c.bestKbps,
        bestTtfb: c.bestTtfb,
        sources: c.sources,
        fastest: c.lines[0]?.url || '',
        all: c.lines.map((l) => ({
          url: l.url,
          // 三态：true 通 / false 不通 / null 没测过（含 ffmpeg 协议测不了的）
          ok: l.probe ? l.probe.ok === false ? false : l.probe.ok === true ? true : null : null,
          skipped: Boolean(l.probe?.skipped) || isFfmpegUrl(l.url),
          note: l.probe?.note || (isFfmpegUrl(l.url) ? 'ffmpeg 协议，只有 mpv 内核能播，未测速' : ''),
          kbps: l.probe?.kbps ?? null,
          ttfb: l.probe?.ttfb ?? null,
          kind: l.probe?.kind || (isFfmpegUrl(l.url) ? 'ffmpeg' : ''),
          error: l.probe?.error || ''
        }))
      }))
    };
  });

  router.get('/api/v1/iptv/groups', async (req, url) => {
    const q = parseQuery(url);
    return need().groups(q.source || '');
  });

  // 预览输出（不落盘，管理台里能直接看前几条）
  router.get('/api/v1/iptv/preview', async (req, url) => {
    const q = parseQuery(url);
    const m = need();
    const fmt = (q.format || 'txt').toLowerCase();
    const only = q.only === 'ok' ? 'ok' : '';
    const opts = { order: q.order || 'speed', only };
    const text = fmt === 'm3u' ? m.buildM3u(opts) : m.buildTxt(opts);
    const lines = text.split('\n');
    return { format: fmt, lines: lines.length, head: lines.slice(0, 60).join('\n') };
  });
}

/**
 * /tv/... 出口。返回 { status, body, type }，由 app.js 直接写出，
 * 因为这里是纯文本/HTML，不走 JSON 包装。
 */
export async function handleTv(ctx, name, ext, url, baseUrl) {
  const m = ctx.iptv;
  if (!m) throw new AppError(ErrorCode.UNSUPPORTED, 'IPTV 未启用', 404);
  const q = parseQuery(url || new URL('http://x/'));
  const order = q.order === 'name' ? 'name' : 'speed';

  if (!name) {
    return { status: 200, type: 'text/html; charset=utf-8', body: renderTvIndex(m, baseUrl, ctx) };
  }

  const isM3u = ext === 'm3u' || ext === 'm3u8';
  const single = name !== 'all';

  if (single) {
    const src = m.find(name);
    if (!src) throw new AppError(ErrorCode.NOT_FOUND, `IPTV 源不存在：${name}`, 404);
  }

  // ?only=ok：只导出实测能连的线路（壳子里少翻到死台）
  const only = q.only === 'ok' ? 'ok' : '';
  const text = isM3u
    ? m.buildM3u({ order, sourceId: single ? name : '', only })
    : m.buildTxt({ order, sourceId: single ? name : '', only });

  return {
    status: 200,
    type: isM3u ? 'audio/x-mpegurl; charset=utf-8' : 'text/plain; charset=utf-8',
    body: text
  };
}

function renderTvIndex(m, baseUrl, ctx) {
  const sources = m.listSources();
  const stats = m.stats();
  const token = ctx.config?.token ? `?token=${encodeURIComponent(ctx.config.token)}` : '';
  // 带自定义 query 的地址要换分隔符，否则会拼出 `?only=ok?token=…`
  const amp = token ? '&' : '';
  const base = `${baseUrl}/tv`;
  const rows = sources
    .map((s) => {
      const tag = s.enabled ? '' : ' <span class="off">已停用</span>';
      const speed = s.bestKbps ? `最快 ${fmtKbps(s.bestKbps)}` : s.probed ? '无可用线路' : '未测速';
      return `<tr>
  <td><b>${esc(s.name)}</b>${tag}<br><span class="muted">${esc(s.url)}</span></td>
  <td class="n">${s.channels} 频道</td>
  <td class="n">${s.lines} 线路</td>
  <td class="n">可用 ${s.alive || 0}/${s.probed || 0}</td>
  <td class="n">${speed}</td>
  <td class="n"><a href="${base}/${encodeURIComponent(s.id)}.txt">txt</a> · <a href="${base}/${encodeURIComponent(s.id)}.m3u">m3u</a> <i class="cp sm" data-copy="${base}/${encodeURIComponent(s.id)}.txt">复制</i></td>
</tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<meta name="theme-color" content="#0F1419"/>
<meta name="color-scheme" content="dark"/>
<title>万源归一 · 直播源</title>
<style>
  :root{color-scheme:dark;--bg:#0F1419;--panel:#161C23;--panel2:#1B232B;--ink:#D7DEE6;--muted:#8391A0;--faint:#647180;--line:#25303A;--acc:#3A70C8;--acc-soft:#18283C;--acc-ink:#9CC2FF;--ok-bg:#12271C;--bad-bg:#2E1A1E;--bad-ink:#F0929B;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
  header{background:var(--panel);border-bottom:1px solid var(--line);padding:14px 18px;display:flex;gap:12px;align-items:baseline;flex-wrap:wrap}
  header b{font-size:15px;color:var(--ink)}
  header .sep{color:var(--line)}
  header .muted{font-size:12px}
  main{padding:18px;max-width:1000px;margin:0 auto}
  .panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;overflow:hidden}
  .big{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
  .big a{flex:1 1 220px;display:block;background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;text-decoration:none;color:var(--ink)}
  .big a b{display:block;margin-bottom:2px}
  .big a span{font-size:12px;color:var(--faint)}
  /* 只有地址本身需要随处断行；说明文字跟着断会把 PotPlayer 拆成 PotPlay/er */
  .big a .u{font-style:normal;font-family:var(--mono);word-break:break-all}
  .big a{position:relative;padding-right:64px}
  .big a:hover{border-color:var(--acc)}
  .cp{display:inline-block;font-style:normal;font-size:11px;line-height:1.7;color:var(--acc-ink);
    background:var(--acc-soft);border:1px solid #33547E;border-radius:5px;padding:0 7px;cursor:pointer;
    user-select:none;white-space:nowrap}
  .cp:hover{background:#223954}
  .big a .cp{position:absolute;right:10px;top:10px}
  .cp.sm{font-size:10.5px;padding:0 5px}
  table{width:100%;border-collapse:collapse}
  th,td{padding:9px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
  th{font-size:11.5px;color:var(--muted);font-weight:500;background:var(--panel2)}
  tr:last-child td{border-bottom:0}
  td.n{white-space:nowrap;font-variant-numeric:tabular-nums}
  .muted{color:var(--faint);font-size:11.5px}
  .off{font-size:11px;color:var(--bad-ink);background:var(--bad-bg);border-radius:4px;padding:1px 5px}
  a{color:var(--acc-ink)}
  .foot{margin-top:14px;font-size:12px;color:var(--faint)}
  .hint{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin:0 0 14px}
  .hint b{font-size:13px}
  .hint ol{margin:8px 0 0;padding-left:20px;color:var(--muted);font-size:12.5px;line-height:1.75}
  .hint ol b{color:var(--ink);font-weight:600}
  .hint code{font-family:var(--mono);font-size:11.5px;background:var(--panel2);border-radius:4px;padding:1px 5px}
  @media(max-width:700px){
    table,thead,tbody,tr,td,th{display:block}
    thead{display:none}
    tr{border-bottom:1px solid var(--line);padding:11px 12px}
    td{border:0;padding:0}
    td.n{display:inline-block;margin-right:12px;font-size:12px;color:var(--muted)}
    td.n::after{content:""}
    tr td:last-child{margin-top:6px}
  }
</style></head><body>
<header><b>万源归一 · 直播源</b><span class="muted">${stats.sources} 个上游 · ${stats.channels} 个频道 · ${stats.lines} 条线路 · 可用 ${stats.aliveLines} 条线路</span></header>
<main>
  <div class="big">
    <a href="${base}/all.txt${token}"><b>全部频道 · txt</b><span><em class="u">${base}/all.txt</em> —— DIYP / TVBox，按实测速度排序</span><i class="cp" data-copy="${base}/all.txt">复制</i></a>
    <a href="${base}/all.m3u${token}"><b>全部频道 · m3u</b><span><em class="u">${base}/all.m3u</em> —— Kodi / PotPlayer / 手机播放器</span><i class="cp" data-copy="${base}/all.m3u">复制</i></a>
    <a href="${base}/all.txt?only=ok${amp}${token.replace('?', '')}"><b>仅可用线路</b><span><em class="u">${base}/all.txt?only=ok</em> —— 只留实测能连的 ${stats.aliveLines} 条，壳子里不翻死台</span><i class="cp" data-copy="${base}/all.txt?only=ok">复制</i></a>
    <a href="${base}/plugin.json"><b>电视源包 · DSPlayer</b><span><em class="u">${base}/plugin.json</em> —— 源管理里直接装，绕开手动源覆盖</span><i class="cp" data-copy="${base}/plugin.json">复制</i></a>
  </div>
  <div class="hint">
    <b>装进 DSPlayer</b>
    <ol>
      <li>配置地址导入 <code>/json/all.json</code> 后，正常会自带这条直播源；打开<b>电视</b>页 → 右上角齿轮 → 切源，选「<b>万源归一（接口）</b>」。</li>
      <li>列表里看不到它，多半是<b>以前设过手动电视源</b>——手动源会顶掉接口源。同一个弹窗里切回接口源即可。</li>
      <li>还是不行就把上面的 <b>plugin.json</b> 当电视源包装进去（源管理 → 电视源 → 导入），装完在切源列表里直接选。</li>
    </ol>
  </div>
  <div class="panel"><table>
    <thead><tr><th>上游</th><th>频道</th><th>线路</th><th>可用</th><th>速度</th><th>单源地址</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="6" class="muted">还没有 IPTV 源，去管理台「直播」页加一个</td></tr>'}</tbody>
  </table></div>
  <p class="foot">同一条频道有多条线路时会连着写多行同名，播放器会把它们当同一频道多线路，取第一条（最快的）。加 <code>?order=name</code> 可保留原始台序。</p>
</main>
<script>
// 复制按钮：局域网 http 下不是 secure context，navigator.clipboard 用不了，走 textarea 兜底
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-copy]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  var text = b.getAttribute('data-copy');
  var done = function () {
    var old = b.textContent;
    b.textContent = '已复制';
    setTimeout(function () { b.textContent = old; }, 1400);
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
  function fallback() {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (err) { b.textContent = '复制失败'; }
    ta.remove();
  }
});
</script>
</body></html>`;
}

function fmtKbps(v) {
  if (!Number.isFinite(v)) return '-';
  return v >= 1000 ? `${Math.round(v / 100) / 10} Mbps` : `${v} kbps`;
}

