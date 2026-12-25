  // ---------------- 猫源（CatVod / T3） ----------------
  // 325 个站点一次全塞进 DOM，手机上滚 16 屏还掉帧；50 个一页，翻页是纯本地切片
  var catState = { hosts: [], sites: [], probe: {}, q: '', order: 'speed', timer: null, page: 1, size: 50 };

  function catKey(x){ return x.hostId + '/' + x.key; }

  function loadCat(force){
    return api('/api/v1/cat').then(function(d){
      catState.hosts = d.hosts || [];
      renderCatHosts();
      return loadCatSites(force);
    }).catch(fail);
  }

  function loadCatSites(force){
    // 先拿探活结果（本地文件，秒回），再去拉站点表（要唤起子进程，慢得多）
    return api('/api/v1/cat/probe').then(function(p){
      catState.probe = {};
      (p.results || []).forEach(function(r){ if (r) catState.probe[r.hostId + '/' + r.key] = r; });
      catState.progress = p.progress || null;
      renderCatCount();
      return api('/api/v1/cat/sites' + (force ? '?force=1' : ''));
    }).then(function(d){
      catState.sites = d.sites || [];
      catState.raw = d.raw || catState.sites.length;
      renderCatSites();
      renderCatHosts();
      renderCatCount();
    }).catch(fail);
  }

  function renderCatCount(){
    var ok = 0, probed = 0;
    Object.keys(catState.probe).forEach(function(k){ if (catState.probe[k].ok) ok++; });
    probed = Object.keys(catState.probe).length;
    var el = $('#catCount');
    var raw = catState.raw || catState.sites.length;
    if (el) {
      el.textContent = catState.hosts.length + ' 个猫源 · ' + catState.sites.length + ' 站点'
        + (probed ? ' · 已测 ' + probed + ' · 可用 ' + ok : ' · 未探活');
      // 合并前的原始条数只放在 title 里，正文不再让「325 条 / 140 条镜像」抢注意力
      el.title = raw > catState.sites.length
        ? raw + ' 条原始记录，合并镜像去重后 ' + catState.sites.length + ' 条'
        : '共 ' + catState.sites.length + ' 条';
    }
    var st = $('#catState');
    if (st) st.textContent = catState.progress ? ('探活中 ' + catState.progress.done + '/' + catState.progress.total) : '';
  }

  function catShort(h){ return String(h || '').slice(0, 12); }
  function catFmtSize(n){
    n = Number(n) || 0;
    return n > 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB';
  }
  // 信任状态行 + 待放行摘要变更 + 可展开的放行历史。只做 JS 动态渲染，不改 page.html。
  function catTrustHtml(h){
    var t = h.trust;
    if (!t) return '';
    var html = '';
    if (t.pinned) {
      html += '<div class="meta" style="margin:4px 0;line-height:1.5" title="' + escHtml(t.sha256 || '') + '">'
        + '<span>信任 SHA256 <code>' + escHtml(catShort(t.sha256)) + '…</code></span>'
        + (t.md5 ? '<span>md5 ' + escHtml(catShort(t.md5)) + '</span>' : '')
        + '<span>' + escHtml(catFmtSize(t.size)) + '</span>'
        + '<span>钉于 ' + escHtml(agoText(t.pinnedAt)) + '</span>'
        + (t.urlHost ? '<span>' + escHtml(t.urlHost) + '</span>' : '')
        + '</div>';
    }
    if (t.pending && t.pending.message) {
      html += '<div class="err" style="margin:4px 0;white-space:normal">'
        + '⚠ 摘要变更待人工放行：' + escHtml(t.pending.message) + '</div>';
    }
    if (t.history && t.history.length) {
      var last = t.history[t.history.length - 1];
      var detail = t.history.map(function(x){
        return (x.at ? new Date(x.at).toLocaleString() : '')
          + ' [' + escHtml(x.by || '') + '] '
          + escHtml(x.fromSha256 ? catShort(x.fromSha256) : '?') + '→' + escHtml(x.toSha256 ? catShort(x.toSha256) : '?')
          + (x.reason ? '；原因：' + escHtml(x.reason) : '');
      }).join('\n');
      html += '<details style="margin:2px 0 6px">'
        + '<summary class="meta" style="cursor:pointer">放行历史 ' + t.history.length + ' 条'
        + (last && last.at ? '（最近 ' + escHtml(agoText(last.at)) + '）' : '') + '</summary>'
        + '<pre style="white-space:pre-wrap;word-break:break-all;font-size:11px;margin:6px 0;padding:6px;border:1px solid var(--line,#223);border-radius:6px">'
        + escHtml(detail) + '</pre></details>';
    }
    return html;
  }
  function catNeedsApproval(h){
    if (h.trust && h.trust.pending) return true;
    return /摘要|信任|放行|CAT_TRUST_MISMATCH/.test(h.lastError || '');
  }

  function renderCatHosts(){
    var box = $('#catHosts');
    if (!box) return;
    if (!catState.hosts.length) { box.innerHTML = '<div class="hint">还没有猫源，点「添加猫源」贴一个 index.js.md5 地址</div>'; return; }
    box.innerHTML = catState.hosts.map(function(h){
      // 「按需启动」不是错误状态，别用红色 bad，看着像挂了
      var hasErr = !!h.lastError;
      var cls = h.running ? (hasErr ? 'warn' : 'ok') : (h.enabled === false ? 'off' : 'idle');
      var txt = h.running ? (hasErr ? '有警告' : '运行中') : (h.enabled === false ? '已停用' : '按需启动');
      // 站点数是磁盘缓存的，进程没起也显示得出来；端口同理不写「—」而是「按需」
      var cached = catState.sites.filter(function(s){ return s.hostId === h.id; }).length;
      // 优先用源自己吐出来的条数（h.rawSites），去重归属数只在没拿到时兜底
      var mine = h.rawSites || cached;
      var needsApprove = catNeedsApproval(h);
      return '<div class="catcard" data-id="' + escHtml(h.id) + '">'
        + '<div class="hd"><b>' + escHtml(h.name) + '</b><span class="pill ' + cls + '">' + txt + '</span></div>'
        + '<div class="meta"><span>入口 /m/' + escHtml(h.id) + '</span><span>站点 ' + mine + '</span></div>'
        + '<div class="err" title="' + escHtml(h.lastError || '') + '">' + escHtml(h.lastError || '') + '</div>'
        + catTrustHtml(h)
        + '<div class="acts">'
        + (needsApprove ? '<button class="btn sm primary" data-act="approve">放行新版本</button>' : '')
        + '<button class="btn sm" data-act="restart">' + (h.running ? '重启' : '启动') + '</button>'
        + '<button class="btn sm" data-act="refresh">重下</button>'
        + '<button class="btn sm" data-act="toggle">' + (h.enabled === false ? '启用' : '停用') + '</button>'
        + '<button class="btn sm danger" data-act="remove">删除</button>'
        + '</div></div>';
    }).join('');
    box.querySelectorAll('.catcard').forEach(function(card){
      card.addEventListener('click', function(ev){
        var b = ev.target.closest('button[data-act]');
        if (!b) return;
        var id = card.getAttribute('data-id');
        var act = b.getAttribute('data-act');
        if (act === 'remove') {
          if (!confirm('删除猫源 ' + id + '？（不影响已导入的站点）')) return;
          busy(b, true);
          api('/api/v1/cat/hosts/' + encodeURIComponent(id), { method: 'DELETE' })
            .then(function(){ toast('已删除'); loadCat(); }).catch(fail).finally(function(){ busy(b, false); });
          return;
        }
        if (act === 'approve') {
          // 放行必须留原因；服务端也会再次校验非空并写 history。
          var reason = window.prompt('放行猫源新版本？请填写变更原因（将写入信任历史，留空或取消则不放行）：', '');
          if (reason === null) return;
          reason = String(reason || '').trim();
          if (!reason) { toast('必须填写放行原因'); return; }
          busy(b, true);
          api('/api/v1/cat/hosts/' + encodeURIComponent(id) + '/trust/approve', {
            method: 'POST', body: { reason: reason }
          }).then(function(r){
            toast(r.changed === false ? '摘要未变化，无需放行' : '已放行并重启猫源');
            log('猫源信任放行', r.trust);
            loadCat();
          }).catch(fail).finally(function(){ busy(b, false); });
          return;
        }
        busy(b, true);
        var body = act === 'toggle'
          ? { enabled: (catState.hosts.filter(function(x){ return x.id === id; })[0] || {}).enabled === false }
          : { action: act };
        api('/api/v1/cat/hosts/' + encodeURIComponent(id), { method: 'POST', body: body })
          .then(function(r){ toast(act === 'restart' ? '已重启' : (act === 'refresh' ? '已重新下载' : '已更新')); log('猫源操作', r); loadCat(); })
          .catch(fail).finally(function(){ busy(b, false); });
      });
    });
  }

  function catRows(){
    var q = (catState.q || '').toLowerCase();
    var list = catState.sites.filter(function(s){
      if (!q) return true;
      return (s.name + ' ' + s.key + ' ' + s.hostName + ' ' + s.hostId).toLowerCase().indexOf(q) >= 0;
    });
    var pr = catState.probe;
    list.sort(function(a, b){
      if (catState.order === 'name') return String(a.name).localeCompare(String(b.name), 'zh');
      if (catState.order === 'host') return String(a.hostId).localeCompare(String(b.hostId)) || String(a.name).localeCompare(String(b.name), 'zh');
      var pa = pr[catKey(a)], pb = pr[catKey(b)];
      var oa = pa ? (pa.ok ? 0 : 1) : 2, ob = pb ? (pb.ok ? 0 : 1) : 2;
      if (oa !== ob) return oa - ob;
      return (pa ? pa.ms : 9e9) - (pb ? pb.ms : 9e9);
    });
    return list;
  }

  function renderCatSites(){
    var body = $('#catBody');
    if (!body) return;
    var all = catRows();
    if (!all.length) { body.innerHTML = '<tr><td colspan="3" class="muted">没有站点</td></tr>'; renderCatPager(0, 1); return; }
    var pages = Math.max(1, Math.ceil(all.length / catState.size));
    if (catState.page > pages) catState.page = pages;
    if (catState.page < 1) catState.page = 1;
    var list = all.slice((catState.page - 1) * catState.size, catState.page * catState.size);
    body.innerHTML = list.map(function(s){
      var p = catState.probe[catKey(s)];
      var state = !p ? '<span class="cat-dot idle"></span><span class="cat-st">未测</span>'
        : p.ok ? '<span class="cat-dot ok"></span><span class="cat-st ok">可用</span><span class="cat-ms">' + (p.ms >= 15000 ? '超时' : p.ms + 'ms') + '</span>'
        : '<span class="cat-dot bad" title="' + escHtml(p.err || '') + '"></span><span class="cat-st bad">不通</span><span class="cat-ms">' + (p.ms >= 15000 ? '超时' : p.ms + 'ms') + '</span>';
      return '<tr>'
        + '<td class="c-name">' + escHtml(s.name) + '</td>'
        + '<td class="c-eng"><span class="cat-host">' + escHtml(s.hostName) + '</span><code>' + escHtml(s.key) + '</code></td>'
        + '<td class="c-status">' + state + '</td>'
        + '</tr>';
    }).join('');
    renderCatPager(all.length, pages);
  }

  function renderCatPager(total, pages){
    var pg = $('#catPager');
    if (!pg) return;
    if (total <= catState.size) { pg.innerHTML = '<span class="muted">共 ' + total + ' 个站点</span>'; return; }
    pg.innerHTML = '<span class="muted">共 ' + total + ' 个 · 第 ' + catState.page + ' / ' + pages + ' 页</span>'
      + '<button class="btn sm" data-pg="prev"' + (catState.page <= 1 ? ' disabled' : '') + '>上一页</button>'
      + '<button class="btn sm" data-pg="next"' + (catState.page >= pages ? ' disabled' : '') + '>下一页</button>';
  }

  (function bindCat(){
    var q = $('#catQ');
    if (q) q.addEventListener('input', function(){ catState.q = q.value.trim(); catState.page = 1; renderCatSites(); });

    var order = $('#catOrder');
    if (order) order.addEventListener('change', function(){ catState.order = order.value; catState.page = 1; renderCatSites(); });

    var pager = $('#catPager');
    if (pager) pager.addEventListener('click', function(ev){
      var b = ev.target.closest('button[data-pg]');
      if (!b || b.disabled) return;
      catState.page += b.getAttribute('data-pg') === 'next' ? 1 : -1;
      renderCatSites();
      var box = $('#catTable');
      if (box) box.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });

    var tg = $('#btnCatToggle');
    if (tg) tg.addEventListener('click', function(){
      var p = $('#catAddPanel');
      p.style.display = p.style.display === 'none' ? '' : 'none';
    });

    var add = $('#btnCatAdd');
    if (add) add.addEventListener('click', function(){
      var url = ($('#catUrl') || {}).value || '';
      if (!url.trim()) return toast('先贴地址');
      busy(add, true);
      api('/api/v1/cat/hosts', { method: 'POST', body: { url: url.trim(), name: ($('#catName') || {}).value || '' } })
        .then(function(){ toast('已添加，正在下载校验…'); $('#catUrl').value = ''; loadCat(true); })
        .catch(fail).finally(function(){ busy(add, false); });
    });

    var probe = $('#btnCatProbe');
    if (probe) probe.addEventListener('click', function(){
      busy(probe, true);
      api('/api/v1/cat/probe', { method: 'POST', body: { background: true } })
        .then(function(){ toast('探活已开始，结果按速度排'); pollCat(); })
        .catch(fail).finally(function(){ busy(probe, false); });
    });

    var imp = $('#btnCatImport');
    if (imp) imp.addEventListener('click', function(){
      busy(imp, true);
      api('/api/v1/cat/import', { method: 'POST', body: { onlyOk: true } })
        .then(function(r){
          if (!r.imported && r.total) return toast('没有可导入的站点：先点「全部探活」，跑完再导入可用', true);
          toast('已导入 ' + r.imported + ' / ' + r.total + ' 个站点');
          loadSources();
        })
        .catch(fail).finally(function(){ busy(imp, false); });
    });
  })();

  function pollCat(){
    if (catState.timer) clearInterval(catState.timer);
    catState.timer = setInterval(function(){
      api('/api/v1/cat/probe').then(function(p){
        catState.probe = {};
        (p.results || []).forEach(function(r){ if (r) catState.probe[r.hostId + '/' + r.key] = r; });
        catState.progress = p.progress || null;
        renderCatSites();
        renderCatCount();
        if (!p.progress && (p.results || []).length) { clearInterval(catState.timer); catState.timer = null; toast('探活完成'); }
      }).catch(function(){});
    }, 3000);
  }

  loadSources();
