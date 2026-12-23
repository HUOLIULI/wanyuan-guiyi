  // ── 自动化 ─────────────────────────────────────────────
  // 作业的开关、间隔、上次结果都在服务端（config/automation.json），
  // 这里只做展示和下发，刷新页面不会把用户设置冲掉。

  function fmtNext(t){
    if (!t) return '未排期';
    var diff = t - Date.now();
    if (diff <= 0) return '马上跑';
    var h = Math.round(diff / 3600000);
    if (h < 1) return Math.max(1, Math.round(diff / 60000)) + ' 分钟后';
    if (h < 48) return h + ' 小时后';
    return Math.round(h / 24) + ' 天后';
  }
  var AUTO_INTERVALS = [[6, '6 小时'], [12, '12 小时'], [24, '每天'], [72, '3 天'], [168, '每周']];

  function quarantineRows(data){
    return (data && data.quarantined || []).filter(function(x){ return x && x.enabled === false; });
  }

  /** 自动隔离清单：重新启用前先让人看到条数、名称、原因，按钮不再是一个盲盒。 */
  function renderQuarantine(data){
    var host = $('#autoQuarantine');
    if (!host) return;
    var list = quarantineRows(data);
    var btn = $('#btnAutoRestore');
    if (btn) {
      btn.textContent = list.length ? '重新启用被自动停用的源（' + list.length + '）' : '重新启用被自动停用的源';
      btn.disabled = !list.length;
      btn.title = list.length
        ? '重新启用这 ' + list.length + ' 条被自动停用的源；人工停用的不在其中'
        : '当前没有待重新启用的自动隔离源';
    }
    if (!list.length) {
      host.hidden = true;
      host.textContent = '';
      return;
    }
    host.hidden = false;
    host.replaceChildren();
    host.append(el('b', { text: '待重新启用的自动隔离源 ' + list.length + ' 条' }));
    var lines = list.slice(0, 20).map(function(x){
      return '· ' + x.name + '（' + x.id + '）' + (x.at ? ' · ' + fmtTime(x.at) : '') + ' · ' + x.reason;
    });
    if (list.length > 20) lines.push('…另有 ' + (list.length - 20) + ' 条');
    host.append(el('div', { class: 'muted', text: lines.join('\n') }));
  }

  function renderAuto(data){
    modState.auto = data;
    var host = $('#autoList');
    if (!host) return;
    host.replaceChildren();
    var jobs = data.jobs || [];
    jobs.forEach(function(j){
      var row = el('div', { class: 'autorow' + (j.enabled ? '' : ' off') });

      var sw = el('input', { type: 'checkbox' });
      sw.checked = !!j.enabled;
      sw.addEventListener('change', function(){
        busy(sw, true);
        api('/api/v1/automation/' + j.id, { method: 'PATCH', body: { enabled: sw.checked } })
          .then(function(){ toast(sw.checked ? '已开启「' + j.title + '」' : '已暂停「' + j.title + '」'); loadAuto(); })
          .catch(function(err){ sw.checked = !sw.checked; fail(err); })
          .finally(function(){ busy(sw, false); });
      });

      var sel = el('select', { class: 'catpick', title: '运行间隔' });
      AUTO_INTERVALS.forEach(function(pair){
        var o = el('option', { value: pair[0], text: pair[1] });
        if (Number(j.everyHours) === pair[0]) o.selected = true;
        sel.append(o);
      });
      if (!AUTO_INTERVALS.some(function(p){ return p[0] === Number(j.everyHours); })) {
        sel.append(el('option', { value: j.everyHours, text: j.everyHours + ' 小时', selected: true }));
      }
      sel.addEventListener('change', function(){
        sel.disabled = true;
        api('/api/v1/automation/' + j.id, { method: 'PATCH', body: { everyHours: Number(sel.value) } })
          .then(function(){ toast('「' + j.title + '」改为每 ' + sel.options[sel.selectedIndex].text + ' 跑一次'); loadAuto(); })
          .catch(function(err){ fail(err); })
          .finally(function(){ sel.disabled = false; });
      });

      var run = el('button', { class: 'btn mini', text: j.running ? '跑着…' : '跑一次' });
      run.disabled = !!j.running;
      run.addEventListener('click', function(){
        busy(run, true);
        run.textContent = '跑着…';
        api('/api/v1/automation/' + j.id + '/run', { method: 'POST' })
          .then(function(r){
            if (r && r.skipped) { toast(r.reason || '上一次还没跑完', true); return; }
            toast((r && r.ok ? '完成：' : '失败：') + describeAuto(r));
            loadAuto();
          })
          .catch(fail)
          .finally(function(){ busy(run, false); run.textContent = '跑一次'; });
      });

      var last = j.lastResult;
      var lastText = last
        ? (last.ok ? describeAuto(last) : '失败：' + (last.error || '未知错误')) + ' · ' + agoText(last.at)
        : '还没跑过';

      row.append(el('div', { class: 'automain' }, [
        el('div', { class: 'automtitle' }, [
          el('label', { class: 'sw' }, [sw, el('i')]),
          el('strong', { text: j.title }),
          last && !last.ok ? el('span', { class: 'tag danger', text: '上次失败' }) : null
        ]),
        el('div', { class: 'automdesc', text: j.desc }),
        el('div', { class: 'autommeta muted', text: lastText + ' · 下次 ' + fmtNext(j.nextRun) })
      ]));
      row.append(el('div', { class: 'automctl' }, [sel, run]));
      host.append(row);
    });

    var log = $('#autoLog');
    if (log) {
      log.textContent = data.summary
        ? '总开关：' + (data.summary.enabled ? '开' : '暂停') + ' · ' + data.summary.enabledJobs + '/' + data.summary.jobs + ' 个作业在跑 · 最近一次 ' + agoText(data.summary.lastRun)
        : '';
    }
    var master = $('#autoMaster');
    if (master) master.checked = !(data.summary && data.summary.enabled === false);
    renderQuarantine(data);
  }

  function describeAuto(r){
    if (!r) return '无结果';
    if (r.error) return r.error;
    if (r.summary) return r.summary;
    if (r.summary === undefined && r.files !== undefined) return '完成';
    return '完成';
  }

  function loadAuto(){
    api('/api/v1/automation')
      .then(function(d){ renderAuto(d); })
      .catch(function(err){
        var host = $('#autoList');
        if (host) host.replaceChildren(el('div', { class: 'muted', text: '自动化没启用：' + (err.message || err) }));
      });
  }

  var autoMaster = $('#autoMaster');
  if (autoMaster) {
    autoMaster.addEventListener('change', function(){
      busy(autoMaster, true);
      api('/api/v1/automation', { method: 'PATCH', body: { enabled: autoMaster.checked } })
        .then(function(){ toast(autoMaster.checked ? '自动化已开启' : '自动化已暂停（手动仍可跑）'); loadAuto(); })
        .catch(function(err){ autoMaster.checked = !autoMaster.checked; fail(err); })
        .finally(function(){ busy(autoMaster, false); });
    });
  }

  var autoRestore = $('#btnAutoRestore');
  if (autoRestore) {
    autoRestore.addEventListener('click', function(){
      var list = quarantineRows(modState.auto || {});
      if (!list.length) { toast('当前没有待重新启用的自动隔离源'); return; }
      var names = list.slice(0, 10).map(function(x){ return x.name + '（' + x.id + '）'; }).join('\n');
      if (list.length > 10) names += '\n…另有 ' + (list.length - 10) + ' 条';
      if (!confirm('重新启用这 ' + list.length + ' 条被自动停用的源？\n\n' + names + '\n\n人工停用的不受影响。')) return;
      busy(autoRestore, true);
      api('/api/v1/automation/restore', { method: 'POST' })
        .then(function(r){ toast('已重新启用 ' + (r.restored || 0) + ' 条源'); loadAuto(); loadSources(); })
        .catch(fail)
        .finally(function(){ busy(autoRestore, false); });
    });
  }
