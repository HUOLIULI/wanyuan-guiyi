  function toggleImport(force){
    var p = $('#importPanel');
    if (!p) return;
    var open = force === true ? true : force === false ? false : p.classList.contains('hidden');
    p.classList.toggle('hidden', !open);
    if (open) p.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
  // 影视源页的「导入影视源」也走这一份面板，避免同一套导入能力两处实现
  window.__wyImportPanel = toggleImport;
  $('#btnImportToggle').addEventListener('click', toggleImport);
  // 面板展开后占满一屏，得给一个明确的退出口：再点「导入源」也能收，但不像
  var closeImport = $('#btnImportClose');
  if (closeImport) closeImport.addEventListener('click', function(){
    var p = $('#importPanel');
    if (p) p.classList.add('hidden');
  });
  // Esc 收起：粘完 JSON 手还在键盘上，不用再去够按钮
  document.addEventListener('keydown', function(ev){
    if (ev.key !== 'Escape') return;
    var p = $('#importPanel');
    if (p && !p.classList.contains('hidden')) p.classList.add('hidden');
  });
  // ---------------- 订阅 ----------------

  // 订阅退避倒计时：nextRetryAt 是毫秒时间戳；未到点显示「X 后再试」，已过期给「即将重试」。
  function untilRetryText(ts){
    var diff = Number(ts) - Date.now();
    if (!isFinite(diff) || diff <= 0) return '即将可重试';
    var mins = Math.ceil(diff / 60000);
    if (mins < 60) return mins + ' 分钟';
    var hours = Math.floor(mins / 60);
    if (hours < 48) return hours + ' 小时';
    return Math.round(hours / 24) + ' 天';
  }

  function loadSubs(){
    var body = $('#subBody');
    if (!body) return;
    api('/api/v1/subs').then(function(d){
      var subs = (d && d.subs) || [];
      var st = $('#subState');
      if (st) {
        var backoff = Number(d.status && d.status.backoff) || 0;
        st.textContent = subs.length
          ? (d.status.enabled + ' 条启用 · 上次同步 ' + agoText(d.status.lastRun)
            + (backoff ? ' · ' + backoff + ' 条退避中' : ''))
          : '';
      }
      var sm = $('#subSummary');
      if (sm) {
        var latest = subs.map(function(x){ return x.lastSync; }).filter(Boolean).sort().pop();
        sm.textContent = subs.length
          ? (subs.length + ' 条 · ' + d.status.enabled + ' 启用 · 最近同步 ' + agoText(latest))
          : '把地址记下来，每 12 小时自动再拉一次';
      }
      if (!subs.length) { body.innerHTML = '<tr><td colspan="5" class="muted">还没有订阅，贴一个地址在上面</td></tr>'; return; }
      body.innerHTML = subs.map(function(x){
        var pill = x.error ? '<span class="pill bad" title="' + escHtml(x.error) + '">失败</span>'
          : (x.lastCount ? '<span class="pill ok">' + x.lastCount + ' 条</span>' : '<span class="pill">待同步</span>');
        // 连败与退避倒计时：failCount/nextRetryAt 由服务端 refresh-history 统一维护。
        var failCount = Number(x.failCount) || 0;
        var retrying = Number(x.nextRetryAt) > Date.now();
        var failLine = '';
        if (failCount > 0) {
          var retryText = retrying
            ? ' / 约 ' + untilRetryText(x.nextRetryAt) + '后再试'
            : ' / 等待下一轮刷新';
          failLine = '<div class="muted sub-fail" title="' + escHtml(x.error || '') + '" '
            + 'style="font-size:11px;margin-top:3px' + (retrying ? ';color:#e6c07b' : '') + '">'
            + '连败 ' + failCount + ' 次' + retryText + '</div>';
        }
        return '<tr data-id="' + escHtml(x.id) + '">'
          + '<td class="c-name">' + escHtml(x.name) + '<div class="muted mono" style="font-size:11px">' + escHtml(x.url) + '</div></td>'
          + '<td class="c-eng"><span class="tag">' + escHtml(x.lastKind || x.board || 'auto') + '</span></td>'
          + '<td class="c-type muted">' + agoText(x.lastSync) + '</td>'
          + '<td class="c-status">' + pill + failLine + '</td>'
          + '<td class="c-act"><div class="row">'
          + '<button class="btn sm" data-act="refresh">刷新</button>'
          + '<button class="btn sm" data-act="toggle">' + (x.enabled === false ? '启用' : '停用') + '</button>'
          + '<button class="btn sm danger" data-act="remove">删除</button>'
          + '</div></td></tr>';
      }).join('');
      body.querySelectorAll('tr[data-id]').forEach(function(tr){
        tr.addEventListener('click', function(ev){
          var b = ev.target.closest('button[data-act]');
          if (!b) return;
          var id = tr.getAttribute('data-id'), act = b.getAttribute('data-act');
          busy(b, true);
          var req = act === 'remove'
            ? api('/api/v1/subs/' + encodeURIComponent(id), { method: 'DELETE' })
            : api('/api/v1/subs/' + encodeURIComponent(id), { method: 'POST', body: act === 'refresh' ? { action: 'refresh' } : { enabled: b.textContent.indexOf('启用') >= 0 } });
          req.then(function(r){ log('订阅' + act, r); toast('已' + ({ refresh: '刷新', toggle: '切换', remove: '删除' }[act])); loadSubs(); loadSources(); })
            .catch(fail).finally(function(){ busy(b, false); });
        });
      });
    }).catch(function(e){
      body.innerHTML = '<tr><td colspan="5" class="muted">' + escHtml(e.message || '读取失败') + '</td></tr>';
    });
  }

  (function bindSubs(){
    var add = $('#btnSubAdd');
    if (add) add.addEventListener('click', function(){
      var url = ($('#subUrl') || {}).value || '';
      if (!url.trim()) return toast('先贴地址');
      busy(add, true); toast('正在拉取…');
      api('/api/v1/subs', { method: 'POST', body: { url: url.trim(), name: ($('#subName') || {}).value || '' } })
        .then(function(r){
          toast(r.ok ? ('订阅已加入，拉到 ' + (r.count || 0) + ' 条') : ('已记录，但拉取失败：' + (r.error || '')), !r.ok);
          $('#subUrl').value = ''; if ($('#subName')) $('#subName').value = '';
          loadSubs(); loadSources();
        })
        .catch(fail).finally(function(){ busy(add, false); });
    });
    var all = $('#btnSubAll');
    if (all) all.addEventListener('click', function(){
      busy(all, true); toast('全部刷新中…');
      api('/api/v1/subs/refresh', { method: 'POST', body: {} })
        .then(function(r){ log('订阅全部刷新', r); toast('刷新完成：' + r.ok + ' 成功 / ' + r.bad + ' 失败'); loadSubs(); loadSources(); })
        .catch(fail).finally(function(){ busy(all, false); });
    });
    loadSubs();
  })();


  // 「导入影视源」这个按钮由 30-tvbox 接管，打开的是影视源专用表单；
  // 这里再绑一次会让两个面板同时弹出

  // 批量启停/改分类只保留源池一处：源仓库这里不再维护第二套逻辑，直接把人送过去。
  // #sources 深链本身不变，从旧地址进来仍能看到本页和这个入口。
  var goPoolBulk = $('#btnGoPoolBulk');
  if (goPoolBulk) goPoolBulk.addEventListener('click', function(){
    if (typeof window.__wyShowTab === 'function') window.__wyShowTab('pool');
    else location.hash = '#pool';
    var bar = $('#poolBulkOn');
    if (bar) setTimeout(function(){ bar.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 60);
  });

