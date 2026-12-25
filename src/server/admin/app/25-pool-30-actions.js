  function goPool(x){ showPoolDetail(x); }

  function bindPoolDetail(){
    var mask = $('#poolDetailMask');
    if (mask) mask.addEventListener('click', function(ev){ if (ev.target === mask) poolDetailClose(); });
    document.addEventListener('keydown', function(ev){ if (ev.key === 'Escape') poolDetailClose(); });
  }

  function openPoolTarget(x){
    var tab = x.tab || 'sources';
    showTab(tab);
    // #sources 默认是「源仓库」；从源池点「管理」时要临时回到阅读源表，
    // 用 id 过滤到这一条，不能把人带到仓库页去。
    if (tab === 'sources') {
      state.sub = x.sub || 'novel';
      showLegadoPane(state.sub);
      var pt = $('#pageTitle'); if (pt) pt.textContent = '源详情 / 阅读源';
      var pk = $('#pageKicker'); if (pk) pk.textContent = '01 / SOURCE · READ';
      var pd = $('#pageDesc'); if (pd) pd.textContent = '从源池点「管理」进来的单条源；返回全部源可回源池。';
      var mt = $('#mobileTitle'); if (mt) mt.textContent = '源详情';
    }
    if (tab === 'sources' && x.channel === 'adult') {
      var ch = document.querySelector('#chSwitch button[data-ch="adult"]');
      if (ch) ch.click();
    }
    if (tab === 'sources' && x.sub) {
      var b = document.querySelector('#legadoSub button[data-sub="' + x.sub + '"]');
      if (b) b.click();
    }
    if (tab === 'tvbox' && x.sub) {
      var c = document.querySelector('#tvboxSub button[data-sub="' + x.sub + '"]');
      if (c) c.click();
    }
    // 源池里点「管理」不是为了看整页 149 条，而是定位到这一条。
    // 用 id 搜（唯一）比用名字搜（同名镜像会出 4 条）更准；清掉分类/来源包，
    // 否则上一次在阅读页留下的「书籍」筛选会把它挡住。
    var box = null;
    if (tab === 'sources') {
      state.category = '';
      state.pack = '';
      if (typeof renderCatChips === 'function') renderCatChips();
      var q = $('#q');
      if (q) {
        q.value = x.id;
        q.dispatchEvent(new Event('input', { bubbles: true }));
      }
      box = $('#srcTableWrap');
    } else if (tab === 'tvbox') {
      state.tbEng = 'all';
      if (typeof paintTbEngTabs === 'function') paintTbEngTabs();
      var tq = $('#tbQ');
      if (tq) {
        tq.value = x.id;
        tq.dispatchEvent(new Event('input', { bubbles: true }));
      }
      var tb = $('#tbBody');
      box = tb ? tb.closest('.wrap') : null;
    }
    if (box) setTimeout(function(){ box.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 180);
  }

  function testPoolItem(x, btn){
    busy(btn, true);
    api('/api/v1/sources/' + encodeURIComponent(x.id) + '/test', { method: 'POST', body: {} })
      .then(function(r){
        var verdict = window.__wyTestVerdict(r);
        toast(verdict.label + '：' + (verdict.ms || 0) + 'ms' + (verdict.error ? ' · ' + verdict.error : ''), !verdict.ok);
        loadPool();
      }).catch(fail).finally(function(){ busy(btn, false); });
  }

  function renderPoolBulkResult(view){
    var box = $('#poolBulkResult');
    if (!box) return;
    var lines = [];
    if (view.detail) lines.push('失败：\n' + view.detail);
    if (view.missing && view.missing.length) lines.push('缺失：' + view.missing.join('、'));
    if (view.skipped && view.skipped.length) lines.push('跳过：' + view.skipped.join('、'));
    box.hidden = !lines.length;
    box.textContent = lines.join('\n');
  }

  function poolApply(keys, patch, msg, clear, noun){
    return api('/api/v1/pool/bulk', { method: 'POST', body: { keys: keys, patch: patch } })
      .then(function(r){
        // 逐条结果必须看 failed/missing/skipped：只报“选中了多少条”会把部分失败
        // 说成全部成功，用户下次打开才发现有几条根本没动。
        var view = window.__wyBulkSummary(r, noun || '更新', keys.length);
        renderPoolBulkResult(view);
        var hasError = view.failed.length || view.missing.length;
        var useSummary = hasError || view.skipped.length || !view.updated;
        var text = useSummary ? view.text : (msg || view.text);
        toast(text, Boolean(hasError));
        if (clear) poolState.selected = {};
        return loadPool().then(function(){ return loadSources(); });
      }).catch(fail);
  }

  function poolToggle(x, btn){
    var next = !x.enabled;
    busy(btn, true);
    poolApply([x.key], { enabled: next }, (next ? '已启用：' : '已停用：') + x.name, false, next ? '启用' : '停用')
      .finally(function(){ busy(btn, false); });
  }

  /** 源池行内改判频道：和源表上的频道标签走同一个接口，不再要求先「管理」跳页。 */
  function poolSetChannel(x, btn){
    var next = x.channel === 'adult' ? 'pure' : 'adult';
    if (next === 'adult' && !confirm('把「' + x.name + '」改判为圣人？改完只有圣人出口能看到它。')) return;
    busy(btn, true);
    api('/api/v1/sources/' + encodeURIComponent(x.id) + '/channel', { method: 'POST', body: { channel: next } })
      .then(function(){
        x.channel = next;
        toast('已改判为 ' + (next === 'adult' ? '圣人' : '纯净') + '：' + x.name);
        return loadPool().then(function(){ return loadSources(); });
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }

  /** 源池行内删除：先确认，删完同时刷新源池与源表，避免两处计数打架。 */
  function poolDelete(x, btn){
    if (!confirm('删除源「' + x.name + '」？\n如果它来自模块或源包，模块重载/同步时可能再次导入。')) return;
    busy(btn, true);
    api('/api/v1/sources/' + encodeURIComponent(x.id), { method: 'DELETE' })
      .then(function(){
        toast('已删除：' + x.name);
        return loadPool().then(function(){ return loadSources(); });
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }

  function poolBulk(patch, action){
    var keys = poolSelectedKeys();
    if (!keys.length) return;
    var noun = action === 'stop' ? '停用' : action === 'group' ? '改分类' : '启用';
    var run = function(){
      return poolApply(keys, patch, '已' + noun + ' ' + keys.length + ' 条' + (action === 'group' ? '（直播/猫源包会跳过）' : ''), true, noun);
    };
    if (action !== 'stop' && action !== 'group') return run();
    var label = action === 'group' ? ('把 ' + keys.length + ' 条源改成「' + (KIND_LABEL[patch.group] || patch.group) + '」？') : ('停用 ' + keys.length + ' 条源？');
    var detail = action === 'group'
      ? '只对普通源生效；直播源和猫源包会跳过，分类不会丢。'
      : '停用后这些源会从 T4、聚合搜索和对应板块下线，之后可以再启用。';
    return askConfirm(noun + '确认', label + '\n' + detail, noun, action === 'stop').then(function(ok){
      if (!ok) return;
      return run();
    });
  }

  // 查重结果不直接动手：每组先选主源，再确认合并；可随时撤销别名。
  function showDuplicates(r){
    var mask = $('#poolDetailMask');
    if (!mask) return;
    var title = $('#poolDetailTitle'), sub = $('#poolDetailSub'), dot = $('#poolDetailDot');
    var body = $('#poolDetailBody'), acts = $('#poolDetailActs');
    if (!title || !body || !acts) return;
    title.textContent = '疑似重复源';
    sub.textContent = (r.totalGroups || 0) + ' 组 / ' + (r.totalSources || 0) + ' 条';
    dot.textContent = '合';
    body.replaceChildren(); acts.replaceChildren();
    var groups = (r.groups || []).slice(0, 12);
    if (!groups.length) body.append(el('p', { class: 'hint', text: '没有发现疑似重复源' }));
    groups.forEach(function(g, gi){
      var card = el('div', { class: 'pd-rows', style: 'margin-bottom:12px' });
      var why = g.reason === 'site' ? '同站' : g.reason === 'name' ? '同名' : '同站+同名';
      card.append(el('div', { class: 'pd-k', text: (gi + 1) + '. ' + (g.name || g.key) + ' · ' + g.count + ' 条 · ' + why }));
      g.items.forEach(function(it, i){
        var radio = el('input', { type: 'radio', name: 'dup-' + gi, value: it.id });
        if (i === 0) radio.checked = true;
        var label = el('label', { class: 'row chk', style: 'margin:3px 0' }, [
          radio,
          el('span', { text: (it.name || it.id) + ' · ' + (it.engine || '') + ' · ' + (it.status || '') })
        ]);
        card.append(label);
      });
      var keepDefault = g.items[0] && g.items[0].id;
      var merge = el('button', { class: 'btn mini', type: 'button', text: '合并到选中的主源' });
      merge.addEventListener('click', function(){
        var picked = card.querySelector('input[type=radio]:checked');
        var keep = picked ? picked.value : keepDefault;
        if (!keep) return;
        var ids = g.items.map(function(x){ return x.id; }).filter(function(id){ return id && id !== keep; });
        if (!ids.length) return;
        if (!confirm('把这一组其余 ' + ids.length + ' 条合并到「' + keep + '」？\n它们会停用并保留别名，旧 id 仍能解析到主源，可撤销。')) return;
        busy(merge, true);
        api('/api/v1/pool/merge', { method: 'POST', body: { keep: keep, ids: ids } })
          .then(function(out){ log('合并同名源', out); toast('已合并 ' + (out.merged || []).length + ' 条'); loadPool(); })
          .catch(fail).finally(function(){ busy(merge, false); });
      });
      card.append(merge);
      body.append(card);
    });
    var close = el('button', { class: 'btn', type: 'button', text: '关闭' });
    close.addEventListener('click', poolDetailClose);
    acts.append(close);
    mask.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function bindPool(){
    var q = $('#poolQ');
    if (q) q.addEventListener('input', function(){
      poolState.q = q.value.trim();
      poolState.limit = POOL_PAGE;
      renderPoolKpis();
      renderPoolBoards();
      renderPoolKinds();
      renderPoolChannels();
      renderPoolBody();
    });
    var st = $('#poolStatus');
    if (st) st.addEventListener('change', function(){
      poolState.status = st.value;
      poolState.failure = '';
      poolState.disposition = '';
      poolState.remedy = '';
      poolState.kind = '';
      poolState.limit = POOL_PAGE;
      renderPoolKpis();
      renderPoolBoards();
      renderPoolKinds();
      renderPoolChannels();
      renderPoolBody();
    });
    var clear = $('#poolClear');
    if (clear) clear.addEventListener('click', poolResetFilters);
    var more = $('#poolMore');
    if (more) more.addEventListener('click', function(){
      poolState.limit += POOL_PAGE;
      renderPoolBody();
    });
    var reload = $('#poolReload');
    if (reload) reload.addEventListener('click', function(){ busy(reload, true); loadPool().then(function(){ toast('源池已刷新'); }).finally(function(){ busy(reload, false); }); });
    var check = $('#poolCheck');
    if (check) check.addEventListener('click', function(){
      var picked = poolSelectedItems();
      var ids = (picked.length ? picked : poolVisible())
        .filter(function(x){ return x.scope === 'reg'; }).map(function(x){ return x.id; });
      if (!ids.length) return toast(picked.length ? '选中的条目里没有普通源' : '当前筛选没有普通源', true);
      deepCheckAll(ids);
    });
    var imp = $('#poolImport');
    if (imp) imp.addEventListener('click', function(){
      // 导入面板本来就在页面底部，源池只做入口，不再复制一份导入逻辑。
      var toggle = $('#btnImportToggle');
      if (toggle) toggle.click();
      else toast('导入面板未加载，请刷新页面', true);
    });
    var repoBtn = $('#poolRepo');
    if (repoBtn) repoBtn.addEventListener('click', function(){
      showTab('sources');
      var tab = document.querySelector('#legadoSub button[data-sub="repo"]');
      if (tab) tab.click();
    });
    var dedupe = $('#poolDedupe');
    if (dedupe) dedupe.addEventListener('click', function(){
      busy(dedupe, true);
      api('/api/v1/pool/duplicates?min=2').then(function(r){
        log('语义查重', r);
        toast(r.totalGroups ? '发现 ' + r.totalGroups + ' 组疑似重复，逐组选主源合并' : '没有发现疑似重复源');
        if (r.totalGroups) showDuplicates(r);
      }).catch(fail).finally(function(){ busy(dedupe, false); });
    });
    var playGate = $('#poolGatePlay');
    if (playGate) {
      api('/api/v1/quality/policy').then(function(p){ playGate.checked = !!(p && p.requirePlayForVideo); }).catch(function(){});
      playGate.addEventListener('change', function(){
        var on = playGate.checked;
        api('/api/v1/quality/policy', { method: 'PUT', body: { requirePlayForVideo: on, allowNeedsParse: true } })
          .then(function(){ toast(on ? '播放闸门已开启：影视源要有播放证据才进默认 T4' : '播放闸门已关闭'); loadPool(); })
          .catch(function(e){ playGate.checked = !on; fail(e); });
      });
    }
    var ai = $('#poolAi');
    if (ai) ai.addEventListener('click', function(){
      var picked = poolSelectedItems();
      var ids = (picked.length ? picked : poolVisible())
        .filter(function(x){ return x.scope === 'reg'; }).map(function(x){ return x.id; });
      if (!ids.length) return toast(picked.length ? '选中的条目里没有可分类的普通源' : '当前筛选没有可分类的普通源', true);
      runAiClassify(ids, ai, Math.min(200, ids.length));
    });
    var clearSel = $('#poolSelClear');
    if (clearSel) clearSel.addEventListener('click', function(){
      poolState.selected = {};
      renderPoolBody();
    });
    var selectAll = $('#poolSelectAll');
    if (selectAll) selectAll.addEventListener('click', function(){
      var list = poolVisible();
      if (!list.length) return;
      var every = list.every(function(x){ return poolState.selected[x.key]; });
      list.forEach(function(x){ if (every) delete poolState.selected[x.key]; else poolState.selected[x.key] = true; });
      renderPoolBody();
    });
    var on = $('#poolBulkOn');
    if (on) on.addEventListener('click', function(){ poolBulk({ enabled: true }, 'start'); });
    var off = $('#poolBulkOff');
    if (off) off.addEventListener('click', function(){ poolBulk({ enabled: false }, 'stop'); });
    var grp = $('#poolBulkGroup');
    if (grp && grp.options.length <= 1) {
      [['book', '书籍'], ['comic', '漫画'], ['audio', '听书'], ['film', '影视'], ['web', '网页'], ['music', '音源'], ['adult', '圣人']].forEach(function(c){
        grp.append(el('option', { value: c[0], text: c[1] }));
      });
      grp.addEventListener('change', function(){
        if (!grp.value) return;
        var v = grp.value;
        grp.value = '';
        poolBulk({ group: v }, 'group');
      });
    }
  }

  bindPoolDetail();
  bindPool();
  if ($('#view-pool') && $('#view-pool').classList.contains('on')) {
    showBoardCards('__none__');
    loadPool();
    // 启动期模块源包还在异步导入，首屏可能先看到 444；4 秒后再对一次账，
    // 避免“刷新一下数量才变”的错觉。只补一次，不做轮询。
    setTimeout(function(){
      if ($('#view-pool') && $('#view-pool').classList.contains('on')) loadPool();
    }, 4000);
  }
