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

  // —— 批量：先预览、看清被当成什么，再入库 ——
  function batchText(){
    var t = $('#batchText').value.trim();
    if (!t) { toast('先粘地址或 JSON / 源码', true); return ''; }
    return t;
  }
  function renderPreview(plan){
    var body = $('#pvBody');
    body.innerHTML = '';
    (plan.items || []).forEach(function(it){
      var dup = !!it.duplicateOf;
      body.append(el('tr', {}, [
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
        el('td', { class: 'bad', text: e.ref }),
        el('td', { class: 'muted', text: '—' }),
        el('td', { class: 'bad', text: '读取失败' }),
        el('td', { class: 'muted', text: '' }),
        el('td', { class: 'bad', text: e.error })
      ]));
    });
    $('#pvWrap').classList.remove('hidden');
    var s = plan.summary || {};
    var fresh = (s.total || 0) - (s.duplicates || 0);
    $('#pvSummary').textContent =
      '共 ' + (s.total || 0) + ' 条 · 可入库 ' + fresh + ' · 已存在 ' + (s.duplicates || 0) +
      (s.failed ? ' · 失败 ' + s.failed : '') + (s.warned ? ' · ' + s.warned + ' 条有提示' : '');
    $('#btnCommit').disabled = fresh <= 0;
  }
  $('#btnPreview').addEventListener('click', function(){
    var text = batchText();
    if (!text) return;
    var btn = this;
    busy(btn, true);
    api('/api/v1/sources/preview', { method: 'POST', body: { text: text } }).then(function(plan){
      renderPreview(plan);
      log('预览结果', plan.summary);
      if (plan.errors && plan.errors.length) log('读取失败项', plan.errors);
      toast('识别 ' + (plan.summary.total || 0) + ' 条');
    }).catch(fail).finally(function(){ busy(btn, false); });
  });
  $('#btnCommit').addEventListener('click', function(){
    var text = batchText();
    if (!text) return;
    var btn = this;
    var probe = $('#pvProbe') && $('#pvProbe').checked;
    busy(btn, true);
    if (probe) toast('正在入库并探活，源多的话要等一会儿…');
    api('/api/v1/sources/batch', { method: 'POST', body: { text: text, probe: probe } }).then(function(r){
      var extra = r.probe ? '，探活 活 ' + r.probe.alive + ' / 弱 ' + r.probe.weak + ' / 死 ' + r.probe.dead : '';
      log('批量入库：新增 ' + r.count + '，跳过重复 ' + r.duplicated + extra, r.sources);
      toast('入库 ' + r.count + ' 条' + (r.duplicated ? '，跳过重复 ' + r.duplicated : '') + extra);
      $('#btnCommit').disabled = true;
      $('#pvWrap').classList.add('hidden');
      $('#batchText').value = '';
      return loadSources();
    }).catch(fail).finally(function(){ busy(btn, false); });
  });

