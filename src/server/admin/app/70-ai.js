  var aiLoaded = false;
  function loadAi(){
    api('/api/v1/ai').then(function(s){
      var sk = (s.skills && s.skills.total) || 0;
      var mode = s.classify && s.classify.mode === 'llm' ? ('大模型 ' + (s.classify.label || '已接入')) : '本地规则';
      $('#aiSkills').textContent = '技能库 ' + sk + ' 条 · 分类 ' + mode + ' · ' + (s.llm && s.llm.enabled ? '造源/修源走大模型' : '造源/修源需配 Key');
      if (!aiLoaded) {
        aiLoaded = true;
        if (s.llm) {
          if ($('#aiBase') && s.llm.baseUrl) $('#aiBase').value = s.llm.baseUrl;
          if ($('#aiModel') && s.llm.model) $('#aiModel').value = s.llm.model;
          if ($('#aiKey')) $('#aiKey').placeholder = s.llm.hasKey ? ('已保存 ' + s.llm.keyHint + '，留空不改') : '粘贴 API Key';
        }
      }
    }).catch(function(){});
  }
  var aiSave = $('#btnAiSave');
  if (aiSave) aiSave.addEventListener('click', function(){
    var body = {
      baseUrl: ($('#aiBase').value || '').trim(),
      model: ($('#aiModel').value || '').trim(),
      apiKey: ($('#aiKey').value || '').trim()
    };
    if (!body.apiKey) delete body.apiKey;
    busy(aiSave, true);
    if ($('#aiConfigState')) $('#aiConfigState').textContent = '保存中…';
    api('/api/v1/ai/config', { method: 'PUT', body: body })
      .then(function(r){
        if ($('#aiKey')) $('#aiKey').value = '';
        if ($('#aiConfigState')) $('#aiConfigState').textContent = '已保存，立即生效';
        toast('模型配置已保存：' + (r.llm && r.llm.model || ''));
        loadAi();
      })
      .catch(function(err){
        if ($('#aiConfigState')) $('#aiConfigState').textContent = '保存失败';
        fail(err);
      })
      .finally(function(){ busy(aiSave, false); });
  });
  var aiTest = $('#btnAiTest');
  if (aiTest) aiTest.addEventListener('click', function(){
    var body = {
      baseUrl: ($('#aiBase').value || '').trim(),
      model: ($('#aiModel').value || '').trim(),
      apiKey: ($('#aiKey').value || '').trim()
    };
    if (!body.apiKey) delete body.apiKey;
    busy(aiTest, true);
    if ($('#aiConfigState')) $('#aiConfigState').textContent = '测试中…';
    api('/api/v1/ai/test', { method: 'POST', body: body })
      .then(function(r){
        if ($('#aiConfigState')) $('#aiConfigState').textContent = r.ok ? ('连接成功 · ' + r.ms + 'ms') : '连接失败';
        toast(r.message, !r.ok);
      })
      .catch(function(err){
        if ($('#aiConfigState')) $('#aiConfigState').textContent = '连接失败';
        fail(err);
      })
      .finally(function(){ busy(aiTest, false); });
  });
  var makeBtn = $('#btnMake');
  if (makeBtn) makeBtn.addEventListener('click', function(){
    var url = $('#makeUrl').value.trim();
    if (!url) return toast('先填站点地址', true);
    busy(makeBtn, true); toast('探测中，约 10~40 秒');
    api('/api/v1/ai/make', { method: 'POST', body: { url: url, keyword: $('#makeKw').value || '测试', register: true } })
      .then(function(r){
        log('造源：' + url, r);
        var ok = r.ok && r.entry;
        toast(ok ? '造源成功并已入库：' + r.entry.name : '造源未通过自检，看输出', !ok);
        loadSources();
      })
      .catch(fail).finally(function(){ busy(makeBtn, false); });
  });
  var autoClass = $('#aiAutoClass');
  if (autoClass) {
    autoClass.checked = localStorage.getItem('wy.aiClassify') !== '0';
    autoClass.addEventListener('change', function(){
      localStorage.setItem('wy.aiClassify', autoClass.checked ? '1' : '0');
      toast(autoClass.checked ? '体检时会自动 AI 分类' : '已关闭自动分类（仍可手动跑）');
    });
  }

  /** 只跑分类：供智能页和源池共用。ids 为空时按 limit 取。 */
  function runAiClassify(ids, btn, limit){
    var body = { limit: Math.max(1, Math.min(500, Number(limit) || (ids && ids.length) || 120)) };
    if (Array.isArray(ids) && ids.length) body.ids = ids.slice(0, 500);
    busy(btn, true);
    setAiClassState('AI 分类中…');
    return api('/api/v1/ai/classify', { method: 'POST', body: body })
      .then(function(r){
        log('AI 分类', r);
        var label = r.local ? '本地规则分类' : 'AI 分类';
        var text = r.enabled === false
          ? label + '没执行：' + (r.reason || '分类服务未就绪')
          : label + '：判 ' + r.checked + ' 条，采用 ' + r.applied + ' 条，改动 ' + r.changed + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条（手改/圣人/证据不足）' : '');
        setAiClassState(text, r.enabled === false || r.failed > 0);
        toast(text, r.enabled === false || r.failed > 0);
        if (r.applied) {
          if (typeof loadSources === 'function') loadSources();
          if (typeof loadPool === 'function') loadPool();
        }
        return r;
      })
      .catch(function(err){ setAiClassState('AI 分类失败：' + (err.message || err), true); fail(err); })
      .finally(function(){ busy(btn, false); });
  }

  var aiClassBtn = $('#btnAiClassify');
  if (aiClassBtn) aiClassBtn.addEventListener('click', function(){
    var scope = ($('#aiHealthScope') && $('#aiHealthScope').value) || 'all';
    var list = typeof healthCandidates === 'function' ? healthCandidates(scope) : state.sources;
    runAiClassify(list.map(function(e){ return e.id; }), aiClassBtn, 200);
  });

  $('#clearLog').addEventListener('click', function(e){ e.preventDefault(); $('#logBody').textContent = '就绪。'; });

  document.querySelectorAll('#view-api a[href^="/"]').forEach(function(a){
    var href = a.getAttribute('href');
    if (href) a.setAttribute('href', withToken(href));
  });


