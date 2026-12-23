  function renderModules(){
    var host = $('#modTree');
    var d = modState.data;
    if (!host || !d) return;
    host.replaceChildren();
    (d.modules || []).forEach(function(root){
      if (!modMatches(root)) return;
      var box = el('div', { class: 'modcard' }, [
        el('div', { class: 'modcardhead' }, [
          el('div', {}, [
            el('b', { text: root.name }),
            el('span', { class: 'mono muted', text: ' ' + root.id })
          ]),
          modBadge(root.status),
          el('span', { class: 'spacer' }),
          el('span', { class: 'muted', text: (root.children || []).length + ' 个子模块' })
        ]),
        el('p', { class: 'hint', text: root.desc || '' })
      ]);
      // 按分组分块：内核 / 内容源 / 增强服务 / 设备插件 / 圣人专区。
      // 多个模块平铺时，「源包」和「子服务」混在一起看不出层次，这就是「分类很杂」的由来。
      var rows = el('div', { class: 'modrows' });
      var groups = (d.groups || []);
      var buckets = new Map();
      (root.children || []).forEach(function(m){
        if (!modMatches(m)) return;
        var g = m.group || '';
        if (!buckets.has(g)) buckets.set(g, []);
        buckets.get(g).push(m);
      });
      var order = groups.map(function(g){ return g.id; });
      var keys = [...buckets.keys()].sort(function(a, b){
        var ia = order.indexOf(a), ib = order.indexOf(b);
        return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
      });
      keys.forEach(function(key){
        var meta = groups.filter(function(g){ return g.id === key; })[0] || { label: key || '其他', desc: '' };
        rows.append(el('div', { class: 'modgroup', title: meta.desc || '' }, [
          el('b', { text: meta.label }),
          el('span', { text: buckets.get(key).length + ' 个' })
        ]));
        buckets.get(key).forEach(function(m){ rows.append(modRow(m)); });
      });
      box.append(rows);
      host.append(box);
    });
    // 回收站：卸载时包没有删，只是移出了加载根。没有这块，用户只能看到模块消失，
    // 页面上的“可重装”就是一句空话。重装走既有 POST /modules/install。
    var trash = d.trash || [];
    if (trash.length) {
      var trows = el('div', { class: 'modrows' });
      trash.forEach(function(t){
        var btn = el('button', { class: 'btn mini primary', text: '重装' });
        btn.addEventListener('click', function(){ modReinstall(t, btn); });
        var when = t.uninstalledAt ? ' · 卸载于 ' + fmtTime(t.uninstalledAt) : '';
        trows.append(el('div', { class: 'modrow' }, [
          el('div', { class: 'modhead' }, [
            el('div', {}, [
              el('b', { text: t.name || t.id }),
              el('span', { class: 'mono muted', text: ' ' + t.id })
            ]),
            el('span', { class: 'badge muted', text: '已卸载' }),
            el('span', { class: 'spacer' }),
            btn
          ]),
          el('div', { class: 'modmeta muted', text: '模块包在回收站' + when + '；重装会从 .trash 搬回并尝试启用' })
        ]));
      });
      host.append(el('div', { class: 'modcard' }, [
        el('div', { class: 'modcardhead' }, [
          el('b', { text: '回收站' }),
          el('span', { class: 'muted', text: trash.length + ' 个可重装模块' })
        ]),
        el('p', { class: 'hint', text: '卸载只停服务、摘源、把包移出加载根；这里可以原样搬回来。' }),
        trows
      ]));
    }
    if (!host.childNodes.length) {
      host.append(el('div', { class: 'muted', text: '没有匹配的模块' }));
    }
  }

  (function bindModules(){
    // 行内「更多」菜单：点空白或按 Esc 收起，避免多个菜单同时开着挡住下一行
    document.addEventListener('click', function(e){
      document.querySelectorAll('.modmore[open]').forEach(function(d){
        if (!d.contains(e.target)) d.open = false;
      });
    });
    document.addEventListener('keydown', function(e){
      if (e.key !== 'Escape') return;
      document.querySelectorAll('.modmore[open]').forEach(function(d){ d.open = false; });
    });
    var q = $('#modQ');
    if (q) q.addEventListener('input', function(){ modState.filter = q.value; renderModules(); });
    var r = $('#btnModReload');
    if (r) r.addEventListener('click', function(){ busy(r, true); loadModules().finally(function(){ busy(r, false); }); });
    var scan = $('#btnModScan');
    if (scan) scan.addEventListener('click', function(){
      busy(scan, true);
      api('/api/v1/modules/scan', { method: 'POST', body: {} })
        .then(function(out){
          var n = (out.added || []).length;
          if (n) {
            toast('发现 ' + n + ' 个新项目，已登记；确认无误后点「启用」');
            log('扫描新项目', out);
          } else {
            toast('没有发现新项目；把 Node 项目目录放进 apps/local 后再试');
          }
          return loadModules();
        })
        .catch(fail)
        .finally(function(){ busy(scan, false); });
    });
    var all = $('#btnModStartAll');
    if (all) all.addEventListener('click', function(){
      var list = [];
      (modState.data && modState.data.modules || []).forEach(function(root){
        (root.children || []).forEach(function(m){
          // 「全部启动」只拉起常规服务：圣人模块要单独开（它同时是出口闸门），
          if (m.channel === 'adult' || m.kind === 'binary' || m.supported === false) return;
          if (m.installed && (m.status === 'disabled' || m.status === 'error')) list.push(m);
        });
      });
      if (!list.length) { toast('没有需要启动的模块'); return; }
      busy(all, true);
      Promise.all(list.map(function(m){
        return api('/api/v1/modules/' + encodeURIComponent(m.id) + '/enable', { method: 'POST', body: {} }).catch(function(){ return null; });
      })).then(function(){ toast('已发起启动 ' + list.length + ' 个模块'); return loadModules(); })
        .finally(function(){ busy(all, false); });
    });

    var sw = $('#adultSw');
    if (sw) sw.addEventListener('change', function(){
      var on = sw.checked;
      if (on && !confirm('打开圣人出口？\n\n只有在圣人模块正常运行后才会生效；关闭时出口直接 403。')) {
        sw.checked = false;
        return;
      }
      api('/api/v1/channels/adult', { method: 'POST', body: { enabled: on } })
        .then(function(){ toast(on ? '正在启用圣人出口…' : '已关闭圣人出口'); return loadModules(); })
        .catch(function(err){ sw.checked = !on; fail(err); });
    });

    // 只在这一页、页面可见、没有展开菜单时轮询：模块进程会在后台自己重启，
    // 用户切回来看到的应该是最新状态，而不是十分钟前的「运行中」。
    setInterval(function(){
      var view = $('#view-modules');
      if (!view || !view.classList.contains('on')) return;
      if (document.visibilityState !== 'visible') return;
      if (modState.busy || document.querySelector('details.advmenu[open]')) return;
      loadModules();
    }, 10000);
  })();
