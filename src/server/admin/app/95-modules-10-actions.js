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
      toast('抖音已登录，短剧搜索已重新可用');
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

  /** 回收站里的包重装：走既有 install API，从 .trash 搬回加载根并自动启用。 */
  function modReinstall(t, btn){
    if (!confirm('从回收站重装「' + (t.name || t.id) + '」？\n\n会把模块包从回收站还原并尝试启用；源需要重新导入的，重装后再点「导入源包」。')) return;
    busy(btn, true);
    api('/api/v1/modules/install', { method: 'POST', body: { id: t.id } })
      .then(function(r){
        toast('已重装并启用：' + ((r && r.name) || t.name || t.id));
        return loadModules({ force: true });
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }
