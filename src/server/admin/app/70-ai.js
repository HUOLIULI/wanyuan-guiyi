  var aiLoaded = false;
  function aiState(text, kind){
    var node = $('#aiConfigState');
    if (!node) return;
    node.textContent = text;
    node.className = 'hint' + (kind ? ' ' + kind : '');
  }
  function renderAiSkills(s, sk, mode, llmState){
    var node = $('#aiSkills');
    if (!node) return;
    var builtin = (s && Array.isArray(s.builtinSkills)) ? s.builtinSkills : [];
    var html = '';
    if (!builtin.length) {
      html += '<div class="hint">没有发现内置技能包；仍会使用站点经验库。</div>';
    }
    builtin.forEach(function(it){
      var kb = Math.max(1, Math.round((Number(it.chars) || 0) / 1024));
      html += '<div class="builtin-skill">'
        + '<div class="builtin-skill-head"><b>' + escHtml(it.title || it.name || '内置技能') + '</b>'
        + '<span class="builtin-badge">内置</span>'
        + (it.version ? '<span class="muted">v' + escHtml(it.version) + '</span>' : '')
        + '</div>'
        + '<p>' + escHtml(it.description || '') + '</p>'
        + '<div class="hint">' + (Number(it.refsCount) || 0) + ' 篇参考 · ' + kb + ' KB · 造源/修源自动加载</div>'
        + '<details><summary>查看摘要</summary><pre class="builtin-preview">' + escHtml(it.preview || '') + '</pre></details>'
        + (it.sha1 ? '<div class="hint mono">sha ' + escHtml(String(it.sha1).slice(0, 12)) + '</div>' : '')
        + '</div>';
    });
    html += '<div class="hint" style="margin-top:8px">站点经验 ' + sk + ' 条 · 分类 ' + escHtml(mode) + ' · ' + escHtml(llmState) + '</div>';
    node.innerHTML = html;
  }
  function loadAi(force){
    api('/api/v1/ai').then(function(s){
      var sk = (s.skills && s.skills.total) || 0;
      var mode = s.classify && s.classify.mode === 'llm' ? ('大模型 ' + (s.classify.label || '已接入')) : '本地规则';
      var llmState = s.llm && s.llm.enabled ? '造源/修源走大模型' : (s.llm && s.llm.hasKey ? '造源/修源已停用' : '造源/修源需配 Key');
      renderAiSkills(s, sk, mode, llmState);
      if (s.llm && (force || !aiLoaded)) {
        if ($('#aiBase') && s.llm.baseUrl) $('#aiBase').value = s.llm.baseUrl;
        if ($('#aiModel') && s.llm.model) $('#aiModel').value = s.llm.model;
      }
      if (s.llm && $('#aiKey')) {
        $('#aiKey').placeholder = s.llm.hasKey ? '粘贴新 Key，留空不改' : '粘贴 API Key';
        if ($('#aiKeyHint')) {
          if (!s.llm.hasKey) $('#aiKeyHint').textContent = '还没有保存 Key';
          else if (s.llm.keySource === 'env') $('#aiKeyHint').textContent = '环境变量 WANYUAN_AI_KEY 已提供 ' + s.llm.keyHint + '；保存会写入本机配置';
          else $('#aiKeyHint').textContent = '已保存 ' + s.llm.keyHint + '；留空沿用';
        }
      }
      aiLoaded = true;
      refreshClassPendingBtn();
    }).catch(function(){
      if ($('#aiSkills')) $('#aiSkills').textContent = '读取失败，稍后重试';
    });
  }
  function classLabel(x){
    return (typeof KIND_LABEL !== 'undefined' && KIND_LABEL[x]) ? KIND_LABEL[x] : (x || '未分类');
  }

  function refreshClassPendingBtn(){
    var btn = $('#btnAiClassPending');
    if (!btn) return;
    api('/api/v1/ai/classify/pending').then(function(r){
      btn.textContent = '待确认分类' + (Number(r.total) ? '（' + r.total + '）' : '');
    }).catch(function(){ /* 页面其它部分仍可用，不因这个角标弹错 */ });
  }

  function showClassPending(){
    var mask = $('#poolDetailMask');
    if (!mask) return;
    var title = $('#poolDetailTitle'), sub = $('#poolDetailSub'), dot = $('#poolDetailDot');
    var body = $('#poolDetailBody'), acts = $('#poolDetailActs');
    api('/api/v1/ai/classify/pending').then(function(r){
      var items = r.items || [];
      if (title) title.textContent = '待确认分类';
      if (sub) sub.textContent = (r.total || 0) + ' 条低置信度建议';
      if (dot) dot.textContent = '类';
      if (!body || !acts) return;
      body.replaceChildren(); acts.replaceChildren();
      if (!items.length) {
        body.append(el('p', { class: 'hint', text: '没有待确认分类。低置信度建议不会自动写入源。' }));
      }
      items.forEach(function(item){
        var card = el('div', { class: 'pd-rows', style: 'margin-bottom:10px' });
        card.append(el('div', { class: 'pd-k', text: (item.name || item.id) + ' · ' + classLabel(item.from) + ' → ' + classLabel(item.to) }));
        card.append(el('div', { class: 'hint', text: '置信度 ' + Math.round((Number(item.confidence) || 0) * 100) + '%' + (item.reason ? ' · ' + item.reason : '') }));
        var apply = el('button', { class: 'btn mini primary', type: 'button', text: '采用' });
        var drop = el('button', { class: 'btn mini ghost', type: 'button', text: '忽略' });
        apply.addEventListener('click', function(){
          busy(apply, true);
          api('/api/v1/ai/classify/pending/' + encodeURIComponent(item.id), { method: 'POST', body: { action: 'apply', category: item.to } })
            .then(function(out){ toast('已采用：' + (out.name || item.name) + ' → ' + classLabel(out.group)); if (typeof loadSources === 'function') loadSources(); if (typeof loadPool === 'function') loadPool(); showClassPending(); refreshClassPendingBtn(); })
            .catch(fail).finally(function(){ busy(apply, false); });
        });
        drop.addEventListener('click', function(){
          busy(drop, true);
          api('/api/v1/ai/classify/pending/' + encodeURIComponent(item.id), { method: 'POST', body: { action: 'dismiss' } })
            .then(function(){ toast('已忽略'); showClassPending(); refreshClassPendingBtn(); })
            .catch(fail).finally(function(){ busy(drop, false); });
        });
        card.append(el('div', { class: 'row' }, [apply, drop]));
        body.append(card);
      });
      var close = el('button', { class: 'btn', type: 'button', text: '关闭' });
      close.addEventListener('click', poolDetailClose);
      acts.append(close);
      mask.hidden = false;
      document.body.style.overflow = 'hidden';
    }).catch(fail);
  }

  function aiBody(){
    var body = {
      baseUrl: ($('#aiBase').value || '').trim(),
      model: ($('#aiModel').value || '').trim(),
      apiKey: ($('#aiKey').value || '').trim()
    };
    if (!body.apiKey) delete body.apiKey;
    return body;
  }
  function aiCheck(body){
    if (!body.baseUrl) { toast('先填接口地址', true); if ($('#aiBase')) $('#aiBase').focus(); return false; }
    if (!body.model) { toast('先填模型名', true); if ($('#aiModel')) $('#aiModel').focus(); return false; }
    return true;
  }
  var aiSave = $('#btnAiSave');
  if (aiSave) aiSave.addEventListener('click', function(){
    var body = aiBody();
    if (!aiCheck(body)) return;
    busy(aiSave, true);
    aiState('保存中…');
    api('/api/v1/ai/config', { method: 'PUT', body: body })
      .then(function(r){
        if ($('#aiKey')) $('#aiKey').value = '';
        var ready = Boolean(r.llm && r.llm.enabled);
        aiState(ready ? '已保存，立即生效' : '已保存；再填 API Key 即可启用', ready ? 'ok' : 'bad');
        toast(ready ? '模型配置已保存' : '配置已保存，还差 API Key', !ready);
        loadAi(true);
      })
      .catch(function(err){
        aiState('保存失败', 'bad');
        fail(err);
      })
      .finally(function(){ busy(aiSave, false); });
  });
  var aiTest = $('#btnAiTest');
  if (aiTest) aiTest.addEventListener('click', function(){
    var body = aiBody();
    if (!aiCheck(body)) return;
    busy(aiTest, true);
    aiState('测试中…');
    api('/api/v1/ai/test', { method: 'POST', body: body })
      .then(function(r){
        var detail = r.ok ? '' : String(r.error || r.message || '检查地址、Key、模型').slice(0, 80);
        var node = $('#aiConfigState');
        if (node) node.title = r.ok ? '' : (r.error || '');
        aiState(r.ok ? ('连接成功 · ' + r.ms + 'ms') : ('连接失败 · ' + detail), r.ok ? 'ok' : 'bad');
        toast(r.message, !r.ok);
      })
      .catch(function(err){
        aiState('连接失败', 'bad');
        fail(err);
      })
      .finally(function(){ busy(aiTest, false); });
  });
  ['aiBase','aiModel','aiKey'].forEach(function(id){
    var input = $('#' + id);
    if (input) input.addEventListener('keydown', function(e){
      if (e.key === 'Enter') { e.preventDefault(); if (aiSave) aiSave.click(); }
    });
  });
  var makeBtn = $('#btnMake');
  if (makeBtn) makeBtn.addEventListener('click', function(){
    var url = $('#makeUrl').value.trim();
    if (!url) return toast('先填站点地址', true);
    busy(makeBtn, true); toast('探测中，约 10~40 秒');
    var engine = ($('#makeEngine') && $('#makeEngine').value) || 'drpy3';
    api('/api/v1/ai/make', { method: 'POST', body: { url: url, engine: engine, keyword: $('#makeKw').value || '测试', register: true } })
      .then(function(r){
        log('造源：' + url, r);
        var ok = r.ok && r.entry;
        toast(ok ? '造源成功并已入库：' + r.entry.name : '造源未通过自检，看输出', !ok);
        loadSources();
      })
      .catch(fail).finally(function(){ busy(makeBtn, false); });
  });
  var pendingBtn = $('#btnAiClassPending');
  if (pendingBtn) pendingBtn.addEventListener('click', showClassPending);

  var autoClass = $('#aiAutoClass');
  if (autoClass) {
    autoClass.checked = localStorage.getItem('wy.aiClassify') !== '0';
    autoClass.addEventListener('change', function(){
      localStorage.setItem('wy.aiClassify', autoClass.checked ? '1' : '0');
      toast(autoClass.checked ? '体检时会自动 AI 分类' : '已关闭自动分类（仍可手动跑）');
    });
  }
  var autoEnqueue = $('#aiAutoEnqueue');
  if (autoEnqueue) {
    autoEnqueue.checked = localStorage.getItem('wy.aiEnqueue') === '1';
    autoEnqueue.addEventListener('change', function(){
      localStorage.setItem('wy.aiEnqueue', autoEnqueue.checked ? '1' : '0');
      toast(autoEnqueue.checked ? '体检后会把规则可修的源加入队列（不自动消费）' : '已关闭体检后入队');
    });
  }

  /** 只跑分类：供源池批量调用。ids 为空时按 limit 取。 */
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
          : label + '：判 ' + r.checked + ' 条，采用 ' + r.applied + ' 条，改动 ' + r.changed + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条（手改/圣人/证据不足）' : '') + (r.pending ? '，待确认 ' + r.pending + ' 条' : '');
        setAiClassState(text, r.enabled === false || r.failed > 0);
        toast(text, r.enabled === false || r.failed > 0);
        refreshClassPendingBtn();
        if (r.applied) {
          if (typeof loadSources === 'function') loadSources();
          if (typeof loadPool === 'function') loadPool();
        }
        return r;
      })
      .catch(function(err){ setAiClassState('AI 分类失败：' + (err.message || err), true); fail(err); })
      .finally(function(){ busy(btn, false); });
  }

  $('#clearLog').addEventListener('click', function(e){ e.preventDefault(); $('#logBody').textContent = '就绪。'; });

  document.querySelectorAll('#view-api a[href^="/"]').forEach(function(a){
    var href = a.getAttribute('href');
    if (href) a.setAttribute('href', withToken(href));
  });


