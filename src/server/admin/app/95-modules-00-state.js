  // ---------------- 模块 ----------------
  // 合并进来的项目全都挂在这里：一个大模块套若干子模块，每个子模块能单独停、单独卸。
  // 这一页只做三件事：看清谁在跑、把它启停、不要了就卸掉。
  var modState = { data: null, filter: '', busy: false, open: {}, sig: '' };

  function modBadge(status){
    var map = {
      running: ['ok', '运行中'],
      ready: ['muted', '已就绪'],
      starting: ['warn', '启动中'],
      disabled: ['muted', '未启用'],
      'need-deps': ['warn', '缺依赖'],
      unsupported: ['warn', '当前设备不支持'],
      missing: ['bad', '缺文件'],
      error: ['bad', '出错']
    };
    var m = map[status] || ['muted', status || '未知'];
    return el('span', { class: 'badge ' + m[0], text: m[1] });
  }

  function modKindTag(kind){
    var t = { native: '内置', service: '子服务', binary: '二进制' }[kind] || kind || '';
    return el('span', { class: 'tag', text: t });
  }

  /** 状态签名：只有会影响卡片内容的东西变了才重画，日志/展开不丢。 */
  function modSig(d){
    var out = [];
    (d.modules || []).forEach(function(root){
      out.push(root.id + ':' + root.status);
      (root.children || []).forEach(function(m){
        var u = m.upstream || {};
        out.push(m.id + ':' + m.status + ':' + (m.sourceCount || 0) + ':' + (m.error || '') + ':' + (m.webEntry || '') +
          ':' + (u.status || '') + ':' + (u.latestShort || '') + ':' + (u.autoApply ? '1' : '0') + ':' + (u.conflictCount || 0) + ':' + (u.localDiff || 0));
      });
    });
    // 回收站变化也要触发重画：否则卸载后卡片消失、再重装时列表不回来
    (d.trash || []).forEach(function(t){ out.push('trash:' + t.id + ':' + (t.trash || '')); });
    return out.join('|');
  }

  /** 轮询前把用户正在看的日志/展开状态摘下来，换完数据再挂回去。 */
  function modUiState(d){
    var keep = {};
    (d && d.modules || []).forEach(function(root){
      (root.children || []).forEach(function(m){
        if (m._logsOpen || m._logs) keep[m.id] = { open: m._logsOpen, logs: m._logs };
      });
    });
    return keep;
  }

  function loadModules(opts){
    var host = $('#modTree');
    if (modState.busy) return Promise.resolve();
    modState.busy = true;
    if (host) host.setAttribute('data-loading', '1');
    var ui = modUiState(modState.data);
    return api('/api/v1/modules').then(function(data){
      var sig = modSig(data);
      Object.keys(ui).forEach(function(id){
        (data.modules || []).forEach(function(root){
          (root.children || []).forEach(function(m){
            if (m.id === id) { m._logsOpen = ui[id].open; m._logs = ui[id].logs; }
          });
        });
      });
      var changed = sig !== modState.sig;
      modState.data = data;
      modState.sig = sig;
      // 轮询时状态没变就不重画，避免每 10 秒把用户展开的卡片和日志合上
      if (changed || (opts && opts.force)) {
        renderModules();
        renderOutlets();
        renderLaunch();
      } else {
        renderOutlets();
      }
    }).catch(function(err){
      if (host) host.textContent = '模块系统没有启动：' + (err.message || err);
    }).finally(function(){
      modState.busy = false;
      if (host) host.removeAttribute('data-loading');
    });
  }

  /** 顶部聚合：运行数字、两个出口、快捷入口都在一块里，不再各占一段。 */
  function renderOutlets(){
    var d = modState.data;
    if (!d) return;
    var st = d.channels || {};
    var pure = st.pure || { enabled: true };
    var adult = st.adult || { enabled: false };
    var stats = (d.summary || {}).channels || {};
    var sum = d.summary || {};
    var sw = $('#adultSw');
    if (sw) sw.checked = !!adult.enabled;
    var hint = $('#adultHint');
    if (hint) {
      hint.textContent = adult.enabled ? '已开放' : '关闭';
      hint.title = adult.enabled ? '仅圣人出口可见' : (adult.reason || '需启用圣人模块');
    }
    var pc = $('#pureCount'); if (pc) pc.textContent = stats.pure != null ? stats.pure + ' 源' : '-';
    var ac = $('#adultCount'); if (ac) ac.textContent = stats.adult != null ? stats.adult + ' 源' : '-';
    var pe = $('#outletPure'); if (pe) pe.classList.toggle('off', !pure.enabled);
    var ae = $('#outletAdult'); if (ae) ae.classList.toggle('off', !adult.enabled);
    var total = $('#modStatTotal'); if (total) total.textContent = sum.total != null ? sum.total : '-';
    var enabled = $('#modStatEnabled'); if (enabled) enabled.textContent = sum.enabled != null ? sum.enabled : '-';
    var running = $('#modStatRunning'); if (running) running.textContent = sum.running != null ? sum.running : '-';
    var errors = $('#modStatError');
    if (errors) {
      errors.textContent = sum.error != null ? sum.error : '-';
      errors.classList.toggle('bad', !!sum.error);
    }
    var s = $('#modSummary');
    if (s) s.textContent = '10 秒自动刷新';
  }

  // 启动台图标：Phosphor regular，24 视框以内联 SVG 放，不额外拉图标字体
  var LC_ICONS = {
    book: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M232,48H160a40,40,0,0,0-32,16A40,40,0,0,0,96,48H24a8,8,0,0,0-8,8V200a8,8,0,0,0,8,8H96a24,24,0,0,1,24,24,8,8,0,0,0,16,0,24,24,0,0,1,24-24h72a8,8,0,0,0,8-8V56A8,8,0,0,0,232,48ZM96,192H32V64H96a24,24,0,0,1,24,24V200A39.81,39.81,0,0,0,96,192Zm128,0H160a39.81,39.81,0,0,0-24,8V88a24,24,0,0,1,24-24h64Z"/></svg>',
    play: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M232.4,114.49,88.32,26.35a16,16,0,0,0-16.2-.3A15.86,15.86,0,0,0,64,39.87V216.13A15.94,15.94,0,0,0,80,232a16.07,16.07,0,0,0,8.36-2.35L232.4,141.51a15.81,15.81,0,0,0,0-27ZM80,215.94V40l143.83,88Z"/></svg>',
    film: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M232,216H183.36A103.95,103.95,0,1,0,128,232H232a8,8,0,0,0,0-16ZM40,128a88,88,0,1,1,88,88A88.1,88.1,0,0,1,40,128Zm88-24a24,24,0,1,0-24-24A24,24,0,0,0,128,104Zm0-32a8,8,0,1,1-8,8A8,8,0,0,1,128,72Zm24,104a24,24,0,1,0-24,24A24,24,0,0,0,152,176Zm-32,0a8,8,0,1,1,8,8A8,8,0,0,1,120,176Zm56-24a24,24,0,1,0-24-24A24,24,0,0,0,176,152Zm0-32a8,8,0,1,1-8,8A8,8,0,0,1,176,120ZM80,104a24,24,0,1,0,24,24A24,24,0,0,0,80,104Zm0,32a8,8,0,1,1,8-8A8,8,0,0,1,80,136Z"/></svg>',
    music: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M210.3,56.34l-80-24A8,8,0,0,0,120,40V148.26A48,48,0,1,0,136,184V98.75l69.7,20.91A8,8,0,0,0,216,112V64A8,8,0,0,0,210.3,56.34ZM88,216a32,32,0,1,1,32-32A32,32,0,0,1,88,216ZM200,101.25l-64-19.2V50.75L200,70Z"/></svg>'
  };

  /** 已就绪的前端做成启动台：不用展开卡片，也不用量端口，点一下就到。 */
  function renderLaunch(){
    var host = $('#modLaunch');
    var d = modState.data;
    if (!host || !d) return;
    var shortNames = {
      jdd: '聚多多', music: '曲库后端',
      musicbox: '多平台音乐', hongguo: '短剧网关', danmu: '弹幕接口'
    };
    // 前端入口固定放最前：阅读前端已下线，只留音乐成品页，不能再把 /app/ 标成「阅读」。
    // 后面再把所有已就绪的子服务列出来；没有 webEntry 的（短剧网关/弹幕）落到接口根。
    var items = [
      { name: '万源前端 · 音乐', short: '音乐', path: '/app/#music', desc: '聚合音源 · 换源 · 歌词', icon: 'music' }
    ];
    (d.modules || []).forEach(function(root){
      (root.children || []).forEach(function(m){
        if (!m.installed || !isLive(m) || m.kind === 'native') return;
        // 音乐只走万源前端：LX / musicbox 的后端保留，但不再把它们的原版网页
        // 暴露成入口，避免同一件事出现两个界面。
        if (m.id === 'music' || m.id === 'musicbox') return;
        var entry = m.webEntry || ('/m/' + m.id + '/');
        items.push({
          name: m.name,
          short: shortNames[m.id] || m.name,
          path: entry,
          desc: m.webEntry ? m.id : '接口',
          icon: m.id === 'music' || m.id === 'musicbox' ? 'music'
            : (m.id === 'hongguo' || m.id === 'danmu' ? 'film'
              : (m.id === 'jdd' ? 'play' : 'book'))
        });
      });
    });
    host.replaceChildren();
    host.hidden = !items.length;
    var wrap = $('#modLaunchWrap');
    if (wrap) wrap.hidden = !items.length;
    items.forEach(function(it){
      var dot = el('span', { class: 'lc-dot' });
      dot.innerHTML = LC_ICONS[it.icon] || LC_ICONS.book;
      host.append(el('a', {
        class: 'launchcard', href: withToken(it.path), target: '_blank', rel: 'noopener',
        title: it.name + ' · ' + it.path
      }, [
        dot,
        el('span', { class: 'lc-txt' }, [
          el('b', { text: it.short || it.name }),
          el('em', { text: it.desc })
        ]),
        el('span', { class: 'lc-arrow', text: '›' })
      ]));
    });
  }
