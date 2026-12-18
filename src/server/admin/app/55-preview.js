  function importPayload(payload, label){
    return api('/api/v1/sources', { method: 'POST', body: { payload: payload } }).then(function(r){
      var sample = (r.sources || []).slice(0, 20);
      log('导入' + label + '：成功 ' + r.count + '，跳过重复 ' + r.skipped, sample);
      toast('导入 ' + r.count + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条重复' : ''));
      $('#jsonText').value = '';
      return loadSources();
    });
  }
  $('#btnJson').addEventListener('click', function(){
    var btn = this, text = $('#jsonText').value.trim();
    if (!text) return toast('先粘贴 JSON', true);
    var payload;
    try { payload = JSON.parse(text); } catch (e) { return toast('JSON 解析失败：' + e.message, true); }
    busy(btn, true);
    importPayload(payload, '').catch(fail).finally(function(){ busy(btn, false); });
  });
  $('#btnUrl').addEventListener('click', function(){
    var btn = this, url = $('#urlText').value.trim();
    if (!url) return toast('先填地址', true);
    busy(btn, true);
    api('/api/v1/sources', { method: 'POST', body: { url: url } }).then(function(r){
      log('从地址导入：' + url, r);
      // 猫源不回 count：它不是一个源，是一个能装几十个站点的宿主
      if (r.kind === 'catvod') { toast('已接入猫源实例，正在拉站点表'); setTimeout(loadSources, 1500); }
      else { toast(r.count !== undefined ? '导入 ' + r.count + ' 条' : '已登记'); loadSources(); }
    }).catch(fail).finally(function(){ busy(btn, false); });
  });
  $('#fileInput').addEventListener('change', function(e){
    var file = e.target.files && e.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(){
      var text = String(reader.result || '');
      var payload = null;
      try { payload = JSON.parse(text); } catch (e) {}
      if (payload) return importPayload(payload, '（' + file.name + '）').catch(fail);
      // 不是 JSON：按单文件脚本登记，引擎交给注册表识别（drpy3 / drpy2 / python / legado）
      api('/api/v1/sources', { method: 'POST', body: { raw: text } }).then(function(r){
        log('导入脚本 ' + file.name, r);
        toast('已登记脚本源');
        loadSources();
      }).catch(fail);
    };
    reader.readAsText(file, 'utf-8');
  });

  // —— 批量：先预览、看清被当成什么，再按 planId 入库 ——
  var pvState = { planId: '', items: [], selected: new Set() };

  function batchText(){
    var t = $('#batchText').value.trim();
    if (!t) { toast('先粘地址或 JSON / 源码', true); return ''; }
    return t;
  }
  function pvCanPick(it){ return !it.duplicateOf; }
  function pvSelectedIds(){
    return pvState.items
      .filter(function(it){ return pvCanPick(it) && pvState.selected.has(it.id); })
      .map(function(it){ return it.id; });
  }
  function pvRefresh(){
    var s = pvState.summary || {};
    var fresh = pvState.items.filter(pvCanPick).length;
    var picked = pvSelectedIds().length;
    var all = $('#pvAll');
    if (all) {
      all.checked = fresh > 0 && picked === fresh;
      all.indeterminate = picked > 0 && picked < fresh;
      all.disabled = fresh === 0;
    }
    var allBtn = $('#pvSelectAll');
    if (allBtn) {
      allBtn.disabled = fresh === 0;
      allBtn.textContent = fresh > 0 && picked === fresh ? '取消全选' : '全选';
      allBtn.setAttribute('aria-pressed', fresh > 0 && picked === fresh ? 'true' : 'false');
    }
    if (!pvState.planId) {
      $('#pvSummary').textContent = '';
      $('#btnCommit').disabled = true;
      return;
    }
    $('#pvSummary').textContent =
      '共 ' + (s.total || pvState.items.length) + ' 条 · 可入库 ' + fresh + ' · 已选 ' + picked +
      ' · 已存在 ' + (s.duplicates || 0) +
      (s.failed ? ' · 失败 ' + s.failed : '') +
      (picked < fresh ? ' · 未选 ' + (fresh - picked) : '');
    $('#btnCommit').disabled = picked === 0;
  }
  function resetPreview(clearText){
    pvState = { planId: '', items: [], selected: new Set() };
    $('#pvBody').innerHTML = '';
    $('#pvWrap').classList.add('hidden');
    if (clearText) $('#batchText').value = '';
    pvRefresh();
  }
  function renderPreview(plan){
    var body = $('#pvBody');
    body.innerHTML = '';
    pvState = {
      planId: plan.planId || '',
      items: plan.items || [],
      selected: new Set((plan.items || []).filter(pvCanPick).map(function(it){ return it.id; })),
      summary: plan.summary || {}
    };
    pvState.items.forEach(function(it){
      var dup = !!it.duplicateOf;
      var cb = el('input', {
        type: 'checkbox',
        'data-id': it.id,
        'aria-label': (dup ? '已存在，不可选：' : '选择 ') + (it.nameTagged || it.name)
      });
      cb.checked = !dup && pvState.selected.has(it.id);
      cb.disabled = dup;
      cb.addEventListener('change', function(){
        if (cb.checked) pvState.selected.add(it.id);
        else pvState.selected.delete(it.id);
        pvRefresh();
      });
      body.append(el('tr', {}, [
        el('td', { class: 'l-pick' }, [cb]),
        el('td', { class: 'l-name', text: it.nameTagged || it.name }),
        el('td', { class: 'muted l-eng', text: it.engineLabel }),
        el('td', { class: (dup ? 'muted' : 'ok') + ' l-type', text: it.category + (it.tag || '') }),
        el('td', { class: 'muted l-extra', text: it.group || '' }),
        el('td', {
          class: (dup ? 'muted' : (it.warn.length ? 'warn' : 'ok')) + ' l-act',
          text: dup ? '已存在' : '新增' + (it.warn.length ? ' · ' + it.warn[0] : '')
        })
      ]));
    });
    (plan.errors || []).forEach(function(e){
      body.append(el('tr', {}, [
        el('td', { class: 'l-pick', text: '' }),
        el('td', { class: 'bad', text: e.ref }),
        el('td', { class: 'muted', text: '—' }),
        el('td', { class: 'bad', text: '读取失败' }),
        el('td', { class: 'muted', text: '' }),
        el('td', { class: 'bad', text: e.error })
      ]));
    });
    $('#pvWrap').classList.remove('hidden');
    pvRefresh();
  }
  function pvSetAll(on){
    pvState.items.forEach(function(it){
      if (pvCanPick(it)) {
        if (on) pvState.selected.add(it.id);
        else pvState.selected.delete(it.id);
      }
    });
    Array.prototype.forEach.call($('#pvBody').querySelectorAll('input[data-id]'), function(cb){
      if (!cb.disabled) cb.checked = on;
    });
    pvRefresh();
  }
  $('#pvAll') && $('#pvAll').addEventListener('change', function(){ pvSetAll(this.checked); });
  $('#pvSelectAll') && $('#pvSelectAll').addEventListener('click', function(){
    var fresh = pvState.items.filter(pvCanPick).length;
    pvSetAll(pvSelectedIds().length !== fresh);
  });
  $('#batchText').addEventListener('input', function(){
    // 预览之后改了输入：旧计划已经不对应当前内容，必须重新预览，不能拿旧快照硬提交。
    if (!pvState.planId) return;
    resetPreview(false);
    toast('内容已修改，请重新预览');
  });
  $('#btnPreview').addEventListener('click', function(){
    var text = batchText();
    if (!text) return;
    var btn = this;
    resetPreview(false);
    busy(btn, true);
    api('/api/v1/sources/preview', { method: 'POST', body: { text: text } }).then(function(plan){
      renderPreview(plan);
      log('预览结果', plan.summary);
      if (plan.errors && plan.errors.length) log('读取失败项', plan.errors);
      toast('识别 ' + (plan.summary.total || 0) + ' 条');
    }).catch(fail).finally(function(){ busy(btn, false); });
  });
  $('#btnCommit').addEventListener('click', function(){
    if (!pvState.planId) return toast('请先点「先预览」，确认识别结果后再入库', true);
    var ids = pvSelectedIds();
    if (!ids.length) return toast('至少勾选一条要入库的源', true);
    var btn = this;
    var probe = $('#pvProbe') && $('#pvProbe').checked;
    busy(btn, true);
    if (probe) toast('正在入库并探活，源多的话要等一会儿…');
    api('/api/v1/sources/batch', { method: 'POST', body: {
      planId: pvState.planId,
      selectedIds: ids,
      probe: probe
    } }).then(function(r){
      var extra = r.probe ? '，探活 活 ' + r.probe.alive + ' / 弱 ' + r.probe.weak + ' / 死 ' + r.probe.dead : '';
      log('批量入库：新增 ' + r.count + '，跳过重复 ' + r.duplicated + extra, r.sources);
      toast('入库 ' + r.count + ' 条' + (r.duplicated ? '，跳过重复 ' + r.duplicated : '') + extra);
      resetPreview(true);
      return loadSources();
    }).catch(function(err){
      // 过期/不存在的计划：清掉本地快照，提示重新预览；其它错误交给统一 fail。
      if (err && (err.status === 410 || /预览已过期/.test(err.message || ''))) {
        resetPreview(false);
        toast('预览已过期，请重新预览', true);
        return;
      }
      fail(err);
    }).finally(function(){ busy(btn, false); });
  });

