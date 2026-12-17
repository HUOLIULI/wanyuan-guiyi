  // ── 外部接口（嗷呜 / CatVod 配置） ───────────────────────────────
  // 这里不启动进程，也不导入假源：一份配置里有几十个 csp 站点，
  // 先把它当“接口”看清楚——格式、站点数、直播数、spider 是 JS 还是 dex。
  var epState = { items: [], stats: null, audit: null, loading: false };

  var EP_ROLE_CLASS = { 主接口: 'main', 凯速: 'speed', 防失联: 'home' };
  var EP_FORMAT = { 'png-config': 'PNG 配置', 'json-config': 'JSON 配置', homepage: '发布页', 'png-image': '图片' };

  function epFormat(x){
    if (!x.checkedAt) return '未检测';
    return EP_FORMAT[x.format] || x.format || '未知';
  }

  function epCompat(x){
    if (!x.checkedAt) return { cls: '', text: '未检测', title: '点右侧「检测」拉一次配置' };
    if (x.compatible) return { cls: 'ok', text: '可执行', title: x.spiderReason || 'spider 是 JS，可交给猫源宿主' };
    if (x.format === 'homepage') return { cls: 'off', text: '发布页', title: '只用于找入口，不是播放接口' };
    if (x.runtime === 'android-dex') return { cls: 'warn', text: '需 Dex', title: (x.spiderReason || 'spider 是 Android dex，Node 宿主不能执行') + '；可点「导出」给 TVBox / 影视仓运行' };
    return { cls: 'warn', text: '不兼容', title: x.spiderReason || x.error || '未识别的配置' };
  }

  function renderEndpoints(){
    var box = $('#gwList');
    if (!box) return;
    var st = epState.stats || {};
    var count = $('#gwCount');
    if (count) {
      count.textContent = (st.total || 0) + ' 个接口 · 已测 ' + (st.checked || 0)
        + ' · 可执行 ' + (st.compatible || 0)
        + (st.exportable ? ' · 可导出 ' + st.exportable : '')
        + (st.sites ? ' · 站点 ' + st.sites : '');
    }
    if (!epState.items.length) {
      box.innerHTML = '<div class="hint">没有外部接口</div>';
      return;
    }
    box.innerHTML = epState.items.map(function(x){
      var c = epCompat(x);
      var role = String(x.role || '');
      var roleCls = EP_ROLE_CLASS[role] || '';
      var meta = [];
      if (x.checkedAt) {
        meta.push(epFormat(x));
        meta.push((x.siteCount || 0) + ' 站点');
        if (x.liveCount) meta.push((x.liveCount || 0) + ' 直播');
        if (x.spiderKind) meta.push('spider: ' + x.spiderKind);
        if (x.ms) meta.push(x.ms + 'ms');
      } else {
        meta.push('还没检测');
      }
      return '<div class="gwrow" data-id="' + escHtml(x.id) + '">'
        + '<div class="gwlead"><span class="gwrole ' + roleCls + '">' + escHtml(role || '接口') + '</span>'
        + '<div class="gwname"><b>' + escHtml(x.name) + '</b><span class="gwurl" title="' + escHtml(x.url) + '">' + escHtml(x.url) + '</span></div></div>'
        + '<div class="gwmeta">' + meta.map(function(m){ return '<span>' + escHtml(m) + '</span>'; }).join('') + '</div>'
        + '<div class="gwstate"><span class="pill ' + c.cls + '" title="' + escHtml(c.title) + '">' + c.text + '</span>'
        + (x.siteCount && x.spider ? '<button class="btn mini ghost" data-act="tvbox" title="导出成 TVBox / 影视仓配置；dex spider 由壳子执行">导出</button>' : '')
        + '<button class="btn mini ghost" data-act="check">检测</button></div>'
        + '</div>';
    }).join('');
    box.querySelectorAll('.gwrow').forEach(function(row){
      var id = row.getAttribute('data-id');
      var b = row.querySelector('button[data-act="check"]');
      if (b) b.addEventListener('click', function(){
        busy(b, true);
        api('/api/v1/endpoints/check', { method: 'POST', body: { id: id } })
          .then(function(){ return loadEndpoints(true); })
          .then(function(){ return loadCompat(); })
          .catch(fail).finally(function(){ busy(b, false); });
      });
      var ex = row.querySelector('button[data-act="tvbox"]');
      if (ex) ex.addEventListener('click', function(){
        busy(ex, true);
        api('/api/v1/endpoints/' + encodeURIComponent(id) + '/tvbox')
          .then(function(r){
            var text = JSON.stringify(r.config, null, 2);
            var url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
            var a = document.createElement('a');
            a.href = url;
            a.download = (r.id || 'endpoint') + '-tvbox.json';
            document.body.append(a);
            a.click();
            a.remove();
            setTimeout(function(){ URL.revokeObjectURL(url); }, 1500);
            toast('已导出 ' + (r.name || id) + '：' + r.siteCount + ' 站点' + (r.liveCount ? ' / ' + r.liveCount + ' 直播' : ''));
          })
          .catch(fail).finally(function(){ busy(ex, false); });
      });
    });
    renderAudit();
  }

  function renderAudit(){
    var box = $('#gwAudit');
    if (!box) return;
    var a = epState.audit;
    if (!a) { box.hidden = true; return; }
    var issues = Array.isArray(a.issues) ? a.issues : [];
    if (!issues.length) {
      box.hidden = false;
      box.innerHTML = '<b>兼容性</b><span class="muted">没发现未兼容的格式</span>';
      return;
    }
    var pending = issues.filter(function(it){ return it.level === 'bad' || it.level === 'warn'; }).length;
    box.hidden = false;
    box.innerHTML = '<details class="gwaudit-fold"><summary class="gwaudit-h"><b>源兼容性</b><span class="muted">'
      + (pending ? pending + ' 类待处理' : '没有待处理项') + ' · 共 ' + issues.length + ' 类</span></summary>'
      + '<div class="gwaudit-list">' + issues.map(function(it){
        var names = (it.items || []).slice(0, 3).map(function(x){ return x.name || x.id; }).filter(Boolean);
        var more = (it.items || []).length > names.length ? ' 等 ' + it.items.length + ' 条' : '';
        return '<div class="gwissue ' + escHtml(it.level || '') + '"><details><summary><span class="dot"></span><b>'
          + escHtml(it.title) + (it.count ? ' · ' + it.count : '') + '</b></summary><div class="gwissue-body">'
          + '<p>' + escHtml(it.detail) + '</p>'
          + (names.length ? '<p class="gwissue-names">' + escHtml(names.join('、') + more) + '</p>' : '')
          + '</div></details></div>';
      }).join('') + '</div></details>';
  }

  function loadEndpoints(quiet){
    if (!quiet) epState.loading = true;
    return api('/api/v1/endpoints').then(function(d){
      epState.items = d.items || [];
      epState.stats = d.stats || {};
      renderEndpoints();
      return d;
    }).catch(function(err){
      var box = $('#gwList');
      if (box) box.innerHTML = '<div class="hint">外部接口加载失败：' + escHtml(err.message || String(err)) + '</div>';
    }).finally(function(){ epState.loading = false; });
  }

  function loadCompat(){
    return api('/api/v1/compat').then(function(d){
      epState.audit = d;
      renderAudit();
      return d;
    }).catch(function(){ /* 审计失败不挡接口表 */ });
  }

  (function bindEndpoints(){
    var all = $('#btnGwCheck');
    if (all) all.addEventListener('click', function(){
      busy(all, true);
      api('/api/v1/endpoints/check', { method: 'POST', body: {} })
        .then(function(){ return loadEndpoints(true); })
        .then(function(){ return loadCompat(); })
        .then(function(){ toast('接口已检测'); })
        .catch(fail).finally(function(){ busy(all, false); });
    });
    loadEndpoints();
    loadCompat();
  })();
