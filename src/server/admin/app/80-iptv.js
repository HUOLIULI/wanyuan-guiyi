  // ---------------- IPTV 直播 ----------------
  var tvState = { sources: [], channels: [], stats: null, polling: false, q: '', shown: 80, onlyOk: false };

  function fmtKbps(v){
    if (v === null || v === undefined || !isFinite(v)) return '-';
    return v >= 1000 ? (Math.round(v / 100) / 10) + ' Mbps' : v + ' kbps';
  }
  function fmtMs(v){ return (v === null || v === undefined || !isFinite(v)) ? '-' : Math.round(v) + 'ms'; }

  function loadTv(){
    api('/api/v1/iptv').then(function(d){
      tvState.stats = d;
      tvState.sources = d.sources || [];
      renderTvSources();
      renderTvLinks();
      return loadTvChannels();
    }).catch(fail);
  }

  function loadTvChannels(keepMore){
    if (!keepMore) tvState.shown = 80;
    var q = '/api/v1/iptv/channels?limit=2000'
      + (tvState.q ? '&q=' + encodeURIComponent(tvState.q) : '')
      + (tvState.onlyOk ? '&only=ok' : '');
    return api(q).then(function(d){
      tvState.channels = d.items || [];
      tvState.total = d.total || 0;
      renderTvChannels();
      renderTvCount();
    });
  }

  function renderTvCount(){
    var st = tvState.stats || {};
    var c = $('#tvCount');
    if (!c) return;
    var probed = st.probed || 0;
    var alive = st.aliveLines || 0;
    var lines = st.lines || 0;
    // 分母写总线路数、括号里写已测：两条线并排时（「467 条线路」和「可用 68/435」）
    // 分母对不上，看着像数据错了。ffmpeg 协议那几条本来就不参与测速。
    var txt = (st.sourceCount || 0) + ' 个上游 · ' + (st.channels || 0) + ' 个频道 · '
      + lines + ' 条线路 · 可用 ' + alive + ' 条';
    if (probed) {
      txt += '（已测 ' + probed + '，' + Math.round((alive / probed) * 100) + '%）';
      if (probed < lines) txt += '，另有 ' + (lines - probed) + ' 条未测/需 mpv';
    }
    c.textContent = txt;
    // 手机上这行本来就要折，时间戳放上去会折成两行；宽屏才补
    if (st.lastProbeAt) c.append(el('span', { class: 'only-wide', text: ' · 最后测速 ' + fmtTime(st.lastProbeAt) }));
  }

  function renderTvSources(){
    var body = $('#tvBody');
    if (!body) return;
    body.replaceChildren();
    var list = tvState.sources;
    var empty = $('#tvEmpty');
    var wrap = $('#tvSrcWrap');
    if (empty) empty.hidden = !!list.length;
    if (wrap) wrap.hidden = !list.length;
    if (!list.length){
      body.append(el('tr', {}, [el('td', { colspan: '5', class: 'muted', text: '还没有 IPTV 源。点「添加源」，贴一个 m3u 或 txt 的直链（例如频道表仓库的 raw 地址）。' })]));
      return;
    }
    list.forEach(function(s){
      var sw = el('input', { type: 'checkbox' });
      sw.checked = !!s.enabled;
      sw.addEventListener('change', function(){
        api('/api/v1/iptv/sources/' + encodeURIComponent(s.id), { method: 'POST', body: { enabled: sw.checked } })
          .then(function(){ toast(sw.checked ? '已启用' : '已停用'); loadTv(); })
          .catch(function(e){ sw.checked = !sw.checked; fail(e); });
      });
      var speed = s.bestKbps ? fmtKbps(s.bestKbps) : (s.probed ? '无可用' : '未测');
      var refresh = el('button', { class: 'btn mini', text: '重拉', onclick: function(){
        busy(refresh, true);
        api('/api/v1/iptv/sources/' + encodeURIComponent(s.id), { method: 'POST', body: { action: 'refresh' } })
          .then(function(r){ toast('已重拉：' + (r.channels || 0) + ' 个频道'); loadTv(); })
          .catch(fail).finally(function(){ busy(refresh, false); });
      }});
      var probe = el('button', { class: 'btn mini', text: '测速', onclick: function(){
        busy(probe, true);
        api('/api/v1/iptv/probe', { method: 'POST', body: { ids: [s.id], force: true, background: true } })
          .then(function(){ toast('开始测速'); pollTvProbe(); })
          .catch(fail).finally(function(){ busy(probe, false); });
      }});
      var del = el('button', { class: 'btn mini icon danger', text: '×', title: '删掉这个上游', onclick: function(){
        if (!confirm('删除 IPTV 源「' + s.name + '」？频道表会立即消失。')) return;
        api('/api/v1/iptv/sources/' + encodeURIComponent(s.id), { method: 'DELETE' })
          .then(function(){ toast('已删除'); loadTv(); }).catch(fail);
      }});
      body.append(el('tr', {}, [
        el('td', { class: 'l-name' }, [
          el('div', { text: s.name }),
          el('code', { class: 'muted', text: s.url }),
          el('div', { class: 'sub', text: '上次拉取 ' + fmtTime(s.lastSync) + (s.error ? ' · ' + s.error : '') })
        ]),
        el('td', { class: 'l-eng', text: s.channels + ' 频道' }),
        el('td', { class: 'l-type muted', text: s.lines + ' 线路' }),
        el('td', { class: 'l-status' }, [
          el('span', { class: 'badge ' + (s.error ? 'bad' : (s.enabled ? 'ok' : 'muted')), text: s.error ? '拉取失败' : (s.enabled ? '启用' : '已停用') }),
          el('div', { class: 'q' }, [
            el('span', { class: s.alive ? 'ok' : 'muted', text: '可用 ' + (s.alive || 0) + '/' + (s.probed || 0) }),
            el('span', { class: s.bestKbps ? 'ok' : 'muted', text: speed })
          ])
        ]),
        // 开关和按钮放一起：只有几个上游，不需要单独一列，手机上也能一行点完
        el('td', { class: 'l-act' }, [
          el('div', { class: 'row' }, [el('label', { class: 'sw' }, [sw, el('i')]), refresh, probe, del])
        ])
      ]));
    });
  }

  function renderTvChannels(){
    var body = $('#chBody');
    if (!body) return;
    body.replaceChildren();
    var shown = tvState.shown || 80;
    var list = tvState.channels.slice(0, shown);
    var cnt = $('#chCount');
    if (cnt) cnt.textContent = tvState.channels.length
      ? '显示 ' + list.length + ' / ' + tvState.channels.length + ' 个频道'
      : '';
    var more = $('#btnChMore');
    if (more) more.style.display = tvState.channels.length > shown ? '' : 'none';
    if (!list.length){
      body.append(el('tr', {}, [el('td', { colspan: '5', class: 'muted', text: tvState.q ? '没搜到频道，换个词试试。' : '还没有频道。先添加一个 IPTV 源。' })]));
      return;
    }
    list.forEach(function(c){
      var best = c.all && c.all[0];
      var mark;
      if (!best) mark = el('span', { class: 'muted', text: '未测' });
      else if (best.skipped) mark = el('span', { class: 'badge', text: 'ffmpeg', title: best.note || '需要 mpv 内核' });
      else if (best.ok === false) mark = el('span', { class: 'badge bad', text: '不通' });
      else if (best.ok === null || best.ok === undefined) mark = el('span', { class: 'muted', text: '未测' });
      else if (c.bestKbps) mark = el('span', { class: 'q' }, [
        el('span', { class: 'ok', text: fmtKbps(c.bestKbps) }),
        el('span', { class: 'muted', text: fmtMs(c.bestTtfb) })
      ]);
      else mark = el('span', { class: 'q' }, [
        el('span', { class: 'ok', text: '通' }),
        el('span', { class: 'muted', text: fmtMs(c.bestTtfb) })
      ]);
      var copy = el('button', { class: 'btn mini ghost ch-copy', text: '复制', title: '复制最快线路地址', onclick: function(){
        copyText(c.fastest, '已复制最快线路');
      }});
      body.append(el('tr', {}, [
        el('td', { class: 'l-name' }, [
          el('div', { class: 'ch-name' }, [
            // 没台标也留个占位块，否则有台标的行会整体右移，一列名字看着参差不齐
            c.logo ? el('img', { class: 'ch-logo', src: c.logo, alt: '', loading: 'lazy',
              onerror: function(e){ e.target.replaceWith(el('span', { class: 'ch-logo ph' })); } })
              : el('span', { class: 'ch-logo ph' }),
            el('span', { text: c.name })
          ]),
          el('code', { class: 'muted', text: c.fastest })
        ]),
        // 分组徽章本身就是筛选入口：436 个台里想只看「央视频道」，点一下比翻下拉快
        el('td', { class: 'l-eng' }, [el('span', {
          class: 'tag clickable', text: c.group, title: '只看「' + c.group + '」',
          onclick: function(){
            if (c.group === '未分组') return;
            var q = $('#tvQ');
            if (q) q.value = c.group;
            tvState.q = c.group;
            tvState.shown = 80;
            loadTvChannels();
            toast('只看「' + c.group + '」');
          }
        })]),
        el('td', { class: 'l-type muted', text: c.alive + '/' + c.lines }),
        el('td', { class: 'l-status' }, [mark]),
        el('td', { class: 'l-act' }, [el('div', { class: 'row' }, [copy])])
      ]));
    });
  }

  function renderTvLinks(){
    var box = $('#tvLinks');
    if (!box) return;
    var order = ($('#tvOrder') && $('#tvOrder').value) || 'speed';
    var suffix = order === 'name' ? '?order=name' : '';
    var rows = [
      ['全部频道 · txt', '/tv/all.txt' + suffix, 'DIYP / TVBox'],
      ['全部频道 · m3u', '/tv/all.m3u' + suffix, 'Kodi / PotPlayer / 手机播放器'],
      ['仅可用线路 · txt', '/tv/all.txt?only=ok', '只留测速通过的，壳子里不翻死台'],
      ['电视源包 · DSPlayer', '/tv/plugin.json', '源管理 → 电视源，装了就绕开手动源覆盖']
    ];
    tvState.sources.forEach(function(s){
      rows.push([s.name + ' · txt', '/tv/' + encodeURIComponent(s.id) + '.txt', s.channels + ' 频道']);
    });
    box.replaceChildren();
    rows.forEach(function(r){
      var full = absUrl(r[1]);
      var btn = copyBtn(full, '复制');
      box.append(el('div', { class: 'grid2', style: 'grid-template-columns:1fr auto;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)' }, [
        el('div', {}, [
          el('div', { text: r[0] }),
          el('code', { class: 'muted', text: full }),
          el('span', { class: 'muted', text: '　' + r[2] })
        ]),
        btn
      ]));
    });
  }

  function pollTvProbe(){
    if (tvState.polling) return;
    tvState.polling = true;
    var tick = function(){
      api('/api/v1/iptv/probe/status').then(function(s){
        var st = $('#tvState');
        var btn = $('#btnTvProbe');
        if (st) st.textContent = s.running
          ? '测速中 ' + s.done + '/' + s.total + ' · 可用 ' + s.ok + ' · 失败 ' + s.failed
          : (s.total ? '上次测速：' + s.ok + '/' + s.total + ' 可用' : '');
        if (btn) {
          btn.disabled = !!s.running;
          if (s.running) btn.textContent = '测速 ' + s.done + '/' + s.total;
          else if (btn.textContent.indexOf('测速 ') === 0) btn.textContent = '全部测速';
        }
        if (s.running) { setTimeout(tick, 1200); return; }
        tvState.polling = false;
        if (s.total) { toast('测速完成：' + s.ok + '/' + s.total + ' 可用'); loadTv(); }
      }).catch(function(){ tvState.polling = false; });
    };
    tick();
  }

  (function bindTv(){
    var q = $('#tvQ');
    if (q) {
      var qTimer;
      q.addEventListener('input', function(){
        clearTimeout(qTimer);
        qTimer = setTimeout(function(){ tvState.q = q.value.trim(); loadTvChannels(); }, 260);
      });
    }
    var order = $('#tvOrder');
    if (order) order.addEventListener('change', renderTvLinks);

    var onlyOk = $('#tvOnlyOk');
    if (onlyOk) onlyOk.addEventListener('change', function(){
      tvState.onlyOk = onlyOk.checked;
      loadTvChannels();
    });
    var more = $('#btnChMore');
    if (more) more.addEventListener('click', function(){
      tvState.shown = (tvState.shown || 80) + 80;
      renderTvChannels();
    });

    // IPTV 三块：上游源 / 频道 / 播放地址。一页堆三个表能拉两屏，
    // 但人一次只想看一件事
    var tvSub = $('#tvSub');
    if (tvSub) {
      tvSub.addEventListener('click', function(ev){
        var b = ev.target.closest('button[data-sub]');
        if (!b) return;
        var k = b.getAttribute('data-sub');
        Array.prototype.forEach.call(tvSub.querySelectorAll('button'), function(x){ x.classList.toggle('on', x === b); });
        ['src', 'ch', 'out'].forEach(function(key){
          var pane = $('#tv-' + key);
          if (pane) pane.classList.toggle('on', key === k);
        });
      });
    }

    function openTvAdd(force){
      var p = $('#tvAddPanel');
      if (!p) return;
      var open = force === true ? true : force === false ? false : p.style.display === 'none';
      p.style.display = open ? 'block' : 'none';
      if (open) {
        var input = $('#tvUrl');
        if (input) setTimeout(function(){ input.focus(); }, 50);
      }
    }

    var btnAdd = $('#btnTvToggle');
    if (btnAdd) btnAdd.addEventListener('click', function(){ openTvAdd(); });

    var emptyAdd = $('#btnTvEmptyAdd');
    if (emptyAdd) emptyAdd.addEventListener('click', function(){ openTvAdd(true); });

    var emptyReload = $('#btnTvEmptyReload');
    if (emptyReload) emptyReload.addEventListener('click', function(){
      toast('重新读取频道表…');
      loadTv();
    });

    var a = $('#btnTvAdd');
    if (a) a.addEventListener('click', function(){
      var url = $('#tvUrl').value.trim();
      if (!url) return toast('先贴一个播放列表地址', true);
      busy(a, true); toast('拉取中…');
      api('/api/v1/iptv/sources', { method: 'POST', body: { url: url, name: $('#tvName').value.trim() } })
        .then(function(r){
          toast('已入库：' + r.channels + ' 个频道 / ' + r.lines + ' 条线路');
          log('IPTV 入库', r);
          $('#tvUrl').value = '';
          $('#tvName').value = '';
          $('#tvAddPanel').style.display = 'none';
          loadTv();
        })
        .catch(fail).finally(function(){ busy(a, false); });
    });

    var p = $('#btnTvProbe');
    if (p) p.addEventListener('click', function(){
      busy(p, true);
      api('/api/v1/iptv/probe', { method: 'POST', body: { force: false, background: true } })
        .then(function(r){ toast('开始测速：' + (r.total || 0) + ' 条线路'); pollTvProbe(); })
        .catch(fail).finally(function(){ busy(p, false); });
    });

    var rf = $('#btnTvRefresh');
    if (rf) rf.addEventListener('click', function(){
      busy(rf, true); toast('重拉全部上游…');
      api('/api/v1/iptv/refresh', { method: 'POST', body: {} })
        .then(function(r){ log('IPTV 全部重拉', r); toast('重拉完成'); loadTv(); })
        .catch(fail).finally(function(){ busy(rf, false); });
    });
  })();

