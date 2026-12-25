/**
 * 41-trend：维护/体检页的「失败率趋势 + 预测风险 + 时段热点」卡片（V32 #6 / V34）。
 *
 * 约束：
 * - 本文件是 admin/app 分片，按文件名顺序拼进同一作用域，不能用 import/export。
 * - 不新增静态 id：根节点与内部节点都不写 id，只用 class + 闭包变量持有引用；
 *   定位现有体检容器 #maintHealthPanel 属于复用页面已有 id（见 page.html）。
 * - 不引外部图表库，折线/面积/阈值线全部内联 SVG；源名、原因等用户数据走 textContent，
 *   只有数字和服务端日期（YYYY-MM-DD）拼进 SVG 字符串。
 */
(function () {
  'use strict';

  var MOUNT_PANEL_ID = 'maintHealthPanel';
  var card = null;
  var bodyEl = null;
  var refreshBtn = null;
  var loading = false;

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function pct(v) {
    var n = Number(v);
    return Number.isFinite(n) ? n.toFixed(1) + '%' : '—';
  }

  function shortDate(date) {
    // 服务端给的是 YYYY-MM-DD；只展示 MM/DD，异常值原样兜底。
    if (!date || date.length < 10) return date || '—';
    return date.slice(5, 10).replace('-', '/');
  }

  function statusMeta(status) {
    switch (status) {
      case 'atRisk':
        return { text: '预测将坏', cls: 'is-risk' };
      case 'failing':
        return { text: '已偏高', cls: 'is-risk' };
      case 'worsening':
        return { text: '上升中', cls: 'is-warn' };
      case 'stable':
        return { text: '平稳', cls: 'is-ok' };
      case 'insufficient':
        return { text: '样本不足', cls: '' };
      default:
        return { text: '—', cls: '' };
    }
  }

  function injectStyle(root) {
    var style = el('style');
    style.textContent = [
      '.trend-card{margin-top:16px;padding-top:14px;border-top:1px solid var(--line2,rgba(255,255,255,.08))}',
      '.trend-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 4px}',
      '.trend-head h3{margin:0;font-size:15px}',
      '.trend-head .sub{font-weight:400;font-size:11px}',
      '.trend-reload{padding:4px 10px;font-size:12px;white-space:nowrap}',
      '.trend-kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:12px 0}',
      '.trend-kpi{border:1px solid var(--line2,rgba(255,255,255,.08));border-radius:12px;padding:9px 12px;background:var(--glass-fill2,rgba(255,255,255,.04))}',
      '.trend-kpi .k{display:block;font-size:11px;color:var(--muted);margin-bottom:3px}',
      '.trend-kpi b{font-size:19px;line-height:1.1;font-variant-numeric:tabular-nums}',
      '.trend-kpi .sub{display:block;font-size:10px;color:var(--muted);margin-top:2px}',
      '.trend-grid{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(0,1fr);gap:16px;align-items:start}',
      '.trend-block{min-width:0}',
      '.trend-block h4{margin:2px 0 8px;font-size:12px;letter-spacing:.04em;color:var(--muted);text-transform:uppercase}',
      '.trend-chart-wrap{border:1px solid var(--line2,rgba(255,255,255,.08));border-radius:12px;padding:8px 6px 2px;background:var(--glass-fill,rgba(255,255,255,.03))}',
      '.trend-chart{display:block;width:100%;height:auto}',
      '.trend-axis{fill:var(--muted);font-size:9px}',
      '.trend-grid-line{stroke:var(--line2,rgba(255,255,255,.08));stroke-width:1}',
      '.trend-thresh{stroke:var(--bad,#ff5d7a);stroke-width:1;stroke-dasharray:4 4;stroke-opacity:.75}',
      '.trend-thresh-label{fill:var(--bad,#ff5d7a);font-size:9px}',
      '.trend-area{fill:var(--api-cyan,#56d7ff);fill-opacity:.12}',
      '.trend-line{fill:none;stroke:var(--api-cyan,#56d7ff);stroke-width:2;vector-effect:non-scaling-stroke}',
      '.trend-dot{fill:var(--api-cyan,#56d7ff)}',
      '.trend-dot.is-bad{fill:var(--bad,#ff5d7a)}',
      '.trend-list{display:flex;flex-direction:column;gap:8px}',
      '.trend-item{border:1px solid var(--line2,rgba(255,255,255,.08));border-radius:10px;padding:8px 10px;background:var(--glass-fill,rgba(255,255,255,.03))}',
      '.trend-top{display:flex;align-items:center;justify-content:space-between;gap:8px}',
      '.trend-name{font-weight:600;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.trend-tag{flex:none;font-size:10px;line-height:1.4;padding:1px 7px;border-radius:999px;border:1px solid var(--line2,rgba(255,255,255,.14));color:var(--muted);white-space:nowrap}',
      '.trend-tag.is-risk{color:var(--bad-ink,#ffd7de);border-color:var(--bad,#ff5d7a);background:var(--bad-bg,rgba(255,93,122,.16))}',
      '.trend-tag.is-warn{color:var(--acc-ink,#ffe6a3);border-color:var(--acc,#f5c451);background:var(--acc-soft,rgba(245,196,81,.14))}',
      '.trend-tag.is-ok{color:var(--ok-ink,#c9f7dd);border-color:var(--ok,#3ddc97);background:var(--ok-bg,rgba(61,220,151,.14))}',
      '.trend-meta{font-size:11px;color:var(--fg-2,rgba(235,240,255,.72));margin-top:3px;font-variant-numeric:tabular-nums;line-height:1.5}',
      '.trend-reason{font-size:11px;color:var(--muted);margin-top:4px;line-height:1.5}',
      '.trend-hot{border:1px solid var(--line2,rgba(255,255,255,.08));border-left:3px solid var(--api-pink,#ff6ad5);border-radius:10px;padding:8px 10px;background:var(--glass-fill,rgba(255,255,255,.03));margin-bottom:8px}',
      '.trend-hot-label{font-size:12px;font-weight:600}',
      '.trend-hot-label b{color:var(--api-pink,#ff6ad5);margin-left:6px;font-variant-numeric:tabular-nums}',
      '.trend-hot .trend-meta{margin-top:3px}',
      '.trend-hint{font-size:11px;color:var(--muted);line-height:1.5;margin-top:4px}',
      '.trend-empty{font-size:12px;color:var(--muted);padding:12px 4px;line-height:1.6}',
      '.trend-foot{margin-top:14px;padding-top:9px;border-top:1px solid var(--line2,rgba(255,255,255,.08));font-size:10.5px;line-height:1.6;color:var(--muted)}',
      '@media (max-width:880px){.trend-grid{grid-template-columns:1fr}.trend-kpis{grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}.trend-kpi{padding:8px}.trend-kpi b{font-size:16px}}'
    ].join('\n');
    root.appendChild(style);
  }

  /** 仅把数字/日期拼进 SVG；名称和文案不进入 innerHTML。 */
  function chartSvg(points, thresholdPct, days) {
    var W = 640, H = 190, L = 38, R = 10, T = 12, B = 26;
    var iw = W - L - R;
    var ih = H - T - B;
    var n = points.length;
    var activeCount = points.filter(function (p) { return p.active; }).length;

    var maxRate = 0;
    points.forEach(function (p) { maxRate = Math.max(maxRate, Number(p.failRate) || 0); });
    // 纵轴向上取整到 5 个百分点，最少 10；阈值线只有在落在量程内才画，避免把低失败率压成一条直线。
    var yMax = Math.max(10, Math.ceil((maxRate * 1.25) / 5) * 5);
    var x = function (i) { return L + (n <= 1 ? iw / 2 : (i / (n - 1)) * iw); };
    var y = function (v) { return T + ih - (Math.min(v, yMax) / yMax) * ih; };

    var grid = '';
    for (var g = 0; g <= 4; g += 1) {
      var value = (yMax / 4) * g;
      var gy = y(value);
      grid += '<line class="trend-grid-line" x1="' + L + '" y1="' + gy.toFixed(1) +
        '" x2="' + (W - R) + '" y2="' + gy.toFixed(1) + '"/>';
      grid += '<text class="trend-axis" x="' + (L - 5) + '" y="' + (gy + 3).toFixed(1) +
        '" text-anchor="end">' + Math.round(value) + '</text>';
    }

    var linePath = '';
    var areaPath = '';
    var dots = '';
    points.forEach(function (p, i) {
      var px = x(i).toFixed(1);
      var py = y(p.failRate).toFixed(1);
      linePath += (i === 0 ? 'M' : 'L') + px + ' ' + py + ' ';
      if (p.active) {
        var bad = thresholdPct > 0 && p.failRate >= thresholdPct;
        dots += '<circle class="trend-dot' + (bad ? ' is-bad' : '') +
          '" cx="' + px + '" cy="' + py + '" r="2.6">' +
          '<title>' + shortDate(p.date) + '：失败率 ' + p.failRate.toFixed(1) +
          '%（' + p.failed + '/' + p.total + '，平均 ' + p.avgMs + 'ms）</title></circle>';
      }
    });
    if (n) {
      areaPath = linePath + 'L' + x(n - 1).toFixed(1) + ' ' + (T + ih) +
        ' L' + x(0).toFixed(1) + ' ' + (T + ih) + ' Z';
    }

    var threshold = '';
    if (thresholdPct > 0 && thresholdPct <= yMax) {
      var ty = y(thresholdPct);
      threshold = '<line class="trend-thresh" x1="' + L + '" y1="' + ty.toFixed(1) +
        '" x2="' + (W - R) + '" y2="' + ty.toFixed(1) + '"/>' +
        '<text class="trend-thresh-label" x="' + (W - R) + '" y="' + (ty - 4).toFixed(1) +
        '" text-anchor="end">预测线 ' + thresholdPct.toFixed(0) + '%</text>';
    }

    var labels = '';
    if (n) {
      var idxs = [0, Math.floor((n - 1) / 2), n - 1];
      var seen = {};
      idxs.forEach(function (i) {
        if (seen[i]) return;
        seen[i] = true;
        labels += '<text class="trend-axis" x="' + x(i).toFixed(1) +
          '" y="' + (H - 8) + '" text-anchor="middle">' + shortDate(points[i].date) + '</text>';
      });
    }

    var empty = activeCount === 0
      ? '<text class="trend-axis" x="' + (L + iw / 2) + '" y="' + (T + ih / 2) +
        '" text-anchor="middle">近 ' + days + ' 天暂无带源归因的访问记录</text>'
      : '';

    return '<svg class="trend-chart" viewBox="0 0 ' + W + ' ' + H +
      '" preserveAspectRatio="xMidYMid meet" role="img" aria-label="近 ' + days +
      ' 天全局失败率折线图">' +
      grid + threshold +
      (areaPath ? '<path class="trend-area" d="' + areaPath + '"/>' : '') +
      (linePath ? '<path class="trend-line" d="' + linePath + '"/>' : '') +
      dots + labels + empty + '</svg>';
  }

  function kpi(label, value, sub) {
    var box = el('div', 'trend-kpi');
    box.appendChild(el('span', 'k', label));
    box.appendChild(el('b', '', value));
    if (sub) box.appendChild(el('span', 'sub', sub));
    return box;
  }

  function renderRiskItem(s) {
    var item = el('div', 'trend-item');
    var top = el('div', 'trend-top');
    var name = el('span', 'trend-name', s.name || s.id || '未命名源');
    name.title = s.id || '';
    var meta = statusMeta(s.status);
    var tag = el('span', 'trend-tag ' + meta.cls, meta.text);
    top.appendChild(name);
    top.appendChild(tag);
    item.appendChild(top);

    var slopeText = (s.slope === null || s.slope === undefined)
      ? '斜率样本不足'
      : (s.slope >= 0 ? '+' : '') + s.slope + ' pp/天';
    var metaLine = el('div', 'trend-meta',
      '当前 ' + pct(s.currentFailRate) +
      ' · 预测 ' + pct(s.forecastFailRate) +
      '（' + (s.forecastAvg3 === null || s.forecastAvg3 === undefined ? '—' : pct(s.forecastAvg3)) + ' 均值）' +
      ' · ' + slopeText +
      ' · ' + (s.samples || 0) + ' 次');
    item.appendChild(metaLine);

    if (s.peakHour && s.peakHour.label) {
      item.appendChild(el('div', 'trend-meta',
        '时段峰值：' + s.peakHour.label + ' ' + (s.peakHour.ratioText || '') +
        '（' + pct(s.peakHour.failRate) + '）'));
    }
    if (s.reason) item.appendChild(el('div', 'trend-reason', s.reason));
    return item;
  }

  function renderHotItem(r) {
    var box = el('div', 'trend-hot');
    var title = el('div', 'trend-hot-label', r.label || '');
    var ratio = el('b', '', r.ratioText || '');
    title.appendChild(ratio);
    box.appendChild(title);
    box.appendChild(el('div', 'trend-meta', r.text || ''));
    if (r.hint) box.appendChild(el('div', 'trend-hint', r.hint));
    return box;
  }

  function render(d) {
    if (!bodyEl) return;
    bodyEl.textContent = '';

    var days = d.days || 14;
    var global = d.global || {};
    var totals = global.totals || {};
    var thresholds = d.thresholds || {};

    var kpis = el('div', 'trend-kpis');
    kpis.appendChild(kpi('窗口失败率', pct(totals.failRate),
      (totals.failed || 0) + ' / ' + (totals.total || 0) + ' 次请求'));
    kpis.appendChild(kpi('活跃源（有访问）', String(d.sources ? d.sources.length : 0),
      '其中预测风险 ' + (d.atRisk ? d.atRisk.length : 0) + ' 个'));
    var topRisk = d.atRisk && d.atRisk[0]
      ? (d.atRisk[0].name || d.atRisk[0].id || '')
      : '暂无越线源';
    kpis.appendChild(kpi('首要风险', topRisk.length > 12 ? topRisk.slice(0, 12) + '…' : topRisk,
      '预测线 ' + pct(thresholds.forecastFailRate)));
    bodyEl.appendChild(kpis);

    var grid = el('div', 'trend-grid');

    var left = el('section', 'trend-block');
    left.appendChild(el('h4', '', '每日失败率（最近 ' + days + ' 个自然日）'));
    var chartWrap = el('div', 'trend-chart-wrap');
    chartWrap.innerHTML = chartSvg(global.points || [], thresholds.forecastFailRate, days);
    left.appendChild(chartWrap);
    grid.appendChild(left);

    var right = el('section', 'trend-block');

    var riskHead = el('h4', '', 'Top 风险源（按预测排序）');
    right.appendChild(riskHead);
    var riskList = el('div', 'trend-list');
    var topSources = (d.sources || []).slice(0, 3);
    if (!topSources.length) {
      riskList.appendChild(el('div', 'trend-empty',
        '近 ' + days + ' 天没有带源归因的访问记录；壳子请求具体源（如 /t4/<源id>）时才会归因。'));
    } else {
      topSources.forEach(function (s) { riskList.appendChild(renderRiskItem(s)); });
    }
    right.appendChild(riskList);

    var hotHead = el('h4', '', '时段热点（连续小时已合并）');
    hotHead.style.marginTop = '14px';
    right.appendChild(hotHead);
    var hotList = el('div', 'trend-list');
    var ranges = (d.hourly && d.hourly.ranges || []).slice(0, 2);
    if (ranges.length) {
      ranges.forEach(function (r) { hotList.appendChild(renderHotItem(r)); });
    } else {
      hotList.appendChild(el('div', 'trend-empty',
        (d.hourly && d.hourly.note) || '未发现达到倍数与样本阈值的时段。'));
    }
    right.appendChild(hotList);

    grid.appendChild(right);
    bodyEl.appendChild(grid);

    var foot = el('div', 'trend-foot',
      '口径：失败含 HTTP 状态 ≥400 与网络错误（status=0）；按本地自然日聚合，' +
      '无流量的日期保留为 0 量点（不是零失败）。预测为加权线性外推，' +
      '仅基于历史访问日志，不触发实时探活；样本不足时不下结论。' +
      '当前阈值：当前失败率 < ' + pct(thresholds.currentFailRate) +
      '、预测 ' + (thresholds.forecastDays || 3) + ' 天后 > ' +
      pct(thresholds.forecastFailRate) + '，且至少 ' +
      (thresholds.minRequests || 20) + ' 次请求、' +
      (thresholds.minActiveDays || 3) + ' 个活跃日；时段需单小时 ≥ ' +
      (thresholds.minHourSamples || 10) + ' 次且达到全局 ' +
      (thresholds.hourMultiplier || 2) + ' 倍。阈值可在服务端 config.trend 覆盖。');
    bodyEl.appendChild(foot);
  }

  function loadTrend() {
    if (loading || !bodyEl) return Promise.resolve();
    loading = true;
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = '加载中…';
    }
    bodyEl.textContent = '加载趋势数据…';
    return api('/api/v1/trend?days=14')
      .then(function (d) { render(d || {}); })
      .catch(function (err) {
        if (bodyEl) bodyEl.textContent = '趋势数据加载失败：' + ((err && err.message) || err);
        if (typeof toast === 'function') toast('趋势数据加载失败：' + ((err && err.message) || err), true);
      })
      .finally(function () {
        loading = false;
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = '刷新';
        }
      });
  }

  function mount() {
    if (card) return true;
    var panel = document.getElementById(MOUNT_PANEL_ID);
    if (!panel || !panel.appendChild) return false;

    // 作为体检 pane 末尾的内嵌分区；不再额外套 .panel，避免与父卡片双层背景/边框。
    card = el('section', 'trend-card');
    injectStyle(card);

    var head = el('div', 'trend-head');
    var title = el('h3');
    title.appendChild(document.createTextNode('失败率趋势与预测 '));
    title.appendChild(el('span', 'muted sub', '近 14 天 · 只读历史'));
    head.appendChild(title);

    refreshBtn = el('button', 'btn ghost trend-reload', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', loadTrend);
    head.appendChild(refreshBtn);

    bodyEl = el('div', 'trend-body');
    bodyEl.textContent = '加载中…';

    card.appendChild(head);
    card.appendChild(bodyEl);
    panel.appendChild(card);
    loadTrend();
    return true;
  }

  function start() {
    if (mount()) return;
    // 静态 HTML 理论上已在脚本前；极端情况下面板尚未就绪时短暂重试。
    var tries = 0;
    var timer = setInterval(function () {
      tries += 1;
      if (mount() || tries >= 10) clearInterval(timer);
    }, 200);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
