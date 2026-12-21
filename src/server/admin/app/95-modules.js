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
    // 前端入口固定放最前：阅读和音乐是成品页面，不该只在模块树里翻。
    // 后面再把所有已就绪的子服务列出来；没有 webEntry 的（短剧网关/弹幕）落到接口根。
    var items = [
      { name: '万源前端 · 阅读', short: '阅读', path: '/app/', desc: 'Legado 书源', icon: 'book' },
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

  function modMatches(m){
    var kw = modState.filter.trim().toLowerCase();
    if (!kw) return true;
    return ((m.id || '') + ' ' + (m.name || '') + ' ' + (m.tags || []).join(' ')).toLowerCase().indexOf(kw) >= 0;
  }

  function modToggle(m){
    if (m.status === 'starting') { toast('正在启动，稍等一下'); return; }
    var on = isLive(m);
    var path = '/api/v1/modules/' + encodeURIComponent(m.id) + (on ? '/disable' : '/enable');
    return api(path, { method: 'POST', body: {} })
      .then(function(){ toast((on ? '已停用 ' : '已启用 ') + m.name); return loadModules(); })
      .catch(fail);
  }

  /** 动作里的 logs 不再只是清单上的一个词：点开就在卡片里看，出问题不用去翻服务器终端。 */
  function modLogs(m, btn){
    if (m._logsOpen) {
      m._logsOpen = false;
      renderModules();
      return;
    }
    busy(btn, true);
    api('/api/v1/modules/' + encodeURIComponent(m.id) + '/actions/logs', { method: 'POST', body: {} })
      .then(function(r){
        m._logs = (r && r.logs) || [];
        m._logsOpen = true;
        renderModules();
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }

  /** 重拉子服务的源清单：上游加了/删了源，不用停启模块。 */
  function modResync(m, btn){
    busy(btn, true);
    api('/api/v1/modules/' + encodeURIComponent(m.id) + '/actions/resync-sources', { method: 'POST', body: {} })
      .then(function(r){
        toast('已重并入：' + r.total + ' 条（纯净 ' + r.pure + ' · 圣人 ' + r.adult + '）');
        return loadModules();
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }

  /** 上游：检查只读，更新只替换本地没改过的文件。 */
  function modUpstreamCheck(m, btn){
    busy(btn, true);
    api('/api/v1/modules/' + encodeURIComponent(m.id) + '/upstream/check', { method: 'POST', body: {} })
      .then(function(u){
        var msg = u.status === 'behind' ? '发现新提交 ' + (u.latestShort || '') : (u.status === 'current' ? '已是最新' : '已绑定上游');
        toast(m.name + '：' + msg);
        return loadModules();
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }

  function modUpstreamUpdate(m, btn){
    var u = m.upstream || {};
    var extra = u.conflictCount ? '\n\n有 ' + u.conflictCount + ' 个本地改过的文件会原样保留，不会被上游覆盖。' : '';
    var body = u.mirror
      ? '这是源库镜像：会用上游覆盖 plugin/sources 与 runtime，本地手改不会保留。\n更新前会停服务，失败自动回滚。'
      : '只替换本地没改过的文件；更新前会停服务，完成后自动拉起。';
    if (!confirm('从 ' + (u.label || '上游') + ' 更新「' + m.name + '」？\n\n' + body + extra)) return;
    busy(btn, true);
    api('/api/v1/modules/' + encodeURIComponent(m.id) + '/upstream/update', { method: 'POST', body: {} })
      .then(function(r){
        var res = r.result || {};
        toast(res.message || '更新完成');
        if (res.needsInstall) toast('package.json 有变化，依赖可能需要在模块目录执行 npm install', true);
        return loadModules();
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }

  function modUpstreamAuto(m, on){
    api('/api/v1/modules/' + encodeURIComponent(m.id) + '/upstream/auto', { method: 'POST', body: { enabled: on } })
      .then(function(){
        toast(on ? (m.upstream && m.upstream.mirror ? '已打开自动更新：上游源库会覆盖本地源库' : '已打开自动更新：只在无冲突时落盘') : '已关闭自动更新');
        return loadModules();
      })
      .catch(function(err){ fail(err); return loadModules(); });
  }

  function upstreamText(u){
    if (!u) return '';
    if (u.status === 'error') return '上游检查失败：' + (u.error || '');
    if (u.kind === 'data') return '仅跟踪上游动态，不覆盖本地代码';
    if (!u.baselineCommit) return '已配置上游，尚未检查';
    if (u.mirror) {
      if (u.status === 'behind') return '上游源库有新提交 ' + (u.latestShort || '') + '（当前基线 ' + (u.baselineShort || '') + '）；更新会用上游覆盖源库';
      if (u.status === 'modified') return '源库与上游有 ' + u.localDiff + ' 个差异；更新会用上游覆盖源库';
      return '已绑定源库 · 当前最新 ' + (u.latestShort || u.baselineShort || '');
    }
    if (u.status === 'behind') return '上游有新提交 ' + (u.latestShort || '') + '（当前基线 ' + (u.baselineShort || '') + '）';
    if (u.status === 'modified') return '已绑定基线 ' + (u.baselineShort || '') + ' · 本地改动 ' + u.localDiff + ' 个（不会被覆盖）';
    return '已绑定 · 当前最新 ' + (u.latestShort || u.baselineShort || '');
  }

  function modUninstall(m){
    var extra = m.channel === 'adult' ? '\n圣人出口会一起关掉。' : '';
    var n = m.sourceCount || 0;
    if (!confirm('卸载「' + m.name + '」？\n\n会停掉它的服务，并从源表摘掉 ' + n + ' 条源，模块包移入回收站（可重装）。' + extra)) return;
    api('/api/v1/modules/' + encodeURIComponent(m.id), { method: 'DELETE' })
      .then(function(r){ toast('已卸载 ' + m.name + '，摘掉 ' + ((r && r.sources) || []).length + ' 个源'); return loadModules(); })
      .catch(fail);
  }

  /** 单个包直接导入：包清单已经列在面板里，不需要再弹 prompt 让人背 id。 */
  function modImportOne(m, pack){
    toast('导入中：' + (pack.label || pack.id));
    return api('/api/v1/modules/' + encodeURIComponent(m.id) + '/actions/import-pack', { method: 'POST', body: { pack: pack.id } })
      .then(function(r){
        toast((pack.label || pack.id) + '：新增 ' + r.imported + ' 条，重复 ' + (r.duplicated || 0));
        log('导入源包 ' + pack.id, r);
        return loadModules();
      })
      .catch(fail);
  }

  function modImportPack(m){
    var packs = m.packs || [];
    if (!packs.length) { toast('这个模块没有源包可导入', true); return; }
    var labels = packs.map(function(p, i){ return (i + 1) + '. ' + (p.label || p.id) + ' (' + p.id + ')'; }).join('\n');
    var pick = prompt('要导入哪个源包？填序号或 id：\n\n' + labels, packs.length === 1 ? packs[0].id : '');
    if (!pick) return;
    var pack = /^\d+$/.test(pick) ? (packs[Number(pick) - 1] || {}).id : pick;
    if (!pack) return;
    toast('导入中：' + pack);
    api('/api/v1/modules/' + encodeURIComponent(m.id) + '/actions/import-pack', { method: 'POST', body: { pack: pack } })
      .then(function(r){
        toast('导入完成：' + r.imported + ' 个源，重复 ' + (r.duplicated || 0));
        log('导入源包 ' + pack, r);
        return loadModules();
      })
      .catch(fail);
  }

  /** 行内二级菜单：低频/破坏性动作收在这里，主行只留当前最该点的按钮。 */
  function modActionMenu(items){
    var menu = el('div', { class: 'modmenu' });
    items.filter(Boolean).forEach(function(btn){ menu.append(btn); });
    if (!menu.childNodes.length) return null;
    return el('details', { class: 'modmore' }, [
      el('summary', { class: 'btn mini', text: '更多' }),
      menu
    ]);
  }

  /** 抖音扫码登录：管理台里扫一次，短剧网关自己落 Cookie，T4 客户端立刻可用。
   *  不用去翻上游“手机遥控”页，也不用从浏览器手抄 Cookie。 */
  function openDouyinLogin(onDone){
    var old = document.querySelector('dialog.dy-modal');
    if (old) old.remove();
    var dlg = el('dialog', { class: 'dy-modal', 'aria-label': '抖音扫码登录' });
    dlg.innerHTML = '<div class="dy-head">' +
      '<div><span class="dy-kicker">DOUYIN LOGIN</span><b>抖音扫码登录</b><span>扫一次，短剧搜索和播放共用这份登录态</span></div>' +
      '<button class="btn mini ghost" type="button" data-dy="close">关闭</button></div>' +
      '<div class="dy-body">' +
      '<div class="dy-qrbox"><img alt="抖音登录二维码" data-dy="qr"><span class="dy-qrload" data-dy="load">正在启动浏览器，生成二维码…</span></div>' +
      '<div class="dy-state" data-dy="state">准备中</div>' +
      '<p class="dy-help">打开抖音 App → 左上角「扫一扫」→ 确认登录。若抖音要求身份验证，弹窗会自动换成刷脸验证码；登录态只保存在本机短剧网关，不上传第三方。</p>' +
      '<div class="dy-acts"><button class="btn mini" type="button" data-dy="refresh">刷新二维码</button>' +
      '<button class="btn mini ghost" type="button" data-dy="manual">手动导入 Cookie</button></div>' +
      '<div class="dy-manual" data-dy="manualbox" hidden>' +
      '<textarea data-dy="raw" spellcheck="false" placeholder="粘贴 Cookie-Editor JSON、Cookie 字符串，或浏览器 Copy as cURL"></textarea>' +
      '<div class="dy-acts"><button class="btn mini primary" type="button" data-dy="import">导入</button>' +
      '<span class="muted">只在自动扫码不可用时使用</span></div></div></div>';
    document.body.append(dlg);
    var q = function(sel){ return dlg.querySelector(sel); };
    var img = q('[data-dy="qr"]');
    var load = q('[data-dy="load"]');
    var state = q('[data-dy="state"]');
    var manualBox = q('[data-dy="manualbox"]');
    var stopped = false;
    var timer = null;
    function setState(text, tone){
      state.textContent = text;
      state.className = 'dy-state' + (tone ? ' ' + tone : '');
    }
    function showQr(src){
      if (!src) return;
      img.src = src;
      img.classList.add('on');
      load.hidden = true;
    }
    function showManual(msg){
      manualBox.hidden = false;
      if (msg) setState(msg, 'warn');
    }
    function finish(account){
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      setState(account ? ('已登录：' + account) : '登录成功，短剧源已可用', 'ok');
      toast('抖音已登录，短剧搜索已恢复');
      if (typeof onDone === 'function') onDone(account || '');
      setTimeout(function(){ try { dlg.close(); } catch (e) { dlg.remove(); } }, 900);
    }
    function stop(){
      stopped = true;
      if (timer) clearTimeout(timer);
      api('/api/v1/douyin/login/stop', { method: 'POST', body: {} }).catch(function(){});
    }
    function close(){
      stop();
      try { dlg.close(); } catch (e) { dlg.remove(); }
    }
    function poll(){
      if (stopped) return;
      api('/api/v1/douyin/login/status').then(function(d){
        if (stopped) return;
        if (!d) throw new Error('登录状态为空');
        if (d.status === 'success') return finish(d.account);
        if (d.status === 'expired' || d.status === 'idle') {
          setState(d.status === 'expired' ? '二维码已过期，点「刷新二维码」再来一次' : '登录会话已结束', 'warn');
          return;
        }
        if (d.status === 'verify') {
          // 抖音对新设备会加一道身份验证；直接把刷脸码换上来，用户不用回管理台找入口。
          if (d.verifyQr) showQr(d.verifyQr);
          setState(d.message || '抖音要求身份验证，请扫这张完成验证', 'warn');
          timer = setTimeout(poll, 1800);
          return;
        }
        if (d.qr) showQr(d.qr);
        setState(d.status === 'importing' ? '已扫码，正在写入网关…' : '等待扫码 · 二维码 10 分钟内有效', 'wait');
        timer = setTimeout(poll, 1800);
      }).catch(function(err){
        if (stopped) return;
        setState(err.message || '读取登录状态失败', 'bad');
        timer = setTimeout(poll, 3000);
      });
    }
    function start(){
      if (timer) clearTimeout(timer);
      stopped = false;
      img.classList.remove('on');
      img.removeAttribute('src');
      load.hidden = false;
      setState('正在启动浏览器，生成二维码…', 'wait');
      api('/api/v1/douyin/login/start', { method: 'POST', body: {}, timeout: 40000 }).then(function(d){
        if (!d) throw new Error('登录接口没有返回');
        if (d.status === 'success') return finish(d.account);
        if (!d.qr) throw new Error('没有生成二维码');
        showQr(d.qr);
        setState('等待扫码 · 二维码 10 分钟内有效', 'wait');
        timer = setTimeout(poll, 1200);
      }).catch(function(err){
        var msg = err.message || '自动扫码不可用';
        // 扫码失败不再只留一行红字：直接把手动导入展开，用户永远有退路。
        showManual(/chromium|浏览器|WebSocket/i.test(msg) ? '这台设备不能自动扫码，改用手动导入 Cookie' : msg);
      });
    }
    dlg.addEventListener('close', function(){ stop(); dlg.remove(); });
    dlg.addEventListener('click', function(e){ if (e.target === dlg) close(); });
    q('[data-dy="close"]').onclick = close;
    q('[data-dy="refresh"]').onclick = function(){ start(); };
    q('[data-dy="manual"]').onclick = function(){ manualBox.hidden = !manualBox.hidden; };
    q('[data-dy="import"]').onclick = function(){
      var raw = q('[data-dy="raw"]').value.trim();
      if (!raw) { setState('先粘贴 Cookie 或 cURL', 'warn'); return; }
      setState('正在导入…', 'wait');
      api('/api/v1/douyin/login/import', { method: 'POST', body: { data: raw } }).then(function(d){
        if (!d || d.signedIn === false) throw new Error('网关没有接受这份 Cookie');
        finish(d.account || '');
      }).catch(function(err){ setState(err.message || '导入失败', 'bad'); });
    };
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    start();
  }

  function modRow(m){
    var actions = el('div', { class: 'modacts' });
    var more = [];
    // supported === false 是主服务按 requireArch 算出来的硬结论，不是某次启动失败：
    // 这种模块不给「启用」按钮，避免用户点了只收获一句 unsupported。
    var notSupported = m.supported === false || m.status === 'unsupported';
    if (m.installed && !m.system) {
      var st = m.status;
      if (notSupported) {
        actions.append(el('span', { class: 'tag', text: '仅 ' + ((m.requireArch || []).join('/') || '指定架构'), title: m.supportReason || '' }));
      } else {
        actions.append(el('button', {
          class: 'btn mini',
          text: st === 'starting' ? '启动中' : (isLive(m) ? '停用' : '启用'),
          disabled: st === 'starting' ? 'disabled' : null,
          onclick: function(){ modToggle(m); }
        }));
      }
    }
    if ((m.kind === 'service' || m.kind === 'binary') && m.installed && isLive(m)) {
      if (m.id === 'hongguo') {
        actions.append(el('button', {
          class: 'btn mini primary',
          text: '抖音登录',
          title: '扫码后自动把 Cookie 写进短剧网关，T4 客户端即可搜索抖音短剧',
          onclick: function(){ openDouyinLogin(); }
        }));
      }
      // 有 webEntry 的项目（聚多多 / 曲库 / 短剧网关）直接打开它自己的网页；
      // 音乐两个模块只作为后端 provider，按钮统一回万源音乐前端，不再弹原版页面。
      var entry = m.webEntry || '';
      if (m.id === 'music' || m.id === 'musicbox') entry = '/app/#music';
      actions.append(el('a', {
        class: 'btn mini',
        href: withToken(entry || ('/m/' + m.id + '/')),
        target: '_blank',
        rel: 'noopener',
        text: entry || !m.infoRoot ? '打开' : '接口',
        title: entry ? '打开万源前端' : (m.infoRoot ? '这个服务没有网页界面，按钮打开的是接口索引' : '打开模块页面')
      }));
    }
    if (m.installed && m.upstream && m.upstream.status === 'behind' && m.upstream.kind === 'code') {
      actions.append(el('button', { class: 'btn mini up-apply', text: '更新',
        title: '只替换本地没改过的文件，冲突文件原样保留',
        onclick: function(){ modUpstreamUpdate(m, this); } }));
    }

    if (m.installed && m.upstream && m.upstream.configured) {
      if (m.upstream.mirror && m.upstream.status !== 'behind') {
        more.push(el('button', { class: 'btn mini', text: '同步源库',
          title: '用上游覆盖源库；本地手改不会保留，失败自动回滚',
          onclick: function(){ modUpstreamUpdate(m, this); } }));
      }
      more.push(el('button', { class: 'btn mini', text: '检查上游',
        title: '检查 GitHub 上有没有新提交；第一次检查会以当前上游为基线，不覆盖本地文件',
        onclick: function(){ modUpstreamCheck(m, this); } }));
    }
    if (m.packs && m.packs.length) {
      more.push(el('button', { class: 'btn mini', text: '导入源包', onclick: function(){ modImportPack(m); } }));
    }
    // 子服务的 logs 由内核统一实现，不依赖各项目在清单里声明；声明了的（圣人/插件）也照旧给。
    if (m.installed && m.sourceExport && isLive(m)) {
      more.push(el('button', { class: 'btn mini', text: '重并入', title: '重新拉取这个子服务的源清单，新增的进来、删掉的摘掉',
        onclick: function(){ modResync(m, this); } }));
    }
    if (m.installed && (m.kind === 'service' || (m.actions || []).indexOf('logs') >= 0)) {
      more.push(el('button', { class: 'btn mini', text: m._logsOpen ? '收起日志' : '日志',
        onclick: function(){ modLogs(m, this); } }));
    }
    if (m.installed && !m.system) {
      more.push(el('button', { class: 'btn mini danger', text: '卸载', onclick: function(){ modUninstall(m); } }));
    }
    var menu = modActionMenu(more);
    if (menu) actions.append(menu);

    var lead = el('div', { class: 'modlead' }, [
      el('button', { class: 'modname', onclick: function(){
        modState.open[m.id] = !modState.open[m.id];
        renderModules();
      } }, [
        el('span', { class: 'caret' + (modState.open[m.id] ? ' open' : ''), text: '›' }),
        el('b', { text: m.name }),
        el('span', { class: 'mono muted', text: m.id })
      ]),
      modBadge(m.status),
      m.channel === 'adult' ? el('span', { class: 'tag', text: '圣人' }) : null
    ]);
    var head = el('div', { class: 'modhead' }, [lead, actions]);

    var meta = [];
    // 子服务只在回环上随机取端口，对外统一走 7788：卡片上只给路径，不给数字。
    if (m.service) meta.push('入口 /m/' + m.id);
    if (m.sourceCount) {
      var sc = m.sourceChannels || {};
      meta.push('源 ' + m.sourceCount + ' 条' + (m.sourceExport ? '（纯净 ' + (sc.pure || 0) + ' · 圣人 ' + (sc.adult || 0) + '）' : ''));
    }
    // 平台不兼容的模块先说清楚，省得当成故障排查
    if (m.supported === false) meta.push(m.supportReason || '本机架构不支持，请放到 arm64 设备运行');
    if (m.upstream && m.upstream.configured) {
      var upStatus = m.upstream.status === 'behind' ? '有新提交' : (m.upstream.status === 'modified' ? '本地改动 ' + m.upstream.localDiff + ' 个' : '已绑定');
      meta.push('上游 ' + (m.upstream.label || '') + ' · ' + upStatus);
    }
    if (m.error) meta.push(m.error);
    var sub = el('div', { class: 'modmeta muted', text: meta.join(' · '), title: meta.join('\n') });

    var kids = [head, sub];
    if (modState.open[m.id]) {
      kids.push(el('p', { class: 'hint', text: m.desc || '' }));
      if (m.upstream && m.upstream.configured) {
        var u = m.upstream;
        var tone = u.status === 'behind' ? 'warn' : (u.status === 'error' ? 'danger' : '');
        var tagText = u.status === 'behind' ? '有新提交' : (u.status === 'error' ? '检查失败' : (u.status === 'modified' ? '本地改动' : '已绑定'));
        var up = el('div', { class: 'modupstream' }, [
          el('div', { class: 'modupmain' }, [
            el('span', { class: 'tag ' + tone, text: tagText }),
            el('a', { href: u.webUrl, target: '_blank', rel: 'noopener', text: u.label || u.url }),
            el('span', { class: 'mono muted', text: u.branch + (u.subdir ? ' · ' + u.subdir : '') })
          ]),
          el('div', { class: 'moduphint muted', text: upstreamText(u) })
        ]);
        if (u.conflictCount) {
          var names = (u.conflicts || []).slice(0, 3).map(function(c){ return c.path; }).join('、');
          up.append(el('div', { class: 'modupwarn', text: '本地改动保留 ' + u.conflictCount + ' 个' + (names ? '：' + names : '') }));
        }
        if (u.needsInstall) up.append(el('div', { class: 'modupwarn', text: 'package.json 已更新，依赖可能需要重装' }));
        var auto = el('input', { type: 'checkbox', onchange: function(){ modUpstreamAuto(m, this.checked); } });
        auto.checked = Boolean(u.autoApply);
        up.append(el('label', { class: 'modupauto' }, [auto, el('span', { text: u.mirror ? '自动更新（源库覆盖）' : '自动更新（仅无冲突时）' })]));
        kids.push(up);
      }
      if ((m.requires || []).length) kids.push(el('p', { class: 'hint', text: '依赖：' + m.requires.join(', ') }));
      if ((m.packs || []).length) {
        var list = el('div', { class: 'packlist' });
        m.packs.forEach(function(p){
          var imp = p.imported || 0;
          var btn = el('button', { class: 'btn mini', text: imp ? '再导一次' : '导入', title: p.path || '',
            onclick: function(){ busy(btn, true); modImportOne(m, p).finally(function(){ busy(btn, false); }); } });
          // 包名和分类名撞车时不重复写一遍（「听书」包里再标一个「听书 · 电台」纯属噪音）
          var catShort = String(p.categoryLabel || '').split(' · ')[0];
          var showCat = p.category && catShort && catShort !== String(p.label || '').split(' · ')[0];
          list.append(el('div', { class: 'packrow' }, [
            el('div', { class: 'packname' }, [
              el('b', { text: p.label || p.id }),
              showCat ? el('span', { class: 'tag', text: p.categoryLabel }) : null,
              p.channel === 'adult' ? el('span', { class: 'tag danger', text: '圣人' }) : null,
              p.auto ? el('span', { class: 'tag', text: '自动' }) : null
            ]),
            el('div', { class: 'packmeta', text: imp ? '已导入 ' + imp + ' 条' : '未导入' }),
            btn
          ]));
        });
        kids.push(list);
      }
      if (m._logsOpen) {
        var lines = (m._logs || []).slice(-120).join('\n');
        kids.push(el('pre', { class: 'modlogs', text: lines || '（还没有日志）' }));
      }
      if (m.actions && m.actions.length) {
        kids.push(el('p', { class: 'hint', text: '动作：' + m.actions.join(' / ') }));
      }
    }
    return el('div', { class: 'modrow' + (m.status === 'error' ? ' err' : '') }, kids);
  }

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
