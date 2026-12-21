  var credTarget = null;
  function closeCredDialog(){
    var mask = $('#credMask');
    if (mask) mask.hidden = true;
    document.body.style.overflow = '';
    credTarget = null;
  }
  function openCredDialog(x){
    var mask = $('#credMask');
    if (!mask) { toast('当前页面没有登录弹层，请刷新后重试', true); return; }
    var items = Array.isArray(x) ? x : [x];
    var batch = items.length > 1;
    var one = items[0];
    credTarget = batch ? { batch: true, items: items } : one;
    $('#credTitle').textContent = batch ? '批量请求头凭证' : '源登录';
    $('#credSub').textContent = batch
      ? ('已选 ' + items.length + ' 条源 · 同一组 Cookie / 请求头会写入每一条')
      : (one.name + ' · ' + one.id);
    $('#credEmail').value = '';
    $('#credPassword').value = '';
    $('#credCookie').value = '';
    var openRow = $('#credOpenRow');
    var openLink = $('#credOpen');
    if (!batch && one.loginPage && openRow && openLink) {
      openLink.href = one.loginPage;
      openRow.style.display = '';
    } else if (openRow) {
      openRow.style.display = 'none';
      if (openLink) openLink.removeAttribute('href');
    }
    var canPwd = !batch && !!one.passwordLogin;
    $('#credEmailField').style.display = canPwd ? '' : 'none';
    $('#credPasswordField').style.display = canPwd ? '' : 'none';
    $('#credSave').textContent = batch ? '批量保存' : (canPwd ? '保存并登录' : '保存凭证');
    var c = one.credential;
    if (batch) {
      $('#credHint').textContent = '只写入请求头，不保存密码。建议先在浏览器确认这组 Cookie / token 对这批源有效，再批量保存。';
      $('#credDelete').style.display = 'none';
    } else if (c && c.hasHeaders) {
      $('#credHint').textContent = '已保存 Cookie / 请求头 · 最近更新 ' + agoText(c.updatedAt, '未记录') + '。重新粘贴会覆盖旧凭证。';
      $('#credDelete').style.display = '';
    } else if (c && c.hasToken) {
      $('#credHint').textContent = '已保存 ' + (c.emailMasked || '凭证') + ' · 最近登录 ' + agoText(c.lastLoginAt, '未记录') + '。重新填写会覆盖旧凭证。';
      $('#credDelete').style.display = '';
    } else if (!canPwd) {
      $('#credHint').textContent = c && c.lastError ? ('上次失败：' + c.lastError) : '这条源不是标准邮箱登录。请在浏览器登录后粘贴 Cookie 或 Authorization，保存后每次请求自动带上。';
      $('#credDelete').style.display = c ? '' : 'none';
    } else {
      $('#credHint').textContent = c && c.lastError ? ('上次失败：' + c.lastError) : '保存后自动登录，并把 qttoken 写进源头；密码加密存在本机。也可以直接粘贴 Cookie。';
      $('#credDelete').style.display = c ? '' : 'none';
    }
    document.body.style.overflow = 'hidden';
    mask.hidden = false;
    setTimeout(function(){ (canPwd ? $('#credEmail') : $('#credCookie')).focus(); }, 20);
  }
  (function bindCredDialog(){
    var mask = $('#credMask');
    if (!mask) return;
    $('#credCancel').addEventListener('click', closeCredDialog);
    mask.addEventListener('click', function(e){ if (e.target === mask) closeCredDialog(); });
    document.addEventListener('keydown', function(e){ if (!mask.hidden && e.key === 'Escape') closeCredDialog(); });
    $('#credSave').addEventListener('click', function(){
      if (!credTarget) return;
      var batch = !!credTarget.batch;
      var targets = batch ? credTarget.items : [credTarget];
      var email = String($('#credEmail').value || '').trim();
      var password = String($('#credPassword').value || '');
      var cookie = String($('#credCookie').value || '').trim();
      if (batch && !cookie) {
        $('#credHint').textContent = '批量模式必须粘贴 Cookie / Authorization。';
        return;
      }
      if (!batch && !cookie && !(credTarget.passwordLogin && email && password)) {
        $('#credHint').textContent = credTarget.passwordLogin
          ? '请填写源站邮箱和密码，或粘贴 Cookie。'
          : '请粘贴浏览器里登录后的 Cookie 或 Authorization。';
        return;
      }
      var btn = $('#credSave');
      busy(btn, true);
      var body = cookie ? { cookie: cookie } : { email: email, password: password };
      if (!batch) {
        api('/api/v1/sources/' + encodeURIComponent(credTarget.id) + '/credentials', {
          method: 'PUT',
          body: body
        }).then(function(r){
          if (r && r.ok) {
            toast(r.custom ? '凭证已保存' : ('登录成功：' + (r.nickname || r.email || email)));
            closeCredDialog();
            return loadPool();
          }
          $('#credHint').textContent = (r && r.message) || '登录失败，请检查邮箱和密码。';
          toast('登录失败：' + ((r && r.message) || '未知原因'), true);
        }).catch(function(err){
          $('#credHint').textContent = err.message || String(err);
        }).finally(function(){ busy(btn, false); });
        return;
      }
      // 批量写入不并发，避免一次把 100 多条源的 gateway 缓存同时打爆。
      var ok = 0;
      var failed = [];
      var step = function(i){
        if (i >= targets.length) {
          return loadPool().then(function(){
            toast('批量凭证：成功 ' + ok + ' 条' + (failed.length ? '，失败 ' + failed.length + ' 条' : ''));
            closeCredDialog();
          });
        }
        var t = targets[i];
        $('#credHint').textContent = '写入 ' + (i + 1) + ' / ' + targets.length + '：' + t.name;
        return api('/api/v1/sources/' + encodeURIComponent(t.id) + '/credentials', {
          method: 'PUT',
          body: { cookie: cookie }
        }).then(function(r){
          if (r && r.ok) ok += 1;
          else failed.push(t.name + '：' + ((r && r.message) || '保存失败'));
        }).catch(function(err){
          failed.push(t.name + '：' + (err.message || String(err)));
        }).then(function(){ return step(i + 1); });
      };
      step(0).catch(function(err){
        toast('批量凭证中断：' + (err.message || err), true);
      }).finally(function(){ busy(btn, false); });
    });
    $('#credDelete').addEventListener('click', function(){
      if (!credTarget || credTarget.batch) return;
      var id = credTarget.id;
      var btn = $('#credDelete');
      busy(btn, true);
      api('/api/v1/sources/' + encodeURIComponent(id) + '/credentials', { method: 'DELETE' })
        .then(function(){ toast('凭证已清除'); closeCredDialog(); return loadPool(); })
        .catch(function(err){ toast('清除失败：' + (err.message || err), true); })
        .finally(function(){ busy(btn, false); });
    });
  })();

  function syncPoolSelection(){
    var keys = poolSelectedKeys();
    var n = keys.length;
    var sel = $('#poolSel');
    if (sel) {
      var visible = new Set(poolVisible().map(function(x){ return x.key; }));
      var hidden = keys.filter(function(k){ return !visible.has(k); }).length;
      sel.textContent = n
        ? '已选 ' + n + ' 条' + (hidden ? ' · 其中 ' + hidden + ' 条不在当前筛选' : '')
        : '未选择';
      sel.title = hidden
        ? '有 ' + hidden + ' 条被当前筛选隐藏；批量操作仍会作用于这些已选项'
        : '';
    }
    ['poolBulkOn', 'poolBulkOff', 'poolBulkGroup'].forEach(function(id){
      var b = $('#' + id);
      if (b) b.classList.toggle('hidden', !n);
    });
    var cred = $('#poolCred');
    if (cred) {
      var picked = poolSelectedItems();
      // 请求头凭证不要求源有 loginUrl：TVBox / Drpy / Python 也能粘贴 Cookie。
      // 只有所有选中项都属于同一类可注入源时才显示，避免把书源 Cookie 打到直播上。
      var can = picked.length && picked.every(function(x){ return x.scope === 'reg' && x.headerCredential; }) ? picked : null;
      cred.classList.toggle('hidden', !can);
      cred.textContent = can && can.length > 1 ? '批量凭证' : '凭证';
      cred.title = can && can.length > 1
        ? '给选中的 ' + can.length + ' 条源批量写入同一组 Cookie / 请求头'
        : '给选中的源保存 Cookie / 请求头';
      cred.onclick = can ? function(){ openCredDialog(can.length === 1 ? can[0] : can); } : null;
    }
    var clearSel = $('#poolSelClear');
    if (clearSel) clearSel.classList.toggle('hidden', !n);
    var check = $('#poolCheck');
    if (check) {
      check.textContent = n ? '体检选中（' + n + '）' : '体检';
      check.title = n
        ? '只体检选中的 ' + n + ' 条普通源；选择会跨筛选保留'
        : '体检当前筛选里的普通源（含首屏/翻页/搜索/详情/正文），可同时让 AI 分类';
    }
    var list = poolVisible();
    var all = $('#poolSelectAll');
    if (all) {
      all.classList.toggle('hidden', !list.length);
      var every = list.length > 0 && list.every(function(x){ return poolState.selected[x.key]; });
      all.textContent = every ? '取消全选（' + list.length + '）' : '全选筛选（' + list.length + '）';
    }
  }

  function loadPool(){
    if (poolState.loading) return Promise.resolve();
    poolState.loading = true;
    return api('/api/v1/pool').then(function(d){
      poolState.items = d.items || [];
      poolState.stats = d.stats || {};
      // 已经不在池里的选择清掉，避免批量操作打到不存在的 key
      var live = {};
      poolState.items.forEach(function(x){ live[x.key] = 1; });
      Object.keys(poolState.selected).forEach(function(k){ if (!live[k]) delete poolState.selected[k]; });
      renderPoolKpis();
      renderPoolBoards();
      renderPoolKinds();
      renderPoolChannels();
      renderPoolBody();
      var ai = (poolState.stats && poolState.stats.ai) || {};
      var note = $('#poolAiNote');
      if (note) {
        note.classList.toggle('hidden', Boolean(ai.ready));
        if (!ai.ready) note.textContent = '分类不可用：AI 服务和本地规则都没起来，请检查服务日志。';
        else if (ai.local) note.textContent = '未接大模型：当前按站名 / 媒体类型 / 首屏样本走本地规则；在「技能与大模型」里填地址 / Key / 模型，保存即接入；也可改 config/sources.json。';
      }
      var aiBtn = $('#poolAi');
      if (aiBtn) aiBtn.title = ai.ready
        ? '用 ' + (ai.model || '大模型') + ' 判断选中源的一级分类；手改过的源不覆盖'
        : '还没接大模型；点击查看配置提示';
      return d;
    }).catch(function(err){
      toast('源池加载失败：' + (err.message || err), true);
      if (poolState.items.length) return;
      var body = $('#poolBody');
      if (body) {
        body.replaceChildren(el('tr', {}, [
          el('td', { colspan: '4', class: 'muted', text: '源池加载失败：' + (err.message || err) + '。点右上角「刷新」重试。' })
        ]));
      }
      var count = $('#poolCount');
      if (count) count.textContent = '加载失败';
    }).finally(function(){ poolState.loading = false; });
  }


  // 源池「管理」先给一张单条详情卡：状态、问题、动作都在这里完成。
  // 原来的跨页跳转仍保留为「打开原页面」，避免深链和高级操作丢失。
  function poolDetailClose(){
    var mask = $('#poolDetailMask');
    if (mask) mask.hidden = true;
    document.body.style.overflow = '';
  }

  function poolDetailRow(label, value, cls){
    if (!value) return null;
    return el('div', { class: 'pd-row' + (cls ? ' ' + cls : '') }, [
      el('span', { class: 'pd-k', text: label }),
      el('span', { class: 'pd-v', text: value })
    ]);
  }

  function showPoolDetail(x){
    var mask = $('#poolDetailMask');
    if (!mask) return openPoolTarget(x);
    var title = $('#poolDetailTitle');
    var sub = $('#poolDetailSub');
    var dot = $('#poolDetailDot');
    var body = $('#poolDetailBody');
    var acts = $('#poolDetailActs');
    if (!title || !body || !acts) return openPoolTarget(x);
    title.textContent = x.name || x.id || '源详情';
    sub.textContent = x.subtitle || x.id || '';
    dot.textContent = x.scope === 'live' ? '播' : x.scope === 'cat' ? '猫' : x.channel === 'adult' ? '圣' : '源';
    body.replaceChildren();
    acts.replaceChildren();

    var tags = el('div', { class: 'pd-tags' });
    tags.append(el('span', { class: 'tag src-engine', text: x.engineLabel || x.engine || '源' }));
    tags.append(el('span', { class: 'tag src-board', text: x.board === 'read' ? '阅读' : x.board === 'live' ? '直播' : '影视' }));
    if (x.kindLabel) tags.append(el('span', { class: 'tag', text: x.kindLabel }));
    if (x.moduleName) tags.append(el('span', { class: 'tag src-module' + (x.moduleOnline ? '' : ' src-offline'), text: x.moduleName + (x.moduleStatusLabel ? ' · ' + x.moduleStatusLabel : '') }));
    if (x.packName) tags.append(el('span', { class: 'tag src-pack', text: x.packName }));
    if (x.channel === 'adult') tags.append(el('span', { class: 'tag src-channel', text: '圣人' }));
    body.append(tags);

    var status = el('div', { class: 'pd-status' }, [
      el('span', { class: 'badge ' + (x.status === 'ok' ? 'ok' : x.status === 'bad' ? 'bad' : x.status === 'off' ? 'off' : 'warn'), text: x.statusText || x.status || '未测' }),
      el('span', { class: 'pd-detail', text: x.detail || '还没有体检记录' })
    ]);
    body.append(status);

    var rows = el('div', { class: 'pd-rows' });
    [
      ['分类', [x.groupLabel, x.sourceGroup].filter(Boolean).join(' · ')],
      ['来源', [x.moduleName, x.packName].filter(Boolean).join(' · ') + (x.moduleName && x.moduleStatusLabel ? ' · ' + x.moduleStatusLabel : '')],
      ['问题', x.failureLabel || ''],
      ['处理', x.remedyLabel || ''],
      ['体检', x.healthAt ? window.__wyFmtShortTime(x.healthAt) : '还没有跑过'],
      ['登录', (x.loginReady || x.headerCredential) ? (x.credential && (x.credential.hasToken || x.credential.hasHeaders) ? '已保存' : '未保存') : '']
    ].forEach(function(pair){
      var row = poolDetailRow(pair[0], pair[1]);
      if (row) rows.append(row);
    });
    if (rows.childNodes.length) body.append(rows);

    var close = el('button', { class: 'btn', type: 'button', text: '关闭' });
    close.addEventListener('click', poolDetailClose);
    acts.append(close);

    if (x.scope === 'reg') {
      var testBtn = el('button', { class: 'btn', type: 'button', text: '测一下' });
      testBtn.addEventListener('click', function(){ testPoolItem(x, testBtn); });
      acts.append(testBtn);
    }

    // 阅读前端已下线：不再暴露「Web 源」按钮。它生成的是 /app/?source= 阅读页，
    // 没有阅读器后这个地址打不开，留在面板上只会变成坏按钮。书/漫/听仍走 T4。

    var credReady = x.loginReady || x.headerCredential;
    if (credReady) {
      var signed = !!(x.credential && (x.credential.hasToken || x.credential.hasHeaders));
      var authNeed = x.failure === 'auth' || x.remedy === 'login';
      var credBtn = el('button', { class: 'btn ' + (signed ? 'ghost' : ''), type: 'button', text: signed ? ((x.loginReady || authNeed) ? '已登录' : '已注入') : ((x.loginReady || authNeed) ? '登录' : '凭证') });
      credBtn.addEventListener('click', function(){ openCredDialog(x); });
      acts.append(credBtn);
    }

    var toggle = el('button', { class: 'btn ' + (x.enabled ? 'ghost' : ''), type: 'button', text: x.enabled ? '停用' : '启用' });
    toggle.addEventListener('click', function(){
      poolToggle(x, toggle);
      poolDetailClose();
    });
    acts.append(toggle);

    var original = el('button', { class: 'btn ghost', type: 'button', text: '打开原页面' });
    original.addEventListener('click', function(){ poolDetailClose(); openPoolTarget(x); });
    acts.append(original);

    mask.hidden = false;
    document.body.style.overflow = 'hidden';
  }

