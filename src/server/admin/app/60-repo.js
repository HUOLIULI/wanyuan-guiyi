  // 候选状态直接用中文，别让人对着 dead / empty 猜
  var REPO_STATUS = {
    alive: '可用', slow: '慢', empty: '空列表', timeout: '超时', dead: '不通',
    'api-degraded': '接口异常·站点可达',
    repaired: '已修好', pending: '待巡检', duplicate: '已存在'
  };

  // 制源预览落库的候选还没跑网络探活：说明识别次数/观察阶段，不伪造探活结论。
  function repoNote(c){
    var p = c.probe || {};
    if (c.imported && (!c.status || c.status === 'pending' || c.status === 'duplicate')) {
      return '已入库' + (c.importedAt ? ' · ' + fmtTime(c.importedAt) : '');
    }
    if ((c.origin === 'intake' || (!c.upstreamId && c.planId)) && (!p.status || c.status === 'pending')) {
      var streak = Number(c.streak) || 1;
      return '制源识别 ' + streak + ' 次' + (c.promotion === 'watching' ? ' · 观察中' : ' · 可入库');
    }
    if (c.status === 'alive' || c.status === 'slow' || c.status === 'repaired') {
      var bits = [];
      if (p.count) bits.push('探到 ' + p.count + ' 条');
      if (p.ms) bits.push(p.ms + 'ms');
      bits.push((STAGE_CN[p.stage] || p.stage || '首页') + '阶段通过');
      return bits.join(' · ');
    }
    if (c.status === 'api-degraded') {
      if (c.manualReview && c.manualReview.text) return String(c.manualReview.text).slice(0, 160);
      var h = p.http || {};
      var st = (h.home && h.home.status) || (h.media && h.media.status) || h.adapterHttpStatus || 0;
      var ms = (h.home && h.home.ms) || (h.media && h.media.ms) || p.ms || 0;
      return '站点有响应但接口失败' + (st ? ' · HTTP ' + st : '') + (ms ? ' · ' + ms + 'ms' : '');
    }
    if (p.error) return String(p.error).slice(0, 90);
    if (p.stage) return '卡在' + (STAGE_CN[p.stage] || p.stage);
    return '-';
  }

  var STAGE_CN = { init: '初始化', home: '首页', category: '分类', search: '搜索', detail: '详情', content: '正文', play: '播放' };

  // 来源徽标：同一条候选可能先来自上游、后被制源预览命中（origins/intakePlanIds 同时存在），
  // 两个标签都给；不新增表格列，直接挂在名称后面（page.html 结构不动）。
  function isIntakeCandidate(c){
    return c.origin === 'intake'
      || (!c.upstreamId && Boolean(c.planId))
      || (Array.isArray(c.intakePlanIds) && c.intakePlanIds.length > 0);
  }
  function originTags(c){
    var tags = [];
    var intakeStyle = 'color:#67e8f9;border-color:rgba(103,232,249,.45);background:rgba(34,211,238,.12);margin-left:6px;';
    var repoStyle = 'color:#c4b5fd;border-color:rgba(167,139,250,.45);background:rgba(139,92,246,.14);margin-left:6px;';
    if (isIntakeCandidate(c)) {
      tags.push(el('span', { class: 'tag', style: intakeStyle, text: '制源' }));
    }
    if (c.origin === 'repo' || c.upstreamId) {
      tags.push(el('span', { class: 'tag', style: repoStyle, text: '上游' }));
    }
    return tags;
  }

  // V35：入库质量预测。分数是启发式当前可用性分，不是校准概率；
  // 样本不足时只展示“无法评分”，绝不显示编造的数字。
  function qualityLine(c){
    var q = c.quality;
    if (!q) return null;
    var title = (q.reasons || []).join('\n');
    var text;
    var color = '';
    if (q.band === 'unknown' || q.score == null) {
      text = '7日存活预测：样本不足，暂不评分';
      color = '#94a3b8';
    } else {
      var label = ({ high: '较高', medium: '一般', low: '偏低' })[q.band] || q.band;
      text = '7日存活启发式分 ' + q.score + '（' + label + '）';
      if (q.band === 'low') color = '#fca5a5';
      else if (q.band === 'medium') color = '#fcd34d';
      else color = '#86efac';
    }
    if (c.promotionAdvice && c.promotionAdvice.suggestedManualReview) {
      text += ' · 建议人工复核';
    }
    return el('div', {
      class: 'sub',
      style: color ? 'color:' + color + ';' : '',
      title: title,
      text: text
    });
  }

  function loadRepo(){
    api('/api/v1/repo').then(function(d){
      // 工具栏给一个「待入库 N」：候选池在页面下半截，不同步一次很难知道有没有新东西
      var pendingBtn = $('#btnCandPending');
      if (pendingBtn) {
        var pending = Math.max(0, Number(d.candidates || 0) - Number(d.imported || 0));
        pendingBtn.textContent = '待入库 ' + pending;
        pendingBtn.disabled = !pending;
        pendingBtn.title = pending ? ('还有 ' + pending + ' 条候选未入库；点击直达候选池') : '候选池没有待入库条目';
      }
      var upBody = $('#upBody');
      upBody.replaceChildren();
      var ups = d.upstreams || [];
      if (!ups.length) upBody.append(el('tr', {}, [el('td', { colspan: '4', class: 'muted', text: '还没有上游，先添加一个' })]));
      ups.forEach(function(u){
        var sync = el('button', { class: 'btn mini', text: '同步', onclick: function(){
          busy(sync, true);
          api('/api/v1/repo/sync', { method: 'POST', body: { id: u.id, background: true } })
            .then(function(){ toast('已开始同步'); pollSync(); })
            .catch(fail).finally(function(){ busy(sync, false); });
        }});
        var del = el('button', { class: 'btn mini icon danger', text: '×', title: '删除这个源', onclick: function(){
          if (!confirm('删除上游「' + (u.name || u.url) + '」？已入库的源会保留。')) return;
          api('/api/v1/repo/upstreams/' + encodeURIComponent(u.id), { method: 'DELETE' })
            .then(function(){ loadRepo(); toast('已删除上游'); }).catch(fail);
        }});
        upBody.append(el('tr', {}, [
          // 最近同步塞进首列副行：手机上四列挤不进 390，砍成独列就只能横滑着找
          el('td', { class: 'l-name' }, [
            el('div', { text: u.name || u.url }),
            el('code', { class: 'muted', text: u.url }),
            el('div', { class: 'sub', text: '上次同步 ' + fmtTime(u.lastSync) })
          ]),
          el('td', { class: 'l-eng' }, [el('span', { class: 'tag', text: u.kind || 'json' })]),
          el('td', { class: 'muted l-type', text: (u.max || '-') + (u.pages ? ' / ' + u.pages + 'p' : '') }),
          el('td', { class: 'l-act' }, [el('div', { class: 'row' }, [sync, del])])
        ]));
      });
      var candBody = $('#candBody');
      var st = ($('#candStatus') || {}).value || '';
      return api('/api/v1/repo/candidates?limit=300' + (st ? '&status=' + encodeURIComponent(st) : '')).then(function(cands){
        candBody.replaceChildren();
        var cc = $('#candCount');
        // 只是「显示」多少，不是池子里的总数，别让人以为候选只有这些
        if (cc) cc.textContent = '显示 ' + cands.length + ' 条' + (st ? '（已筛选）' : '（最近同步的）');
        if (!cands.length) candBody.append(el('tr', {}, [el('td', { colspan: '5', class: 'muted', text: st ? '这个状态下没有候选' : '候选池是空的，同步上游后会出现' })]));
        cands.forEach(function(c){
          var imp = el('button', { class: 'btn mini', text: c.staged ? '入这条' : (c.imported ? '已入库' : '入库') });
          imp.disabled = !!c.imported;
          imp.addEventListener('click', function(){
            // api-degraded 未通过自动入库：人工点入时二次确认，并带显式 manual 标记。
            if (!c.staged && c.status === 'api-degraded'
              && !confirm('该源站点可达但接口失败，未通过自动入库。仍要人工入库吗？')) {
              return;
            }
            busy(imp, true);
            var importBody = (!c.staged && c.status === 'api-degraded') ? { manual: true } : undefined;
            var req = c.staged
              ? api('/api/v1/repo/staging/apply', { method: 'POST', body: { fps: [c.fp] } })
              : api('/api/v1/repo/candidates/' + encodeURIComponent(c.fp) + '/import', { method: 'POST', body: importBody });
            req.then(function(r){ log('入库：' + c.name, r); toast(c.staged ? '已从暂存入库' : '已入库'); loadRepo(); loadSources(); })
              .catch(fail).finally(function(){ busy(imp, false); });
          });
          var rep = el('button', { class: 'btn mini', text: '修复', onclick: function(){
            busy(rep, true);
            api('/api/v1/repo/candidates/' + encodeURIComponent(c.fp) + '/repair', { method: 'POST', body: { keyword: '测试' } })
              .then(function(r){ log('修复：' + c.name, r); toast(r.repaired ? '修复成功' : '未修好，看输出'); loadRepo(); })
              .catch(fail).finally(function(){ busy(rep, false); });
          }});
          var ign = el('button', { class: 'btn mini', text: '忽略', onclick: function(){
            api('/api/v1/repo/candidates/' + encodeURIComponent(c.fp) + '/ignore', { method: 'POST' })
              .then(function(){ loadRepo(); toast('已忽略'); }).catch(fail);
          }});
          var nameCell = [];
          if (c.staged) nameCell.push(el('input', { type: 'checkbox', class: 'stagePick', 'data-fp': c.fp, title: '勾选后点「入库勾选」' }));
          // 名称后挂来源徽标；fp 仍单独一行（排查重复指纹用）
          nameCell.push(el('div', { text: c.name || '(未命名)' }, originTags(c)));
          nameCell.push(el('code', { class: 'muted', text: c.fp }));
          var acts = c.staged ? [imp] : [imp, rep, ign];
          var statusText;
          if (c.staged) {
            statusText = '待入库';
          } else if (c.imported && (c.status === 'pending' || c.status === 'duplicate' || !REPO_STATUS[c.status])) {
            // 制源候选没有网络探活结论，入库后别一直显示「待巡检」
            statusText = '已入库';
          } else {
            statusText = REPO_STATUS[c.status] || c.status || '-';
          }
          var sourceNode;
          if (c.upstreamId) {
            sourceNode = el('div', { text: c.upstreamName || c.upstreamId, title: c.upstreamId });
          } else if (isIntakeCandidate(c)) {
            sourceNode = el('div', {
              text: '制源预览',
              title: c.planId ? ('计划 ' + String(c.planId).slice(0, 8)) : '制源预览落库'
            });
          } else {
            sourceNode = el('div', { class: 'muted', text: '-' });
          }
          var extraText = c.staged
            ? (c.wouldImport ? '探活通过，等待勾选入库' : repoNote(c))
            : repoNote(c);
          var extraNodes = [el('div', { class: 'sub', text: extraText }), qualityLine(c)].filter(Boolean);
          candBody.append(el('tr', {}, [
            el('td', { class: 'l-name' }, nameCell),
            el('td', { class: 'l-status' }, [el('span', { class: 'tag', text: statusText })]),
            el('td', { class: 'muted l-extra' }, extraNodes),
            el('td', { class: 'muted l-type' }, [sourceNode]),
            el('td', { class: 'l-act' }, [el('div', { class: 'row' }, acts)])
          ]));
        });
      });
    }).catch(fail);
  }
  function pollSync(){
    if (state.polling) return;
    state.polling = true;
    var tick = function(){
      api('/api/v1/repo/sync/status').then(function(s){
        var rep = s.lastReport;
        var watch = rep.watchingTotal !== undefined ? rep.watchingTotal : (rep.watching || 0);
        $('#syncState').textContent = s.syncing ? '同步中…' : (rep ? '上次：拉取 ' + rep.pulled + ' / 入库 ' + rep.imported + ' / 修复 ' + (rep.repaired || 0) + ' / 观察 ' + watch : '空闲');
        if (s.syncing) { setTimeout(tick, 1500); return; }
        state.polling = false;
        if (rep) { log('同步完成', rep); toast('同步完成：入库 ' + rep.imported); loadRepo(); loadSources(); }
      }).catch(function(){ state.polling = false; });
    };
    tick();
  }
  $('#btnSync').addEventListener('click', function(){
    var btn = this; busy(btn, true);
    api('/api/v1/repo/sync', { method: 'POST', body: { background: true } })
      .then(function(){ toast('已开始同步'); pollSync(); })
      .catch(fail).finally(function(){ busy(btn, false); });
  });
  $('#btnStatus').addEventListener('click', function(){ pollSync(); toast('已刷新'); });
  var diffBtn = $('#btnSyncDiff');
  if (diffBtn) diffBtn.addEventListener('click', function(){
    if (!confirm('同步预览会重新拉取上游并探活，结果落暂存、不直接入库；之后可逐条勾选入库。源多时可能要几十秒，继续？')) return;
    var btn = this; busy(btn, true); toast('正在生成同步暂存…');
    api('/api/v1/repo/sync', { method: 'POST', body: { staging: true, repair: false } })
      .then(function(r){
        log('同步暂存', r);
        var d = r.diff || {};
        toast('已暂存：新增 ' + (d.new || 0) + ' / 状态变化 ' + (d.changed || 0) + ' / 可入库 ' + (d.wouldImport || 0));
        $('#syncState').textContent = '暂存：新增 ' + (d.new || 0) + '，可入库 ' + (d.wouldImport || 0) + '，未写库';
        loadRepo();
      })
      .catch(fail).finally(function(){ busy(btn, false); });
  });
  var rbBtn = $('#btnSyncRollback');
  if (rbBtn) rbBtn.addEventListener('click', function(){
    var btn = this;
    api('/api/v1/repo/journal').then(function(j){
      var hist = (j.history || []).filter(function(x){ return x && !x.rolledBackAt; }).slice(0, 6);
      var at = '';
      if (hist.length > 1) {
        var lines = hist.map(function(x, i){ return (i + 1) + '. ' + fmtTime(x.at) + ' 入库 ' + (x.imported || 0) + ' 新增源 ' + ((x.addedSourceIds || []).length); });
        var pick = prompt('输入要回滚到的版本序号，留空=最近一次：\n' + lines.join('\n'));
        if (pick === null) return;
        if (pick && hist[Number(pick) - 1]) at = hist[Number(pick) - 1].at;
      } else if (!confirm('回滚最近一次同步？会还原同步前的候选与上游统计，并删除这次新增的源。')) {
        return;
      }
      busy(btn, true);
      api('/api/v1/repo/sync/rollback', { method: 'POST', body: at ? { at: at } : {} })
        .then(function(r){
          log('回滚同步', r);
          toast('已回滚：摘掉 ' + (r.removedSources || 0) + ' 个源' + (r.restored ? '，候选已还原' : '，快照缺失'));
          loadRepo(); loadSources();
        })
        .catch(fail).finally(function(){ busy(btn, false); });
    }).catch(fail);
  });
  $('#btnProbe').addEventListener('click', function(){
    var btn = this; busy(btn, true); toast('探活中，源多时要等一会');
    api('/api/v1/repo/probe', { method: 'POST', body: { keyword: '测试' } })
      .then(function(r){ log('全量探活', r); toast('探活完成'); loadSources(); })
      .catch(fail).finally(function(){ busy(btn, false); });
  });
  (function bindCandTools(){
    var sel = $('#candStatus');
    if (sel) sel.addEventListener('change', function(){ loadRepo(); });
    var pendingBtn = $('#btnCandPending');
    if (pendingBtn) pendingBtn.addEventListener('click', function(){
      // 先清筛选，否则「待入库 N」点进去可能仍被状态筛选挡住
      if (sel) sel.value = '';
      Promise.resolve(loadRepo()).then(function(){
        var cand = $('#candBody');
        var panel = cand ? cand.closest('.panel') : null;
        if (panel) panel.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }).catch(function(){});
    });
    var rp = $('#btnCandReprobe');
    if (rp) rp.addEventListener('click', function(){
      var btn = this;
      var st = ($('#candStatus') || {}).value || 'timeout';
      if (!confirm('按「' + (REPO_STATUS[st] || '超时') + '」把候选重探一遍？源多时要等一会。')) return;
      busy(btn, true); toast('重探中…');
      api('/api/v1/repo/candidates/reprobe', { method: 'POST', body: { statuses: [st], limit: 200 } })
        .then(function(r){
          log('重探候选', r);
          toast('重探 ' + r.total + ' 条，结论变了 ' + r.changed + ' 条，可用 ' + r.alive);
          loadRepo();
        }).catch(fail).finally(function(){ busy(btn, false); });
    });
    var ia = $('#btnCandImportAlive');
    if (ia) ia.addEventListener('click', function(){
      var btn = this; busy(btn, true);
      api('/api/v1/repo/candidates/import-alive', { method: 'POST', body: { limit: 300 } })
        .then(function(r){
          log('批量入库', r);
          toast('入库 ' + r.imported + ' / ' + r.total + (r.failed && r.failed.length ? '，失败 ' + r.failed.length : ''));
          loadRepo(); loadSources();
        }).catch(fail).finally(function(){ busy(btn, false); });
    });
    var sa = $('#btnStageApply');
    if (sa) sa.addEventListener('click', function(){
      var picks = Array.prototype.slice.call(document.querySelectorAll('.stagePick:checked')).map(function(x){ return x.getAttribute('data-fp'); });
      var btn = this; busy(btn, true);
      api('/api/v1/repo/staging/apply', { method: 'POST', body: picks.length ? { fps: picks } : {} })
        .then(function(r){
          log('暂存入库', r);
          toast('入库 ' + (r.applied || 0) + ' 条' + (r.failed ? '，失败 ' + r.failed : '') + (r.skipped ? '，剩余 ' + r.skipped : ''));
          loadRepo(); loadSources();
        }).catch(fail).finally(function(){ busy(btn, false); });
    });
    var sd = $('#btnStageDiscard');
    if (sd) sd.addEventListener('click', function(){
      if (!confirm('丢弃整批暂存？候选和已入库的源都不受影响。')) return;
      var btn = this; busy(btn, true);
      api('/api/v1/repo/staging/discard', { method: 'POST' })
        .then(function(r){ log('丢弃暂存', r); toast('已丢弃 ' + (r.discarded || 0) + ' 条'); loadRepo(); })
        .catch(fail).finally(function(){ busy(btn, false); });
    });
    var pr = $('#btnCandPrune');
    if (pr) pr.addEventListener('click', function(){
      var btn = this;
      if (!confirm('清掉候选池里「死的」条目？已入库的不受影响。')) return;
      busy(btn, true);
      api('/api/v1/repo/candidates/prune', { method: 'POST', body: { statuses: ['dead'] } })
        .then(function(r){ log('清理候选', r); toast('清掉 ' + r.removed + ' 条，剩 ' + r.left); loadRepo(); })
        .catch(fail).finally(function(){ busy(btn, false); });
    });
  })();

  $('#btnAddUp').addEventListener('click', function(){
    var btn = this, url = $('#upUrl').value.trim();
    if (!url) return toast('先填上游地址', true);
    var body = { url: url };
    if ($('#upKind').value) body.kind = $('#upKind').value;
    if ($('#upMax').value) body.max = Number($('#upMax').value);
    if ($('#upPages').value) body.pages = Number($('#upPages').value);
    busy(btn, true);
    api('/api/v1/repo/upstreams', { method: 'POST', body: body })
      .then(function(u){ log('添加上游', u); toast('已添加上游'); $('#upUrl').value = ''; loadRepo(); })
      .catch(fail).finally(function(){ busy(btn, false); });
  });

