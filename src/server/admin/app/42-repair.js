/* V37 修源历史 + 停用解释：独立分片，不修改 page.html，不创建带 id 的节点。
   入口：AI 维护面板「修复历史」按钮、源行「停因/状态」按钮（data-why-id）、
   深链 #sources/why/<id>、#ai/repairs。 */
(function () {
  'use strict';

  var historyState = { limit: 50, offset: 0, q: '', result: '', total: 0, loading: false };
  var historyMask = null;
  var whyMask = null;
  var whyCurrentId = '';
  var whySavedHash = '';
  var hashSyncing = false;

  function $(sel, root) { return (root || document).querySelector(sel); }
  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        if (k === 'class' || k === 'className') node.className = props[k];
        else if (k === 'text') node.textContent = props[k];
        else if (k === 'html') node.innerHTML = props[k];
        else if (k.slice(0, 5) === 'onclick' && typeof props[k] === 'function') {
          node.addEventListener(k.slice(5), props[k]);
        } else if (k === 'dataset' && props[k]) {
          Object.keys(props[k]).forEach(function (dk) { node.dataset[dk] = props[k][dk]; });
        } else if (['disabled', 'checked', 'selected', 'readonly', 'required', 'multiple', 'hidden'].indexOf(k) >= 0) {
          // HTML 布尔属性只要出现在标签上即为真；不能把 false 序列化成 disabled="false"。
          node[k] = Boolean(props[k]);
        } else if (props[k] !== null && props[k] !== undefined && k !== 'id') {
          node.setAttribute(k, String(props[k]));
        }
      });
    }
    (Array.isArray(children) ? children : children == null ? [] : [children]).forEach(function (c) {
      if (c == null) return;
      node.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    });
    return node;
  }

  // 转义统一用全局 escHtml（00-core.js:214），本分片不再私藏第二份实现。
  function fmtMs(ms) {
    if (ms == null || !isFinite(Number(ms))) return '—';
    if (ms < 1000) return Math.round(ms) + 'ms';
    return (ms / 1000).toFixed(1) + 's';
  }
  function fmtTime(t) {
    if (!t) return '—';
    var d = new Date(t);
    if (isNaN(d.getTime())) return String(t);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  // 管理台所有分片拼进同一个 IIFE，直接复用 00-core 的 api/toast/askConfirm；
  // 不能再包一层同名函数，否则函数声明提升后会递归调用自身，且这些工具未挂 window。
  function confirmBox(title, msg, okText, danger) {
    return askConfirm(title, msg, okText, danger);
  }
  function refreshSourceViews() {
    try {
      if (typeof loadSources === 'function') {
        Promise.resolve(loadSources()).catch(function () { /* 列表刷新失败不影响弹窗 */ });
      } else if (typeof renderSources === 'function') {
        Promise.resolve(renderSources()).catch(function () {});
      }
    } catch (e) { /* 列表刷新失败不影响解释弹窗 */ }
    window.dispatchEvent(new CustomEvent('wy:sources-changed'));
  }

  /* ---------------- 样式（只注入一次，无 id） ---------------- */
  function injectStyle() {
    if (document.querySelector('[data-wy-style]')) return;
    var style = document.createElement('style');
    style.setAttribute('data-wy-style', '1');
    style.textContent = [
      '.wy-mask{position:fixed;inset:0;z-index:90;display:grid;place-items:center;padding:18px;background:rgba(4,7,15,.64);backdrop-filter:blur(6px);overflow:auto}',
      '.wy-modal{width:min(980px,96vw);max-height:88vh;margin:auto;display:flex;flex-direction:column;overflow:hidden;padding:0}',
      '.wy-head{display:flex;align-items:flex-start;gap:10px;padding:14px 16px;border-bottom:1px solid var(--line,rgba(255,255,255,.12))}',
      '.wy-head h3{margin:0;font-size:16px;line-height:1.35;word-break:break-all}',
      '.wy-head .wy-sub{color:var(--muted,#9aa4b2);font-size:12px;margin-top:4px;word-break:break-all}',
      '.wy-close{margin-left:auto;flex:0 0 auto}',
      '.wy-body{overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px}',
      '.wy-filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center}',
      '.wy-filters input,.wy-filters select{min-height:34px;padding:5px 9px;border-radius:8px;border:1px solid var(--line,rgba(255,255,255,.14));background:rgba(0,0,0,.25);color:inherit}',
      '.wy-table-wrap{overflow:auto;border:1px solid var(--line,rgba(255,255,255,.1));border-radius:10px}',
      '.wy-table{width:100%;border-collapse:collapse;font-size:12.5px;min-width:860px}',
      '.wy-table th{position:sticky;top:0;text-align:left;background:rgba(20,24,38,.96);color:var(--muted,#9aa4b2);padding:8px 10px;white-space:nowrap;z-index:1}',
      '.wy-table td{padding:8px 10px;border-top:1px solid rgba(255,255,255,.07);vertical-align:top}',
      '.wy-src-btn{background:none;border:0;padding:0;color:#7cc7ff;cursor:pointer;text-align:left;font:inherit;text-decoration:underline dotted}',
      '.wy-src-btn:hover{color:#a9dcff}',
      '.wy-badge{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;line-height:1.7;white-space:nowrap;border:1px solid transparent}',
      '.wy-tone-ok{background:rgba(52,199,89,.14);color:#7ee2a8;border-color:rgba(52,199,89,.35)}',
      '.wy-tone-warn{background:rgba(255,193,7,.14);color:#ffd76a;border-color:rgba(255,193,7,.35)}',
      '.wy-tone-bad{background:rgba(255,99,99,.15);color:#ff9b9b;border-color:rgba(255,99,99,.38)}',
      '.wy-tone-muted{background:rgba(154,164,178,.15);color:#b9c2d0;border-color:rgba(154,164,178,.3)}',
      '.wy-tone-primary{background:rgba(124,199,255,.14);color:#9ed8ff;border-color:rgba(124,199,255,.35)}',
      '.wy-card{border:1px solid var(--line,rgba(255,255,255,.1));border-radius:10px;padding:10px 12px;background:rgba(255,255,255,.03)}',
      '.wy-card h4{margin:0 0 8px;font-size:12.5px;color:var(--muted,#9aa4b2);letter-spacing:.04em}',
      '.wy-card pre{margin:0;white-space:pre-wrap;word-break:break-all;font-size:12px;line-height:1.55;max-height:220px;overflow:auto}',
      '.wy-kv{display:grid;grid-template-columns:118px 1fr;gap:5px 10px;font-size:12.5px}',
      '.wy-kv dt{color:var(--muted,#9aa4b2)} .wy-kv dd{margin:0;word-break:break-all}',
      '.wy-timeline{list-style:none;margin:0;padding:0 0 0 16px;border-left:1px solid rgba(255,255,255,.14);display:flex;flex-direction:column;gap:10px}',
      '.wy-timeline li{position:relative;padding-left:8px}',
      '.wy-timeline li::before{content:"";position:absolute;left:-21px;top:5px;width:8px;height:8px;border-radius:50%;background:#7cc7ff;box-shadow:0 0 0 3px rgba(124,199,255,.18)}',
      '.wy-timeline .wy-t-time{color:var(--muted,#9aa4b2);font-size:11px;margin-right:6px}',
      '.wy-timeline .wy-t-detail{color:#c8d0de;font-size:12px;margin-top:2px;white-space:pre-wrap;word-break:break-all}',
      '.wy-actions{display:flex;flex-wrap:wrap;gap:8px}',
      '.wy-actions .btn[disabled]{opacity:.45;cursor:not-allowed}',
      '.wy-action-log{display:flex;flex-direction:column;gap:6px;font-size:12px}',
      '.wy-action-item{border-left:3px solid rgba(124,199,255,.5);padding:5px 9px;background:rgba(124,199,255,.06);border-radius:0 8px 8px 0}',
      '.wy-action-item.bad{border-color:rgba(255,99,99,.6);background:rgba(255,99,99,.07)}',
      '.wy-empty{color:var(--muted,#9aa4b2);padding:22px;text-align:center;font-size:13px}',
      '.wy-load-more{display:flex;justify-content:center;padding:8px}'
    ].join('\n');
    document.head.appendChild(style);
  }

  function openMask(title, subtitle, bodyNode, onClose) {
    injectStyle();
    var mask = el('div', { class: 'mask wy-mask' });
    var card = el('div', { class: 'panel wy-modal', role: 'dialog', 'aria-modal': 'true' }, [
      el('div', { class: 'wy-head' }, [
        el('div', {}, [el('h3', { text: title }), subtitle ? el('div', { class: 'wy-sub', text: subtitle }) : null]),
        el('button', { class: 'btn mini ghost wy-close', type: 'button', text: '关闭', 'aria-label': '关闭' })
      ]),
      el('div', { class: 'wy-body' }, [bodyNode])
    ]);
    mask.appendChild(card);
    document.body.appendChild(mask);
    document.body.style.overflow = 'hidden';
    function close() {
      mask.remove();
      document.body.style.overflow = '';
      document.removeEventListener('keydown', escHandler);
      if (typeof onClose === 'function') onClose();
    }
    function escHandler(e) { if (e.key === 'Escape') close(); }
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    card.querySelector('.wy-close').addEventListener('click', close);
    document.addEventListener('keydown', escHandler);
    return { mask: mask, card: card, body: card.querySelector('.wy-body'), close: close };
  }

  function toneClass(tone) { return 'wy-badge wy-tone-' + (tone || 'muted'); }

  /* ---------------- 修复历史 ---------------- */
  function resultBadge(row) {
    var tone = 'muted';
    if (['verified', 'repaired', 'applied', 'success'].indexOf(row.result) >= 0) tone = row.result === 'verified' ? 'ok' : 'warn';
    if (['failed', 'error', 'network', 'network-retry', 'isolated-network', 'approval'].indexOf(row.result) >= 0) tone = 'bad';
    if (['skipped', 'planned', 'would-isolate-network', 'unknown', 'snapshot'].indexOf(row.result) >= 0) tone = 'muted';
    return el('span', { class: toneClass(tone), text: row.resultLabel || row.result || '—' });
  }

  function actionText(row) {
    var parts = (row.actions || []).map(function (a) {
      return (a.ok === false ? '✕ ' : a.ok === true ? '✓ ' : '• ') + (a.label || a.name || '') +
        (a.ms ? ' ' + fmtMs(a.ms) : '') + (a.detail ? '：' + String(a.detail).slice(0, 120) : '');
    });
    if (!parts.length) parts.push(row.actionLabel || row.action || '—');
    if (row.error) parts.push('错误：' + String(row.error).slice(0, 220));
    return parts.join('\n');
  }

  function actionSummary(row) {
    var names = (row.actions || []).map(function (a) { return a.label || a.name || ''; }).filter(Boolean);
    return names.length ? names.join(' → ') : '';
  }

  function transitionText(row) {
    var before = row.beforeState || row.beforeStatus || '';
    var after = row.afterState || row.afterStatus || '';
    if (!before && !after) return '';
    return (before || '—') + ' → ' + (after || '—');
  }

  function transitionCell(row) {
    var text = transitionText(row);
    if (!text) return el('span', { class: 'muted', title: '旧队列/快照未保存修前修后状态', text: '未持久化' });
    return el('span', { title: '修前：' + (row.beforeState || row.beforeStatus || '—') + '\n修后：' + (row.afterState || row.afterStatus || '—'), text: text });
  }

  function renderHistoryRows(items, append) {
    var tbody = $('.wy-hist-tbody', historyMask.body);
    if (!tbody) return;
    if (!append) tbody.replaceChildren();
    if (!items.length && !append) {
      tbody.appendChild(el('tr', {}, [el('td', { colspan: '9', class: 'wy-empty', text: '没有符合条件的修复记录。队列执行后会写入这里；旧记录以最近状态/快照展示。' })]));
      return;
    }
    items.forEach(function (r) {
      var nameBtn = el('button', { class: 'wy-src-btn', type: 'button', text: r.sourceName || r.sourceId });
      nameBtn.addEventListener('click', function () { requestWhy(r.sourceId); });
      var rollback = r.rollbackable
        ? el('button', { class: 'btn mini warn', type: 'button', text: '回滚' })
        : el('span', { class: 'muted', title: r.rollbackNote || '', text: '不可回滚' });
      if (r.rollbackable) {
        rollback.title = r.rollbackNote || '复用既有回滚接口';
        rollback.addEventListener('click', function () { doRollback(r, rollback); });
      }
      var tr = el('tr', {}, [
        el('td', { text: fmtTime(r.at) }),
        el('td', {}, [nameBtn, el('div', { class: 'muted', style: 'font-size:11px', text: r.sourceId })]),
        el('td', { text: r.engine || '—' }),
        el('td', { class: 'muted', style: 'font-size:11.5px' }, [transitionCell(r)]),
        el('td', { title: actionText(r) }, [
          el('div', { text: r.actionLabel || r.action || '—' }),
          actionSummary(r) ? el('div', { class: 'muted', style: 'font-size:11px;margin-top:2px', text: actionSummary(r) }) : null
        ]),
        el('td', { text: fmtMs(r.durationMs) }),
        el('td', {}, [resultBadge(r)]),
        el('td', { class: 'muted', style: 'font-size:11px', text: r.by || '—' }),
        el('td', {}, [rollback])
      ]);
      tbody.appendChild(tr);
    });
  }

  function setHistoryLoading(on) {
    historyState.loading = on;
    var btn = $('.wy-hist-more', historyMask.body);
    if (btn) { btn.disabled = on; btn.textContent = on ? '加载中…' : '加载更多'; }
  }

  function loadHistory(append) {
    if (!historyMask || historyState.loading) return Promise.resolve();
    setHistoryLoading(true);
    var off = append ? historyState.offset : 0;
    var qs = new URLSearchParams({ limit: String(historyState.limit), offset: String(off) });
    if (historyState.q) qs.set('q', historyState.q);
    if (historyState.result) qs.set('result', historyState.result);
    return api('/api/v1/repairs?' + qs.toString()).then(function (data) {
      historyState.total = data.total || 0;
      historyState.offset = off + (data.items || []).length;
      renderHistoryRows(data.items || [], append);
      var more = $('.wy-hist-more', historyMask.body);
      if (more) more.style.display = historyState.offset < historyState.total ? '' : 'none';
      var count = $('.wy-hist-count', historyMask.body);
      if (count) count.textContent = '共 ' + historyState.total + ' 条';
    }).catch(function (err) {
      renderHistoryRows([], false);
      var td = $('.wy-hist-tbody', historyMask.body);
      if (td) td.appendChild(el('tr', {}, [el('td', { colspan: '9', class: 'wy-empty', text: '加载失败：' + (err.message || err) })]));
    }).finally(function () { setHistoryLoading(false); });
  }

  function openHistory() {
    if (historyMask) { historyMask.mask.style.display = ''; return; }
    var body = el('div', {}, [
      el('div', { class: 'wy-filters' }, [
        (function () {
          var input = el('input', { class: 'wy-hist-q', type: 'search', placeholder: '源名 / ID / 错误', value: historyState.q, 'aria-label': '按源筛选' });
          var timer = null;
          input.addEventListener('input', function () {
            clearTimeout(timer);
            timer = setTimeout(function () { historyState.q = input.value.trim(); historyState.offset = 0; loadHistory(false); }, 250);
          });
          return input;
        })(),
        (function () {
          var sel = el('select', { class: 'wy-hist-result', 'aria-label': '按结果筛选' }, [
            el('option', { value: '', text: '全部结果' }),
            el('option', { value: 'success', text: '成功/已写回' }),
            el('option', { value: 'failed', text: '失败/网络/隔离' }),
            el('option', { value: 'skipped', text: '跳过/快照/未知' })
          ]);
          sel.value = historyState.result;
          sel.addEventListener('change', function () { historyState.result = sel.value; historyState.offset = 0; loadHistory(false); });
          return sel;
        })(),
        el('span', { class: 'wy-hist-count muted', style: 'font-size:12px' })
      ]),
      el('div', { class: 'wy-table-wrap' }, [
        el('table', { class: 'wy-table' }, [
          el('thead', {}, [el('tr', {}, [
            el('th', { text: '时间' }), el('th', { text: '源' }), el('th', { text: '引擎' }),
            el('th', { text: '修前 → 修后' }), el('th', { text: '动作' }), el('th', { text: '耗时' }), el('th', { text: '结果' }),
            el('th', { text: '操作者' }), el('th', { text: '回滚' })
          ])]),
          el('tbody', { class: 'wy-hist-tbody' })
        ])
      ]),
      el('div', { class: 'wy-load-more' }, [el('button', { class: 'btn mini ghost wy-hist-more', type: 'button', text: '加载更多', style: 'display:none' })])
    ]);
    var modal = openMask('AI 修源历史', '按时间倒序聚合队列执行、规则写回与修复前快照；旧记录未存耗时/前后状态时显示 —。', body, function () { historyMask = null; });
    historyMask = modal;
    $('.wy-hist-more', body).addEventListener('click', function () { loadHistory(true); });
    loadHistory(false);
  }

  function doRollback(row, btn) {
    confirmBox('回滚修复', '把「' + (row.sourceName || row.sourceId) + '」的规则还原到最近修复前快照？', '回滚', true)
      .then(function (ok) {
        if (!ok) return;
        btn.disabled = true;
        return api('/api/v1/sources/' + encodeURIComponent(row.sourceId) + '/rollback', { method: 'POST', body: {} })
          .then(function (r) {
            toast(r.ok ? ('已回滚 ' + (r.restored || []).length + ' 个字段') : (r.reason || '没有可回滚的记录'), !r.ok);
            if (r.ok) { loadHistory(false); refreshSourceViews(); }
          })
          .catch(function (e) { toast(e.message || '回滚失败', true); })
          .finally(function () { btn.disabled = false; });
      });
  }

  /* ---------------- 停用解释 ---------------- */
  function kv(items) {
    return el('dl', { class: 'wy-kv' }, items.map(function (pair) {
      if (!pair || pair[1] == null || pair[1] === '') return null;
      return [el('dt', { text: pair[0] }), el('dd', { html: pair[1] })];
    }).filter(Boolean).reduce(function (acc, x) { return acc.concat(x); }, []));
  }

  function evidenceBlock(why) {
    var ev = why.evidence || {};
    var blocks = [];
    if (ev.lastError) {
      blocks.push(el('div', { class: 'wy-card' }, [el('h4', { text: '最后错误' }), el('pre', { text: ev.lastError })]));
    }
    var healthItems = [
      ['连续失败次数', ev.failCount == null ? '未持久化/隔离后已清零' : String(ev.failCount)]
    ];
    if (ev.health) {
      healthItems.push(
        ['体检时间', fmtTime(ev.health.at)],
        ['状态', ev.health.status || (ev.health.ok === false ? '失败' : '通过')],
        ['搜索/正文/章节', [ev.health.search, ev.health.body, ev.health.chapters].map(function (x) { return x == null ? '—' : x; }).join(' / ')],
        ['播放错误', ev.health.playError]
      );
    } else {
      healthItems.push(['最近体检', '没有体检记录']);
    }
    blocks.push(el('div', { class: 'wy-card' }, [el('h4', { text: '体检与失败计数' }), kv(healthItems)]));

    if (ev.quarantine) {
      blocks.push(el('div', { class: 'wy-card' }, [
        el('h4', { text: '隔离记录' }),
        kv([
          ['时间', fmtTime(ev.quarantine.at)],
          ['来源', ev.quarantine.auto ? '自动隔离' : '人工隔离' + (ev.quarantine.source ? '（' + ev.quarantine.source + '）' : '')],
          ['原因', ev.quarantine.reason]
        ])
      ]));
    }
    if (ev.merge) {
      blocks.push(el('div', { class: 'wy-card' }, [
        el('h4', { text: '合并记录' }),
        kv([
          ['合并到', (ev.merge.targetName || '') + '（' + ev.merge.targetId + '）'],
          ['时间', fmtTime(ev.merge.at)],
          ['操作者', ev.merge.by || '—'],
          ['合并前启用', ev.merge.wasEnabledBeforeMerge ? '是' : '否']
        ])
      ]));
    }
    if (ev.repair) {
      blocks.push(el('div', { class: 'wy-card' }, [
        el('h4', { text: '最近修复写回' }),
        kv([
          ['时间', fmtTime(ev.repair.at)], ['操作者', ev.repair.by || '—'],
          ['字段', (ev.repair.fields || []).join('、') || '未记录'],
          ['快照', ev.repair.snapshot || (ev.repair.hasBackup ? '有备份对象' : '无')]
        ])
      ]));
    }
    if (ev.queue) {
      blocks.push(el('div', { class: 'wy-card' }, [
        el('h4', { text: 'AI 队列' }),
        kv([
          ['状态', ev.queue.status], ['尝试次数', String(ev.queue.attempts)],
          ['原因', ev.queue.cause], ['更新时间', fmtTime(ev.queue.updatedAt)],
          ['说明/错误', ev.queue.note || ev.queue.lastError]
        ])
      ]));
    }
    if (ev.audit && ev.audit.length) {
      blocks.push(el('div', { class: 'wy-card' }, [
        el('h4', { text: '相关审计（最近 ' + ev.audit.length + ' 条）' }),
        el('div', {}, ev.audit.map(function (a) {
          return el('div', { style: 'font-size:12px;color:var(--muted,#9aa4b2);margin:3px 0' },
            fmtTime(a.at) + ' · ' + escHtml(a.action) + (a.actor ? ' · ' + escHtml(a.actor) : '') + (a.detail ? ' · ' + escHtml(a.detail) : ''));
        }))
      ]));
    }
    return blocks;
  }

  function timelineBlock(why) {
    var items = (why.timeline || []).map(function (e) {
      return el('li', {}, [
        el('div', {}, [el('span', { class: 'wy-t-time', text: e.at ? fmtTime(e.at) : '无时间戳' }), el('strong', { text: e.label })]),
        e.actor ? el('div', { class: 'wy-t-detail', text: '操作者：' + e.actor }) : null,
        e.detail ? el('div', { class: 'wy-t-detail', text: e.detail }) : null
      ]);
    });
    return el('div', { class: 'wy-card' }, [el('h4', { text: '时间线（最后一次状态周期）' }), el('ol', { class: 'wy-timeline' }, items)]);
  }

  function suggestionsBlock(why, actionLog) {
    var wrap = el('div', { class: 'wy-actions' });
    (why.suggestions || []).forEach(function (s) {
      var btn = el('button', {
        class: 'btn mini ' + (s.tone === 'danger' ? 'danger' : s.tone === 'warn' ? 'warn' : s.tone === 'ghost' ? 'ghost' : 'primary'),
        type: 'button', text: s.label, title: s.desc || '', disabled: !!s.disabled
      });
      btn.addEventListener('click', function () { runSuggestion(s, btn, actionLog); });
      wrap.appendChild(btn);
    });
    return el('div', { class: 'wy-card' }, [el('h4', { text: '下一步建议' }), wrap,
      el('div', { class: 'muted', style: 'font-size:11.5px;margin-top:8px', text: '按钮直接调用既有接口；网络类故障不会自动改写解析代码。' })]);
  }

  function actionLogBlock() {
    return el('div', { class: 'wy-card wy-action-log-wrap', style: 'display:none' }, [
      el('h4', { text: '本次宿主修复动作' }),
      el('div', { class: 'wy-action-log' })
    ]);
  }

  function appendActionLog(logWrap, result) {
    if (!logWrap) return;
    logWrap.style.display = '';
    var log = $('.wy-action-log', logWrap);
    (result.run?.actions || result.actions || []).forEach(function (a) {
      log.appendChild(el('div', { class: 'wy-action-item' + (a.ok === false ? ' bad' : '') },
        (a.ok === false ? '✕ ' : a.ok === true ? '✓ ' : '• ') +
        (a.label || a.name) + (a.ms ? '（' + fmtMs(a.ms) + '）' : '') +
        (a.detail ? '：' + a.detail : '')));
    });
    if (result.run?.error || result.error) {
      log.appendChild(el('div', { class: 'wy-action-item bad', text: result.run?.error || result.error }));
    }
  }

  function renderWhy(why) {
    if (!whyMask) return;
    var body = whyMask.body;
    body.replaceChildren();
    var actionLog = actionLogBlock();

    body.appendChild(el('div', { class: 'wy-card' }, [
      el('div', { class: 'wy-filters' }, [
        el('span', { class: toneClass(why.tone), text: why.reasonLabel || '未知' }),
        el('span', { class: toneClass(why.enabled ? 'ok' : 'bad'), text: why.enabled ? '启用中' : '已停用' }),
        why.engine ? el('span', { class: toneClass('muted'), text: why.engine }) : null,
        why.byLabel ? el('span', { class: 'muted', style: 'font-size:12px', text: '操作者：' + why.byLabel + (why.at ? ' · ' + fmtTime(why.at) : '') }) : null
      ]),
      el('p', { style: 'margin:10px 0 0;line-height:1.6;font-size:13px', text: why.reasonDesc || '' })
    ]));

    evidenceBlock(why).forEach(function (node) { body.appendChild(node); });
    body.appendChild(timelineBlock(why));
    body.appendChild(suggestionsBlock(why, actionLog));
    body.appendChild(actionLog);

    if (why.limitations && why.limitations.length) {
      body.appendChild(el('div', { class: 'wy-card' }, [
        el('h4', { text: '记录边界' }),
        el('ul', { style: 'margin:0;padding-left:18px;font-size:12px;line-height:1.7;color:var(--muted,#9aa4b2)' },
          why.limitations.map(function (t) { return el('li', { text: t }); }))
      ]));
    }
  }

  function loadWhy(id) {
    if (!id) return Promise.resolve();
    whyCurrentId = id;
    if (!whyMask) {
      var modal = openMask('源停用解释', id, el('div', { class: 'wy-empty', text: '加载中…' }), function () {
        whyMask = null;
        whyCurrentId = '';
        if (whySavedHash && !hashSyncing) {
          hashSyncing = true;
          location.hash = whySavedHash;
          setTimeout(function () { hashSyncing = false; }, 0);
        }
      });
      whyMask = modal;
    }
    whyMask.body.replaceChildren(el('div', { class: 'wy-empty', text: '加载中…' }));
    return api('/api/v1/sources/' + encodeURIComponent(id) + '/why').then(function (why) {
      renderWhy(why);
    }).catch(function (err) {
      whyMask.body.replaceChildren(el('div', { class: 'wy-empty', text: '加载失败：' + (err.message || err) }));
    });
  }

  function requestWhy(id) {
    if (!id) return;
    if (!whySavedHash && location.hash.indexOf('sources/why/') < 0) whySavedHash = location.hash || '#sources';
    var h = '#sources/why/' + encodeURIComponent(id);
    if (location.hash === h) loadWhy(id);
    else location.hash = h;
  }

  function closeWhyFromHash() {
    if (whyMask) {
      hashSyncing = true;
      whyMask.close();
      whyMask = null;
      whyCurrentId = '';
      setTimeout(function () { hashSyncing = false; }, 0);
    }
  }

  function runSuggestion(s, btn, actionLog) {
    if (s.disabled) return Promise.resolve();
    var id = whyCurrentId;
    var doRequest = function () {
      btn.disabled = true;
      var method = s.method || 'POST';
      var opts = { method: method, body: s.body || {} };
      if (method === 'GET') delete opts.body;
      return api(s.path, opts).then(function (res) {
        if (s.key === 'catvod-repair') {
          appendActionLog(actionLog, res);
          var catFailed = res.ok === false ||
            ['failed', 'error', 'network', 'network-retry', 'isolated-network', 'approval'].indexOf(res.result) >= 0;
          if (catFailed) {
            toast(res.error || res.run?.error || '宿主修复未完成，详见动作日志', true);
          } else {
            toast(res.result === 'verified' ? '宿主修复并复验通过' : '宿主级动作已执行，复验结果见动作日志', false);
          }
          // 不立即重建解释弹窗，否则刚追加的动作日志会被 replaceChildren 清掉；
          // 源行状态在后台刷新，队列/证据可在下次打开时更新。
          refreshSourceViews();
          return;
        }
        if (s.key === 'delete') {
          toast('已删除');
          closeWhyFromHash();
          refreshSourceViews();
          return;
        }
        if (['enable', 'isolate', 'rollback', 'unmerge'].indexOf(s.key) >= 0) {
          toast('操作已完成');
          refreshSourceViews();
          return loadWhy(id);
        }
        if (s.key === 'view-target' && res?.deepLink) {
          requestWhy(res.deepLink.split('/why/')[1]);
          return;
        }
        toast('已执行：' + s.label);
        if (s.key === 'retest' || s.key === 'repair-toc' || s.key === 'repair-content' || s.key === 'ai-fix') {
          setTimeout(function () { loadWhy(id); refreshSourceViews(); }, 800);
        }
      }).catch(function (err) {
        toast(err.message || '操作失败', true);
      }).finally(function () { btn.disabled = false; });
    };
    if (s.key === 'delete' || s.key === 'unmerge' || s.key === 'rollback' || s.key === 'isolate') {
      var danger = s.key === 'delete' || s.key === 'isolate';
      confirmBox(s.label, s.desc || ('确认执行「' + s.label + '」？'), s.label, danger).then(function (ok) { if (ok) doRequest(); });
    } else {
      doRequest();
    }
  }

  /* ---------------- 深链与入口 ---------------- */
  function whyIdFromHash() {
    var m = (location.hash || '').match(/^#sources\/why\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function repairHistoryFromHash() {
    return /^#ai\/repairs\b/.test(location.hash || '');
  }

  function syncHash() {
    var id = whyIdFromHash();
    if (id) {
      if (!whyMask || whyCurrentId !== id) loadWhy(id);
    } else if (whyMask && !hashSyncing) {
      closeWhyFromHash();
    }
    if (repairHistoryFromHash() && !historyMask) openHistory();
  }

  document.addEventListener('click', function (ev) {
    var btn = ev.target.closest && ev.target.closest('.js-why-btn');
    if (btn) {
      ev.preventDefault();
      var id = btn.getAttribute('data-why-id') || btn.dataset.whyId;
      requestWhy(id);
    }
  });

  function injectEntryButtons() {
    var panel = document.querySelector('#maintRepairPanel .row');
    if (panel && !panel.querySelector('.js-repair-history-entry')) {
      var b = el('button', { class: 'btn mini ghost js-repair-history-entry', type: 'button', text: '修复历史' });
      b.addEventListener('click', function () {
        if (!whySavedHash) whySavedHash = location.hash || '#ai';
        location.hash = '#ai/repairs';
        openHistory();
      });
      panel.appendChild(b);
    }
  }

  window.addEventListener('hashchange', syncHash);
  window.__wyOpenWhy = requestWhy;
  window.__wyOpenRepairHistory = function () { injectEntryButtons(); openHistory(); };

  function init() {
    injectStyle();
    injectEntryButtons();
    syncHash();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
