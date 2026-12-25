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

  // ── 审计记录：动作、操作者、目标、结果、详情的只读视图 ─────
  var AUDIT_AUTO_KEY = 'wy.audit.auto';
  function auditStoredAuto(){
    try {
      var n = Number(localStorage.getItem(AUDIT_AUTO_KEY));
      return [0, 10, 30, 60].indexOf(n) >= 0 ? n : 0;
    } catch (e) { return 0; }
  }
  var auditState = {
    rows: [], total: 0, actions: [], actors: [],
    action: '', actor: '', result: '', q: '', limit: 200,
    autoSec: auditStoredAuto(), busy: false, timer: null, lastAt: 0
  };

  function auditQuery(extra){
    var lim = extra && extra.csv ? 5000 : auditState.limit;
    var parts = [
      'limit=' + encodeURIComponent(lim),
      'action=' + encodeURIComponent(auditState.action || ''),
      'actor=' + encodeURIComponent(auditState.actor || ''),
      'result=' + encodeURIComponent(auditState.result || ''),
      'q=' + encodeURIComponent(auditState.q || '')
    ];
    if (extra && extra.offset) parts.push('offset=' + encodeURIComponent(extra.offset));
    return parts.join('&');
  }

  function auditActions(list){
    var sel = $('#auditAction');
    if (!sel) return;
    var cur = auditState.action || '';
    var sig = (list || []).map(function(x){ return x.name + ':' + x.count; }).join('|');
    if (sel.getAttribute('data-sig') === sig) return;
    sel.setAttribute('data-sig', sig);
    sel.replaceChildren(el('option', { value: '', text: '全部动作' }));
    (list || []).forEach(function(x){
      sel.append(el('option', { value: x.name, text: x.name + '（' + x.count + '）' }));
    });
    sel.value = cur;
  }

  function auditShort(v, n){
    var s = String(v || '');
    return s.length > n ? s.slice(0, n) + '…' : s;
  }

  function auditActors(list){
    var sel = $('#auditActor');
    if (!sel) return;
    var cur = auditState.actor || '';
    var sig = (list || []).map(function(x){ return x.name + ':' + x.count; }).join('|');
    if (sel.getAttribute('data-sig') === sig) { sel.value = cur; return; }
    sel.setAttribute('data-sig', sig);
    sel.replaceChildren(el('option', { value: '', text: '全部操作者' }));
    (list || []).forEach(function(x){
      sel.append(el('option', { value: x.name, text: x.name + '（' + x.count + '）' }));
    });
    if (cur && !(list || []).some(function(x){ return x.name === cur; })) {
      sel.append(el('option', { value: cur, text: cur }));
    }
    sel.value = cur;
  }

  function auditSyncAi(){
    var btn = $('#btnAuditAi');
    if (!btn) return;
    var on = auditState.actor === 'ai';
    btn.classList.toggle('primary', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? '已只看 AI，再点一次看全部操作者' : '只看 AI / 自动任务写下的审计';
  }

  function auditStamp(ms){
    if (!ms) return '';
    var d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  function auditRefreshHint(){
    var hint = $('#auditHint');
    if (!hint) return;
    var filter = auditState.q || auditState.action || auditState.actor || auditState.result;
    var text = filter ? '筛选后 ' + auditState.total + ' 条' : '共 ' + auditState.total + ' 条';
    if (auditState.autoSec) text += ' · 每 ' + auditState.autoSec + ' 秒刷新';
    if (auditState.lastAt) text += ' · ' + auditStamp(auditState.lastAt);
    hint.textContent = text;
  }

  function renderAudit(){
    var body = $('#auditBody');
    if (!body) return;
    body.replaceChildren();
    var rows = auditState.rows || [];
    if (!rows.length){
      body.append(el('tr', {}, [el('td', { colspan: '6', class: 'muted', text: '没有匹配的审计记录。' })]));
    } else {
      rows.forEach(function(r){
        var detail = auditShort(r.detail, 180);
        body.append(el('tr', {}, [
          el('td', { class: 'muted', text: fmtTime(r.at) }),
          el('td', {}, [el('code', { text: r.action || '' })]),
          el('td', { class: 'muted', text: r.actor || '' }),
          el('td', { text: auditShort(r.target, 80), title: r.target || '' }),
          el('td', {}, [el('span', { class: 'badge ' + (r.result === 'ok' ? 'ok' : 'bad'), text: r.result || 'ok' })]),
          el('td', { class: 'muted', text: detail, title: r.detail || '' })
        ]));
      });
    }
    var cnt = $('#auditCount');
    if (cnt) cnt.textContent = '共 ' + auditState.total + ' 条，已显示 ' + rows.length + ' 条';
    auditRefreshHint();
    var more = $('#btnAuditMore');
    if (more) more.style.display = rows.length < auditState.total ? '' : 'none';
    var csv = $('#auditCsv');
    if (csv) csv.href = absUrl('/api/v1/audit.csv?' + auditQuery({ csv: true }));
    auditActions(auditState.actions);
    auditActors(auditState.actors);
    auditSyncAi();
  }

  function loadAudit(reset, opts){
    if (auditState.busy) return Promise.resolve();
    opts = opts || {};
    auditState.busy = true;
    var offset = reset ? 0 : (auditState.rows || []).length;
    var query = auditQuery({ offset: offset });
    var btn = $('#btnAuditRefresh');
    if (btn && reset && !opts.quiet) busy(btn, true);
    return api('/api/v1/audit?' + query)
      .then(function(d){
        auditState.actions = d.actions || [];
        auditState.actors = d.actors || [];
        auditState.total = Number(d.total) || 0;
        auditState.lastAt = Date.now();
        if (reset) auditState.rows = d.rows || [];
        else auditState.rows = (auditState.rows || []).concat(d.rows || []);
        renderAudit();
      })
      .catch(function(err){
        var body = $('#auditBody');
        if (body) body.replaceChildren(el('tr', {}, [el('td', { colspan: '6', class: 'muted', text: '审计读取失败：' + (err.message || err) })]));
      })
      .finally(function(){
        auditState.busy = false;
        if (btn && reset && !opts.quiet) busy(btn, false);
      });
  }

  function auditAutoTick(){
    if (!auditState.autoSec || auditState.busy || document.hidden) return;
    var view = $('#view-auto');
    if (!view || !view.classList.contains('on')) return;
    loadAudit(true, { quiet: true });
  }

  function auditStartAuto(){
    if (auditState.timer) { clearInterval(auditState.timer); auditState.timer = null; }
    if (!auditState.autoSec) return;
    auditState.timer = setInterval(auditAutoTick, auditState.autoSec * 1000);
  }

  function bindAudit(){
    var refresh = $('#btnAuditRefresh');
    if (refresh) refresh.addEventListener('click', function(){ loadAudit(true); });
    var action = $('#auditAction');
    if (action) action.addEventListener('change', function(){ auditState.action = action.value; loadAudit(true); });
    var actor = $('#auditActor');
    if (actor) actor.addEventListener('change', function(){ auditState.actor = actor.value; auditSyncAi(); loadAudit(true); });
    var ai = $('#btnAuditAi');
    if (ai) ai.addEventListener('click', function(){
      auditState.actor = auditState.actor === 'ai' ? '' : 'ai';
      var actorSel = $('#auditActor');
      if (actorSel) actorSel.value = auditState.actor;
      auditSyncAi();
      loadAudit(true);
    });
    var result = $('#auditResult');
    if (result) result.addEventListener('change', function(){ auditState.result = result.value; loadAudit(true); });
    var limit = $('#auditLimit');
    if (limit) limit.addEventListener('change', function(){ auditState.limit = Number(limit.value) || 200; loadAudit(true); });
    var q = $('#auditQ');
    if (q) {
      var timer;
      q.addEventListener('input', function(){
        clearTimeout(timer);
        timer = setTimeout(function(){ auditState.q = q.value.trim(); loadAudit(true); }, 260);
      });
    }
    var auto = $('#auditAuto');
    if (auto) {
      auto.value = String(auditState.autoSec);
      auto.addEventListener('change', function(){
        auditState.autoSec = Number(auto.value) || 0;
        try { localStorage.setItem(AUDIT_AUTO_KEY, String(auditState.autoSec)); } catch (e) {}
        auditStartAuto();
        auditRefreshHint();
        toast(auditState.autoSec ? ('审计每 ' + auditState.autoSec + ' 秒自动刷新') : '已关闭审计自动刷新');
      });
    }
    var more = $('#btnAuditMore');
    if (more) more.addEventListener('click', function(){ loadAudit(false); });
    auditStartAuto();
    document.addEventListener('visibilitychange', function(){ if (!document.hidden) auditAutoTick(); });
  }
  bindAudit();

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
    if (typeof loadProfiles === 'function') loadProfiles();
    loadAudit(true);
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

  // ── 配置快照：列表 + 一键恢复 ─────────────────────────
  function fmtBytes(n){
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function renderBackups(data){
    var host = $('#autoBackups');
    if (!host) return;
    host.replaceChildren();
    var items = (data && data.items) || [];
    if (!items.length) {
      host.append(el('div', { class: 'muted', text: '还没有配置快照。点「立即备份」生成一份；自动备份默认每天一次。' }));
      return;
    }
    items.slice(0, 10).forEach(function(b){
      var row = el('div', { class: 'autorow' });
      row.append(el('div', { class: 'automain' }, [
        el('div', { class: 'automtitle' }, [
          el('strong', { text: b.stamp }),
          b.files.indexOf('sources.runtime.json') >= 0 ? el('span', { class: 'tag', text: '含源表' }) : null
        ]),
        el('div', { class: 'autommeta muted', text: (b.files || []).join(' · ') + ' · ' + fmtBytes(b.bytes) })
      ]));
      var restore = el('button', { class: 'btn mini ghost', text: '恢复' });
      restore.addEventListener('click', function(){
        if (!confirm('恢复快照 ' + b.stamp + '？\n\n会先自动再备份当前配置，然后覆盖：\n' + (b.files || []).join('、') + '\n\n模块/出口开关若在快照里，恢复后需重启服务才生效。')) return;
        busy(restore, true);
        api('/api/v1/backups/restore', { method: 'POST', body: { stamp: b.stamp } })
          .then(function(r){
            toast('已恢复 ' + (r.files || []).length + ' 个文件' + (r.restartRequired ? '，请重启服务使模块/出口生效' : ''));
            loadBackups();
            if (r.reloaded) loadSources();
          })
          .catch(fail)
          .finally(function(){ busy(restore, false); });
      });
      row.append(el('div', { class: 'automctl' }, [restore]));
      host.append(row);
    });
  }

  function loadBackups(){
    var host = $('#autoBackups');
    if (!host) return;
    api('/api/v1/backups')
      .then(renderBackups)
      .catch(function(err){ host.replaceChildren(el('div', { class: 'muted', text: '快照读取失败：' + (err.message || err) })); });
  }

  var backupNow = $('#btnBackupNow');
  if (backupNow) {
    backupNow.addEventListener('click', function(){
      busy(backupNow, true);
      api('/api/v1/automation/backup/run', { method: 'POST' })
        .then(function(r){
          if (r && r.skipped) { toast(r.reason || '上一次还没跑完', true); return; }
          toast(r && r.ok === false ? '备份失败：' + (r.error || '未知错误') : '配置快照已生成');
          loadBackups();
        })
        .catch(fail)
        .finally(function(){ busy(backupNow, false); });
    });
  }

  loadBackups();

  // ── 访问配置档：每台设备一个只读 T4 令牌 ─────────────
  function profileScopeText(scope){
    scope = scope || {};
    var parts = [];
    if (scope.board) parts.push('板块 ' + scope.board);
    if (scope.group) parts.push('分类 ' + scope.group);
    if (scope.mediaType) parts.push('媒体 ' + scope.mediaType);
    if (scope.sources && scope.sources.length) parts.push('指定 ' + scope.sources.length + ' 个源');
    parts.push(scope.only === 'ok' ? '仅可用源' : '可信源');
    parts.push(scope.live === false ? '不含直播' : '含直播');
    return parts.join(' · ');
  }

  function showProfileToken(name, token){
    var box = $('#profileTokenBox');
    if (!box) return;
    if (!token) { box.hidden = true; box.replaceChildren(); return; }
    var routes = [
      ['T4', '/t4.json?token='],
      ['TVBox', '/json/all.json?token='],
      ['Legado', '/export/legado.json?token=']
    ];
    var rows = routes.map(function(r){
      var url = location.origin + r[1] + encodeURIComponent(token);
      return el('div', { style: 'margin:4px 0;word-break:break-all' }, [
        el('span', { class: 'muted', text: r[0] + '：' }),
        el('span', { text: url }),
        copyBtn(url, '复制')
      ]);
    });
    box.hidden = false;
    box.replaceChildren(
      el('b', { text: '「' + name + '」的令牌（只显示这一次，关掉就看不到了）' }),
      el('div', { style: 'margin:6px 0;word-break:break-all', text: token }),
      el('div', {}, [copyBtn(token, '复制令牌')]),
      el('div', { style: 'margin-top:6px' }, rows)
    );
  }

  var profileSelectedSources = [];
  var profileEditingId = '';
  var profileSourcesLoaded = false;
  var profileSourceQuery = '';

  function profileSourceSummary(){
    var btn = $('#btnProfilePick');
    if (btn) btn.textContent = profileSelectedSources.length ? '选择具体源（' + profileSelectedSources.length + '）' : '选择具体源';
    var box = $('#profileSourceSummary');
    if (box) box.textContent = profileSelectedSources.length
      ? '已选 ' + profileSelectedSources.length + ' 个源；只出这些源'
      : '未限定，按上方板块/分类/媒体范围出源';
    var count = $('#profileSourceCount');
    if (count) count.textContent = profileSelectedSources.length ? '已选 ' + profileSelectedSources.length : '';
  }

  function profileSourceMatch(x){
    if (!profileSourceQuery) return true;
    var q = profileSourceQuery.toLowerCase();
    return [x.name, x.id, x.engine, x.engineLabel, x.mediaType, x.board, x.group]
      .join(' ').toLowerCase().indexOf(q) >= 0;
  }

  function renderProfileSourceList(){
    var host = $('#profileSourceList');
    if (!host) return;
    if (!profileSourcesLoaded) {
      host.replaceChildren(el('div', { class: 'muted', text: '正在加载源列表…' }));
      return;
    }
    var list = (state.sources || []).filter(profileSourceMatch);
    host.replaceChildren();
    if (!list.length) {
      host.append(el('div', { class: 'muted', text: (state.sources || []).length ? '没有匹配的源，换个关键词。' : '还没有源。' }));
      profileSourceSummary();
      return;
    }
    var selected = {};
    profileSelectedSources.forEach(function(id){ selected[id] = true; });
    var frag = document.createDocumentFragment();
    list.slice(0, 500).forEach(function(x){
      var cb = el('input', { type: 'checkbox' });
      cb.checked = Boolean(selected[x.id]);
      cb.addEventListener('change', function(){
        if (cb.checked) {
          if (profileSelectedSources.indexOf(x.id) < 0) profileSelectedSources.push(x.id);
        } else {
          profileSelectedSources = profileSelectedSources.filter(function(id){ return id !== x.id; });
        }
        profileSourceSummary();
      });
      frag.append(el('label', {
        class: 'autorow',
        style: 'display:flex;cursor:pointer;align-items:center;justify-content:flex-start;gap:8px;padding:5px 2px;border-bottom:1px solid rgba(120,180,255,.08)'
      }, [
        cb,
        el('span', { style: 'display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;flex:1' }, [
          el('strong', { text: x.name || x.id }),
          el('span', { class: 'muted', text: ' · ' + (x.id || '') }),
          el('span', { class: 'tag', text: [x.mediaType || '', x.group || ''].filter(Boolean).join(' / ') || x.engine || '' })
        ]),
        x.enabled === false ? el('span', { class: 'tag', text: '停用' }) : null
      ].filter(Boolean)));
    });
    host.append(frag);
    if (list.length > 500) host.append(el('div', { class: 'muted', text: '只显示前 500 条，继续输入关键词缩小范围。' }));
    profileSourceSummary();
  }

  function loadProfileSources(){
    if (profileSourcesLoaded && (state.sources || []).length) {
      renderProfileSourceList();
      return Promise.resolve();
    }
    var host = $('#profileSourceList');
    if (host) host.replaceChildren(el('div', { class: 'muted', text: '正在加载源列表…' }));
    return loadSources().then(function(){
      profileSourcesLoaded = true;
      renderProfileSourceList();
    }).catch(function(err){
      if (host) host.replaceChildren(el('div', { class: 'muted', text: '源列表没加载出来：' + (err.message || err) }));
    });
  }

  function openProfileForm(p){
    var form = $('#profileForm');
    if (!form) return;
    profileEditingId = p && p.id ? p.id : '';
    var scope = (p && p.scope) || {};
    profileSelectedSources = Array.isArray(scope.sources) ? scope.sources.slice() : [];
    var set = function(id, value){ var n = $('#' + id); if (n) n.value = value || ''; };
    set('profileName', (p && p.name) || '');
    set('profileBoard', scope.board || '');
    set('profileGroup', scope.group || '');
    set('profileMedia', scope.mediaType || '');
    var only = $('#profileOnlyOk'); if (only) only.checked = scope.only === 'ok';
    var live = $('#profileLive'); if (live) live.checked = scope.live !== false;
    var title = $('#profileFormTitle'); if (title) title.textContent = profileEditingId ? '编辑配置档' : '新建配置档';
    var save = $('#btnProfileSave'); if (save) save.textContent = profileEditingId ? '保存' : '创建';
    form.hidden = false;
    var picker = $('#profileSourcePicker'); if (picker) picker.hidden = true;
    var search = $('#profileSourceSearch'); if (search) search.value = '';
    profileSourceQuery = '';
    profileSourceSummary();
    if (profileSourcesLoaded) renderProfileSourceList();
    var name = $('#profileName'); if (name) name.focus();
  }

  function renderProfiles(data){
    var host = $('#profileList');
    if (!host) return;
    host.replaceChildren();
    var items = (data && data.items) || [];
    if (!items.length) {
      host.append(el('div', { class: 'muted', text: '还没有配置档。新建后把订阅地址填进对应设备的壳子即可。' }));
      return;
    }
    items.forEach(function(p){
      var sw = el('input', { type: 'checkbox' });
      sw.checked = p.enabled !== false;
      sw.addEventListener('change', function(){
        busy(sw, true);
        api('/api/v1/profiles/' + encodeURIComponent(p.id), {
          method: 'POST',
          body: { action: 'update', enabled: sw.checked }
        }).then(function(){ toast(sw.checked ? '已启用「' + p.name + '」' : '已停用「' + p.name + '」'); loadProfiles(); })
          .catch(function(err){ sw.checked = !sw.checked; fail(err); })
          .finally(function(){ busy(sw, false); });
      });

      var edit = el('button', { class: 'btn mini', text: '编辑' });
      edit.addEventListener('click', function(){ openProfileForm(p); });

      var rotate = el('button', { class: 'btn mini', text: '轮换令牌' });
      rotate.addEventListener('click', function(){
        if (!confirm('轮换「' + p.name + '」的令牌？旧令牌会立即失效，使用它的设备需要重新填地址。')) return;
        busy(rotate, true);
        api('/api/v1/profiles/' + encodeURIComponent(p.id), { method: 'POST', body: { action: 'rotate' } })
          .then(function(r){ showProfileToken(p.name, r.token); toast('已轮换，旧令牌立即失效'); loadProfiles(); })
          .catch(fail)
          .finally(function(){ busy(rotate, false); });
      });

      var del = el('button', { class: 'btn mini danger', text: '删除' });
      del.addEventListener('click', function(){
        if (!confirm('删除配置档「' + p.name + '」？该令牌会立即失效，不可恢复。')) return;
        busy(del, true);
        api('/api/v1/profiles/' + encodeURIComponent(p.id), { method: 'DELETE' })
          .then(function(){ toast('已删除「' + p.name + '」'); loadProfiles(); })
          .catch(fail)
          .finally(function(){ busy(del, false); });
      });

      var last = p.lastUsedAt ? '最近使用 ' + agoText(p.lastUsedAt) : '还没用过';
      host.append(el('div', { class: 'autorow' + (p.enabled === false ? ' off' : '') }, [
        el('div', { class: 'automain' }, [
          el('div', { class: 'automtitle' }, [
            el('label', { class: 'sw' }, [sw, el('i')]),
            el('strong', { text: p.name }),
            el('span', { class: 'tag', text: p.tokenPreview || '无令牌' })
          ]),
          el('div', { class: 'automdesc', text: profileScopeText(p.scope) }),
          el('div', { class: 'autommeta muted', text: last })
        ]),
        el('div', { class: 'automctl' }, [edit, rotate, del])
      ]));
    });
  }

  function loadProfiles(){
    api('/api/v1/profiles')
      .then(renderProfiles)
      .catch(function(err){
        var host = $('#profileList');
        if (host) host.replaceChildren(el('div', { class: 'muted', text: '配置档没加载出来：' + (err.message || err) }));
      });
  }

  var profileNew = $('#btnProfileNew');
  if (profileNew) {
    profileNew.addEventListener('click', function(){
      var form = $('#profileForm');
      if (form && !form.hidden && !profileEditingId) { form.hidden = true; return; }
      openProfileForm(null);
    });
  }
  var profileCancel = $('#btnProfileCancel');
  if (profileCancel) {
    profileCancel.addEventListener('click', function(){
      var form = $('#profileForm');
      if (form) form.hidden = true;
      profileEditingId = '';
    });
  }
  var profilePick = $('#btnProfilePick');
  if (profilePick) {
    profilePick.addEventListener('click', function(){
      var picker = $('#profileSourcePicker');
      if (!picker) return;
      picker.hidden = !picker.hidden;
      if (!picker.hidden) {
        loadProfileSources();
        var search = $('#profileSourceSearch'); if (search) search.focus();
      }
    });
  }
  var profileSourceSearch = $('#profileSourceSearch');
  if (profileSourceSearch) {
    profileSourceSearch.addEventListener('input', function(){
      profileSourceQuery = profileSourceSearch.value.trim();
      renderProfileSourceList();
    });
  }
  var profileSourceAll = $('#btnProfileSourceAll');
  if (profileSourceAll) {
    profileSourceAll.addEventListener('click', function(){
      (state.sources || []).filter(profileSourceMatch).slice(0, 500).forEach(function(x){
        if (profileSelectedSources.indexOf(x.id) < 0) profileSelectedSources.push(x.id);
      });
      renderProfileSourceList();
    });
  }
  var profileSourceClear = $('#btnProfileSourceClear');
  if (profileSourceClear) {
    profileSourceClear.addEventListener('click', function(){
      profileSelectedSources = [];
      renderProfileSourceList();
    });
  }
  var profileSave = $('#btnProfileSave');
  if (profileSave) {
    profileSave.addEventListener('click', function(){
      var name = ($('#profileName') || {}).value || '';
      var scope = {
        board: (($('#profileBoard') || {}).value || ''),
        group: (($('#profileGroup') || {}).value || '').trim(),
        mediaType: (($('#profileMedia') || {}).value || ''),
        sources: profileSelectedSources.slice(),
        only: ($('#profileOnlyOk') && $('#profileOnlyOk').checked) ? 'ok' : 'trusted',
        live: !($('#profileLive') && !$('#profileLive').checked)
      };
      var editing = profileEditingId;
      busy(profileSave, true);
      var req = editing
        ? api('/api/v1/profiles/' + encodeURIComponent(editing), { method: 'POST', body: { action: 'update', name: name, scope: scope } })
        : api('/api/v1/profiles', { method: 'POST', body: { name: name, scope: scope } });
      req.then(function(r){
          if (!editing) showProfileToken(r.profile.name, r.token);
          toast(editing ? '配置档已保存' : '配置档已创建，令牌只显示这一次');
          var form = $('#profileForm');
          if (form) form.hidden = true;
          profileEditingId = '';
          loadProfiles();
        })
        .catch(fail)
        .finally(function(){ busy(profileSave, false); });
    });
  }

  // ── 告警通知与阈值（只读展示） ─────────────────────
  // 阈值的唯一事实源是服务端 AlertService（config/sources.json 的 alerts 段），
  // 这里不做假的保存按钮：当前没有告警配置写回接口，改值需编辑配置后重启。
  (function initAlertsCard(){
    var anchor = $('#autoList');
    // 不向 page.html 加结构；卡片以 class 标识，避免重复注入与新增静态 id。
    if (!anchor || document.querySelector('.alerts-card')) return;

    var body = el('div', { class: 'autolist alerts-body' }, [
      el('div', { class: 'muted', text: '告警配置加载中…' })
    ]);
    var stateLine = el('span', { class: 'muted alerts-state', text: '' });
    var testBtn = el('button', {
      class: 'btn mini alerts-test-btn',
      type: 'button',
      text: '发送测试告警'
    });
    testBtn.addEventListener('click', function(){
      busy(testBtn, true);
      api('/api/v1/alerts/test', { method: 'POST' })
        .then(function(r){
          if (r && r.sent) toast('测试告警已发送');
          else toast('未发送：' + ((r && r.reason) || '未知原因'), true);
        })
        .catch(fail)
        .finally(function(){ busy(testBtn, false); });
    });

    var card = el('div', {
      class: 'panel alerts-card',
      style: 'margin:14px 0 0'
    }, [
      el('div', { class: 'bar' }, [
        el('strong', { style: 'font-size:14px', text: '告警通知' }),
        stateLine,
        el('span', { class: 'spacer' }),
        testBtn
      ]),
      el('p', {
        class: 'hint',
        style: 'margin:0 0 10px',
        text: '同类告警按分钟冷却；订阅连败、源批量失效、T4/聚合出口生成失败会分别通知。阈值在 config/sources.json 的 alerts 段配置，修改后重启生效。'
      }),
      body
    ]);
    anchor.before(card);

    function thresholdRow(label, value, desc, keys){
      return el('div', { class: 'autorow' }, [
        el('div', { class: 'automain' }, [
          el('div', { class: 'automtitle' }, [el('strong', { text: label })]),
          el('div', { class: 'automdesc', text: desc }),
          el('div', { class: 'autommeta muted' }, [
            el('code', { text: keys })
          ])
        ]),
        el('div', { class: 'automctl' }, [el('span', { class: 'tag', text: value })])
      ]);
    }

    function render(s){
      var enabled = !!s.enabled;
      stateLine.textContent = enabled
        ? '已启用 · ' + (s.webhook || 'Webhook 已配置')
        : '未启用（配置 alerts.enabled=true 与 alerts.webhook 后生效）';
      var ratioPct = Math.round((Number(s.batchDeadRatio) || 0) * 100);
      var playPct = Math.round((Number(s.playFailRatio) || 0) * 100);
      body.replaceChildren(
        thresholdRow(
          '订阅连续失败',
          (s.subscriptionFailThreshold || 3) + ' 次',
          '同一条订阅连续失败达到次数后告警；订阅退避为 12h→24h→48h→72h，手动刷新不受退避限制。',
          'alerts.subscriptionFailThreshold（默认 3）'
        ),
        thresholdRow(
          '源批量失效',
          'max(' + (s.batchDeadMin || 5) + ', 参与数×' + ratioPct + '%)',
          '一轮巡检新增失效源达到该阈值时告警，并附最多 5 个样例源名；持续失败的源只在首次进入失败集合时计入新增。',
          'alerts.batchDeadMin（默认 5）/ alerts.batchDeadRatio（默认 0.1）'
        ),
        thresholdRow(
          '播放深检失败率',
          playPct + '%',
          '播放深检样本足够且失败率超过该比例时告警（既有能力）。',
          'alerts.playFailRatio（默认 0.3）'
        ),
        thresholdRow(
          '同类告警冷却',
          (s.minIntervalMinutes || 30) + ' 分钟',
          '同一告警类型在冷却窗口内不重复发送；不同出口（如纯净/成人、T4/TVBox）分别计数。',
          'alerts.minIntervalMinutes（默认 30）'
        ),
        thresholdRow(
          '出口生成失败',
          '异常或 0 条',
          'T4/TVBox/Legado 出口实时构建抛错（4xx 参数与出口闸门错误除外）或成功但产出为 0 条时告警；last-good 回退成功仍会记录构建异常。',
          '复用 alerts.minIntervalMinutes 冷却'
        )
      );
    }

    api('/api/v1/alerts')
      .then(render)
      .catch(function(err){
        body.replaceChildren(el('div', {
          class: 'muted',
          text: '告警配置没加载出来：' + (err.message || err)
        }));
      });
  })();
