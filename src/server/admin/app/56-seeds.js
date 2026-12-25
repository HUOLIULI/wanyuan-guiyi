  // —— 种子清单：内置模板 + 一键导入一批 ——
  // 模板只描述形态，站点由用户填；清单一律先预检（dryRun）再入库，不做盲导。
  var seedState = { templates: [], current: null, params: {}, expanded: null };

  function seedDownload(name, text){
    try {
      var blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.append(a);
      a.click();
      setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 0);
      return true;
    } catch (e) { return false; }
  }

  function seedFields(tpl, box){
    box.innerHTML = '';
    seedState.params = {};
    (tpl.params || []).forEach(function(p){
      var input = p.multiline
        ? el('textarea', { rows: '4', placeholder: p.placeholder || '' })
        : el('input', { type: 'text', placeholder: p.placeholder || '' });
      input.className = 'seed-param';
      input.setAttribute('data-key', p.key);
      input.addEventListener('input', function(){
        seedState.params[p.key] = input.value;
      });
      seedState.params[p.key] = '';
      box.append(el('div', { class: 'seed-param-row' }, [
        el('label', { class: 'fld', text: p.label + (p.required ? '（必填）' : '') }),
        input,
        p.hint ? el('div', { class: 'hint', text: p.hint }) : null
      ]));
    });
  }

  function seedPick(id){
    var tpl = seedState.templates.find(function(t){ return t.id === id; });
    if (!tpl) return;
    seedState.current = tpl;
    seedFields(tpl, seedParamBox);
    seedOut.textContent = '';
    seedOutWrap.classList.add('hidden');
    seedDesc.textContent = tpl.desc || '';
  }

  var seedCard = el('div', { class: 'panel inset seed-card' }, [
    el('h4', { text: '种子清单：选模板生成地址，或整份清单一键导入' }),
    el('div', { class: 'hint', text: '模板只描述接口形态（苹果CMS / TVBox / Legado / m3u …），具体站点由你填；清单先预检看清识别结果，再确认入库。' }),
    el('div', { class: 'row', style: 'margin-top:8px' }, [
      el('select', { class: 'seed-tpl', 'aria-label': '选择模板' }),
      el('button', { class: 'btn', type: 'button', text: '生成地址', onclick: function(){
        if (!seedState.current) return toast('先选一个模板', true);
        api('/api/v1/seeds/expand', { method: 'POST', body: { template: seedState.current.id, params: seedState.params } }).then(function(r){
          var lines = (r.urls && r.urls.length) ? r.urls : [r.text || ''];
          seedOut.textContent = lines.filter(Boolean).join('\n');
          seedOutWrap.classList.remove('hidden');
          log('模板生成地址', r);
          if (!lines.filter(Boolean).length) toast('没有生成出地址，检查参数', true);
        }).catch(fail);
      } })
    ])
  ]);
  var seedDesc = el('div', { class: 'hint seed-desc', text: '' });
  var seedParamBox = el('div', { class: 'seed-params' });
  var seedOut = el('pre', { class: 'seed-out' });
  var seedOutWrap = el('div', { class: 'hidden' }, [
    seedOut,
    el('div', { class: 'row' }, [
      el('button', { class: 'btn', type: 'button', text: '填入批量框并预览', onclick: function(){
        var text = seedOut.textContent.trim();
        if (!text) return toast('先生成地址', true);
        var ta = $('#batchText');
        if (!ta) return toast('没找到批量输入框', true);
        ta.value = text;
        ta.dispatchEvent(new Event('input'));
        var pv = $('#btnPreview');
        if (pv) pv.click();
      } })
    ])
  ]);
  seedCard.append(seedDesc, seedParamBox, seedOutWrap);

  var seedListText = el('textarea', { rows: '4', class: 'seed-list-text', placeholder: '一行一条地址；也可以写成「名称,地址」；或直接粘 {items:[...]} 清单 JSON' });
  var seedListInput = el('input', { type: 'text', class: 'seed-list-url', placeholder: '清单地址（.json / .txt），先拉下来看再导入' });
  var seedListOut = el('pre', { class: 'seed-out' });
  var seedListWrap = el('div', { class: 'hidden' }, [seedListOut]);

  function seedRenderExpand(r){
    seedListWrap.classList.remove('hidden');
    var s = r.summary || {};
    var lines = [];
    lines.push('清单条目 ' + (s.total || 0) + ' · 展开地址 ' + (s.expanded || 0) + ' · 重复 ' + (s.duplicates || 0) + ' · 出错 ' + (s.errors || 0));
    if (r.planId === undefined && r.urls) lines.push('（只是展开，还没识别引擎）');
    (r.items || []).slice(0, 40).forEach(function(it){
      lines.push('· ' + (it.nameTagged || it.name) + ' — ' + it.engineLabel + (it.duplicateOf ? '（已存在）' : ''));
    });
    (r.errors || []).slice(0, 10).forEach(function(e){
      lines.push('! ' + (e.index !== undefined ? '#' + e.index + ' ' : '') + (e.reason || e.error || ''));
    });
    (r.duplicates || []).slice(0, 10).forEach(function(d){
      lines.push('- 重复：' + d.url);
    });
    seedListOut.textContent = lines.join('\n');
  }

  function seedListBody(){
    var text = seedListText.value.trim();
    var url = seedListInput.value.trim();
    if (!text && !url) return null;
    return url ? { url: url } : { text: text };
  }

  seedCard.append(
    el('div', { class: 'seed-import' }, [
      el('label', { class: 'fld', text: '整份清单（内置格式 / 纯地址 / Markdown 列表）' }),
      seedListText,
      el('div', { class: 'row' }, [
        seedListInput,
        el('button', { class: 'btn', type: 'button', text: '先拉清单', onclick: function(){
          var url = seedListInput.value.trim();
          if (!url) return toast('先填清单地址', true);
          api('/api/v1/seeds/fetch', { method: 'POST', body: { url: url } }).then(function(r){
            seedListText.value = r.text || '';
            log('清单已拉取：' + (r.bytes || 0) + ' 字节', r.preview || {});
            toast('拉到清单：可解析 ' + ((r.preview && r.preview.expanded) || 0) + ' 条');
          }).catch(fail);
        } })
      ]),
      el('div', { class: 'row' }, [
        el('button', { class: 'btn', type: 'button', text: '清单一键预检', onclick: function(){
          var body = seedListBody();
          if (!body) return toast('先粘清单或填清单地址', true);
          api('/api/v1/seeds/import', { method: 'POST', body: body }).then(function(r){
            seedState.expanded = body;
            seedRenderExpand(r);
            log('清单预检', r.summary);
            toast('预检完成：可入库 ' + ((r.summary && (r.summary.total - (r.summary.duplicates || 0))) || 0) + ' 条');
          }).catch(fail);
        } }),
        el('button', { class: 'btn primary', type: 'button', text: '确认导入这一批', onclick: function(){
          var body = seedListBody();
          if (!body) return toast('先粘清单或填清单地址', true);
          body.dryRun = false;
          api('/api/v1/seeds/import', { method: 'POST', body: body }).then(function(r){
            seedRenderExpand(r);
            log('种子清单一键导入：新增 ' + r.count + '，跳过重复 ' + r.duplicated, r.sources);
            toast('入库 ' + r.count + ' 条' + (r.duplicated ? '，跳过重复 ' + r.duplicated : ''));
            if (typeof loadSources === 'function') loadSources();
          }).catch(fail);
        } }),
        el('button', { class: 'btn', type: 'button', text: '导出当前源池为清单', onclick: function(){
          api('/api/v1/seeds/export', { method: 'POST', body: {} }).then(function(r){
            var ok = seedDownload('wanyuan-seeds-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify(r.list, null, 2));
            log('导出清单：' + r.count + ' 条（扫描 ' + r.scanned + '）', r.list);
            toast(ok ? ('已导出 ' + r.count + ' 条清单') : '浏览器拦了下载，看操作输出里的内容');
            if (!ok) seedListOut.textContent = JSON.stringify(r.list, null, 2);
            seedListWrap.classList.remove('hidden');
          }).catch(fail);
        } })
      ]),
      seedListWrap
    ])
  );

  (function mountSeeds(){
    var panel = $('#importPanel');
    if (!panel) return;
    var h3 = panel.querySelector('h3');
    panel.insertBefore(seedCard, h3 && h3.nextSibling ? h3.nextSibling : panel.firstChild);
    seedParamBox.innerHTML = '';
    api('/api/v1/seeds/templates').then(function(r){
      seedState.templates = r.templates || [];
      var sel = seedCard.querySelector('select.seed-tpl');
      if (!sel) return;
      sel.innerHTML = '';
      seedState.templates.forEach(function(t){
        sel.append(el('option', { value: t.id, text: t.label + '（' + t.category + '）' }));
      });
      var first = seedState.templates.find(function(t){ return t.id === 'maccms.api'; }) || seedState.templates[0];
      if (first) { sel.value = first.id; seedPick(first.id); }
      sel.addEventListener('change', function(){ seedPick(sel.value); });
    }).catch(function(err){
      seedDesc.textContent = '模板加载失败：' + (err && err.message ? err.message : '未知错误');
    });
  })();
