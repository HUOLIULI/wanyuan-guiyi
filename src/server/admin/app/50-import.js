  function toggleImport(){
    var p = $('#importPanel');
    if (!p) return;
    p.classList.toggle('hidden');
    if (!p.classList.contains('hidden')) p.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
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

  function loadSubs(){
    var body = $('#subBody');
    if (!body) return;
    api('/api/v1/subs').then(function(d){
      var subs = (d && d.subs) || [];
      var st = $('#subState');
      if (st) st.textContent = subs.length ? (d.status.enabled + ' 条启用 · 上次同步 ' + agoText(d.status.lastRun)) : '';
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
        return '<tr data-id="' + escHtml(x.id) + '">'
          + '<td class="c-name">' + escHtml(x.name) + '<div class="muted mono" style="font-size:11px">' + escHtml(x.url) + '</div></td>'
          + '<td class="c-eng"><span class="tag">' + escHtml(x.lastKind || x.board || 'auto') + '</span></td>'
          + '<td class="c-type muted">' + agoText(x.lastSync) + '</td>'
          + '<td class="c-status">' + pill + '</td>'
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

  // 批量启用/停用只作用于「当前筛选结果」：251 条源在手机上一条条点开关不现实，
  // 而停用又是一个必须成批做的动作（内容不合规的源要一次扫掉）。
  function bulkSet(on){
    var list = state.visible || [];
    if (!list.length) return toast('筛选中没有源', true);
    var targets = list.filter(function(e){ return (e.enabled !== false) !== on; });
    if (!targets.length) return toast(on ? '筛选中都已是启用状态' : '筛选中都已是停用状态', true);
    if (!confirm((on ? '启用' : '停用') + '筛选中 ' + targets.length + ' 条源？\n（已经在目标状态的不动，共 ' + list.length + ' 条在筛选结果里）')) return;
    var btn = on ? $('#btnBulkOn') : $('#btnBulkOff');
    busy(btn, true);
    var done = 0, failed = 0;
    function step(){
      var e = targets[done];
      if (!e) return Promise.resolve();
      return api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'PATCH', body: { enabled: on } })
        .then(function(){ e.enabled = on; })
        .catch(function(){ failed += 1; })
        .then(function(){ done += 1; if (done % 10 === 0 || done === targets.length) toast('已处理 ' + done + ' / ' + targets.length); return step(); });
    }
    step().then(function(){
      renderSources();
      log((on ? '批量启用' : '批量停用') + '：成功 ' + (targets.length - failed) + ' 条' + (failed ? '，失败 ' + failed + ' 条' : ''), { total: targets.length });
      toast((on ? '已启用 ' : '已停用 ') + (targets.length - failed) + ' 条', !!failed);
    }).finally(function(){ busy(btn, false); });
  }
  $('#btnBulkOn').addEventListener('click', function(){ bulkSet(true); });
  $('#btnBulkOff').addEventListener('click', function(){ bulkSet(false); });

