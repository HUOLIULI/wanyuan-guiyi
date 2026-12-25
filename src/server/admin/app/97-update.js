  // ── 更新 ─────────────────────────────────────────────
  // 本体更新和内置音源更新放在同一页：一个是「程序」，一个是「音乐源」，
  // 用户不用再区分 GitHub 下载包和 LX 自定义源。
  var updState = { data: null, timer: null, restartAt: 0, music: null, musicSig: '' };
  var MUSIC_SRC_NAMES = { kg: '酷狗', tx: 'QQ', wy: '网易', kw: '酷我', mg: '咪咕', qs: '汽水' };
  // 与 src/core/enabled-state.js 的 ENABLED_REASONS 对应；patrol 即音乐连败自动停用。
  var MUSIC_REASON_TEXT = {
    manual: '人工停用',
    patrol: '连续测试失败达到阈值，已自动停用',
    quarantine: '健康隔离停用',
    probe: '探活不可达自动停用',
    prune: '清理任务停用',
    merged: '已合并停用',
    legacy: '历史停用状态'
  };

  function musicHealthText(s){
    var bits = [];
    if (s.lastTestAt) bits.push('上次测试 ' + agoText(s.lastTestAt));
    if (s.failCount > 0) bits.push('连败 ' + s.failCount + '/' + (s.healthThreshold || 3));
    if (s.status === 'ok') bits.push('测试通过');
    else if (s.status === 'degraded') bits.push('测试有警告');
    else if (s.status === 'failed') bits.push('测试失败');
    if (s.recoveredAt) bits.push('已于 ' + agoText(s.recoveredAt) + ' 人工恢复');
    return bits.join(' · ');
  }

  function musicDisableNode(s){
    if (s.enabled || !s.reason) return null;
    var auto = s.reason === 'patrol';
    var txt = (auto ? '已自动停用：' : '已停用：')
      + (MUSIC_REASON_TEXT[s.reason] || s.reason);
    if (s.enabledBy) txt += '（' + s.enabledBy + (s.enabledAt ? ' · ' + agoText(s.enabledAt) : '') + '）';
    return el('div', { class: 'msrc-err', text: txt });
  }

  function updPhaseText(p){
    return {
      idle: '空闲', checking: '检查中', downloading: '下载中', verifying: '校验中',
      extracting: '解包中', ready: '待重启', restarting: '重启中', done: '已完成', error: '失败'
    }[p] || p || '空闲';
  }

  function updActive(job){
    return !!job && ['checking', 'downloading', 'verifying', 'extracting', 'ready', 'restarting'].indexOf(job.phase) >= 0;
  }

  function renderUpdate(d){
    updState.data = d;
    var current = $('#updCurrent');
    if (current) current.textContent = 'v' + (d.currentVersion || '—');
    var flavor = $('#updFlavor');
    if (flavor) flavor.textContent = d.flavorLabel || d.flavor || '—';
    var latest = $('#updLatest');
    if (latest) latest.textContent = d.latest
      ? ('v' + d.latest.version + (d.latestStatus === 'newer' ? ' · 有新版'
        : d.latestStatus === 'overwrite' ? ' · 可覆盖更新'
        : d.latestStatus === 'older' ? ' · 上游较旧' : ' · 已是最新'))
      : '未检查';
    var checked = $('#updChecked');
    if (checked) checked.textContent = d.checkedAt ? agoText(d.checkedAt) : '还没检查';
    var desc = $('#updDesc');
    if (desc && d.latest) {
      desc.textContent = '当前安装 v' + d.currentVersion + '，上游最新 v' + d.latest.version +
        (d.latestStatus === 'overwrite' ? '。版本号相同，但上游资产更新时间更晚，可覆盖重装。'
          : d.updateAvailable ? '。下载后会校验 SHA256，再备份并替换当前程序。'
            : d.latestStatus === 'older' ? '。当前版本比上游 Release 新，不会降级。'
              : '。现在就是最新版本。');
    }
    var release = $('#updRelease');
    if (release && d.htmlUrl) release.href = d.htmlUrl;

    var job = d.job;
    var box = $('#updJob');
    if (box) {
      var show = !!job && !!job.phase && job.phase !== 'idle' && job.phase !== 'done';
      box.classList.toggle('hidden', !show);
      if (show) {
        var title = $('#updJobTitle');
        var pct = $('#updJobPct');
        var bar = $('#updJobBar');
        var msg = $('#updJobMsg');
        if (title) title.textContent = updPhaseText(job.phase) + (job.version ? ' · v' + job.version : '');
        if (pct) pct.textContent = (Number(job.progress) || 0) + '%';
        if (bar) bar.style.width = Math.max(2, Math.min(100, Number(job.progress) || 0)) + '%';
        if (msg) msg.textContent = job.error || job.message || '—';
      }
    }

    var apply = $('#updApply');
    if (apply) {
      apply.disabled = !d.updateAvailable || updActive(job);
      apply.textContent = updActive(job) ? (updPhaseText(job.phase) + '…') : (d.latestStatus === 'overwrite' ? '覆盖更新并重启' : '立即更新并重启');
    }
    var check = $('#updCheck');
    if (check) check.disabled = updActive(job) || (job && job.phase === 'checking');

    var ac = $('#updAutoCheck');
    if (ac) ac.checked = d.autoCheck !== false;
    var aa = $('#updAutoApply');
    if (aa) aa.checked = !!d.autoApply;

    var last = $('#updLast');
    var when = $('#updLastWhen');
    if (last) {
      var r = d.lastResult;
      if (r) {
        last.textContent = (r.ok ? '更新成功' : '更新失败') + (r.version ? ' · v' + r.version : '') +
          (r.error ? ' · ' + r.error : '') + (r.at ? ' · ' + agoText(r.at) : '');
      } else if (job && job.phase === 'done') {
        last.textContent = job.message || '更新完成';
      } else {
        last.textContent = '还没有执行过应用内更新。';
      }
    }
    if (when) when.textContent = d.checkedAt ? fmtTime(d.checkedAt) : '—';

    if (job && job.phase !== 'restarting') updState.restartAt = 0;
    if (updActive(job)) startUpdPoll();
    else stopUpdPoll();
  }

  function loadUpdateLog(){
    return api('/api/v1/system/update/log?lines=80').then(function(d){
      var pre = $('#updLog');
      if (!pre) return;
      pre.textContent = (d.lines && d.lines.length) ? d.lines.join('\n') : '还没有更新日志。';
      pre.scrollTop = pre.scrollHeight;
    }).catch(function(){});
  }

  function loadUpdate(){
    return api('/api/v1/system/update').then(function(d){
      renderUpdate(d);
      loadUpdateLog();
      loadMusicSources();
    }).catch(function(err){
      var desc = $('#updDesc');
      if (desc) desc.textContent = '更新服务不可用：' + (err.message || err);
    });
  }

  function stopUpdPoll(){
    if (updState.timer) clearTimeout(updState.timer);
    updState.timer = null;
  }

  function startUpdPoll(){
    if (updState.timer) return;
    var tick = function(){
      updState.timer = null;
      var view = $('#view-update');
      if (!view || !view.classList.contains('on')) return;
      api('/api/v1/system/update').then(function(d){
        renderUpdate(d);
        if (d.job && d.job.phase === 'restarting') {
          // 服务马上会断开：保持慢轮询，等新进程回来。
          if (!updState.restartAt) updState.restartAt = Date.now();
          if (Date.now() - updState.restartAt < 120000) {
            updState.timer = setTimeout(tick, 2500);
          }
          return;
        }
        if (updActive(d.job)) updState.timer = setTimeout(tick, 1500);
      }).catch(function(){
        // 重启窗口内 fetch 会失败，不算错误，继续等。
        if (!updState.restartAt) updState.restartAt = Date.now();
        if (Date.now() - updState.restartAt < 120000) updState.timer = setTimeout(tick, 2500);
      });
    };
    updState.timer = setTimeout(tick, 1000);
  }

  function musicSourceRow(s){
    var row = el('div', { class: 'msrc' + (s.enabled ? '' : ' off') });
    var main = el('div', { class: 'msrc-main' }, [
      el('div', { class: 'msrc-title' }, [
        el('b', { text: s.name }),
        el('span', { class: 'tag', text: 'v' + s.version }),
        s.bundled ? el('span', { class: 'tag', text: '随包' }) : el('span', { class: 'tag ok', text: '上游' }),
        s.upstream && s.upstream.updatable ? el('span', { class: 'tag warn', text: '有新版本 v' + s.upstream.latest.version }) : null
      ]),
      el('div', { class: 'msrc-meta muted', text: [
        s.author ? '作者 ' + s.author : '',
        s.supportedSources && s.supportedSources.length ? s.supportedSources.map(function(k){ return MUSIC_SRC_NAMES[k] || k; }).join(' / ') : '',
        s.upstream ? '上游 ' + s.upstream.repo : '随安装包提供',
        s.upstream && s.upstream.checkedAt ? '检查于 ' + agoText(s.upstream.checkedAt) : ''
      ].filter(Boolean).join(' · ') }),
      (function(){
        var txt = musicHealthText(s);
        if (!txt) return null;
        var color = s.status === 'failed' ? 'var(--bad,#ff6b81)'
          : s.status === 'degraded' ? 'var(--warn,#ffc35c)' : '';
        return el('div', {
          class: 'msrc-meta msrc-health',
          style: color ? ('color:' + color) : '',
          text: txt
        });
      })(),
      s.lastError && s.status === 'failed'
        ? el('div', { class: 'msrc-err', text: '测试错误：' + s.lastError }) : null,
      musicDisableNode(s),
      s.upstream && s.upstream.error ? el('div', { class: 'msrc-err', text: s.upstream.error }) : null
    ]);
    var sw = el('input', { type: 'checkbox' });
    sw.checked = !!s.enabled;
    sw.addEventListener('change', function(){
      busy(sw, true);
      api('/api/v1/music/sources/' + encodeURIComponent(s.id), { method: 'PATCH', body: { enabled: sw.checked } })
        .then(function(){ toast(sw.checked ? '已启用「' + s.name + '」' : '已停用「' + s.name + '」'); loadMusicSources(); })
        .catch(function(err){ sw.checked = !sw.checked; fail(err); })
        .finally(function(){ busy(sw, false); });
    });
    var acts = el('div', { class: 'msrc-acts' }, [
      el('label', { class: 'sw', title: s.enabled ? '停用' : (s.reason ? '启用（恢复）' : '启用') }, [sw, el('i')])
    ]);

    var testBtn = el('button', { class: 'btn mini ghost', type: 'button', text: '测试' });
    testBtn.addEventListener('click', function(){
      busy(testBtn, true);
      testBtn.textContent = '测试中…';
      api('/api/v1/music/sources/' + encodeURIComponent(s.id) + '/test', { method: 'POST', body: {} })
        .then(function(r){
          var label = { ok: '测试通过', degraded: '测试有警告', failed: '测试失败', unknown: '未完成测试' }[r.status] || '测试完成';
          toast(label + (r.autoDisabled ? '，连败已达阈值并自动停用' : ''), r.status === 'failed');
          loadMusicSources();
        })
        .catch(fail)
        .finally(function(){ busy(testBtn, false); testBtn.textContent = '测试'; });
    });
    acts.append(testBtn);

    if (s.upstream) {
      var chk = el('button', { class: 'btn mini ghost', type: 'button', text: '检查' });
      chk.addEventListener('click', function(){
        busy(chk, true);
        api('/api/v1/music/sources/check', { method: 'POST', body: { id: s.id } })
          .then(function(){ toast('已检查「' + s.name + '」'); loadMusicSources(); })
          .catch(fail).finally(function(){ busy(chk, false); });
      });
      acts.append(chk);
      if (s.upstream.updatable) {
        var up = el('button', { class: 'btn mini primary', type: 'button', text: '更新' });
        up.addEventListener('click', function(){
          busy(up, true);
          up.textContent = '更新中…';
          api('/api/v1/music/sources/' + encodeURIComponent(s.id) + '/update', { method: 'POST' })
            .then(function(r){ toast(r.message || '已更新'); loadMusicSources(); })
            .catch(fail).finally(function(){ busy(up, false); up.textContent = '更新'; });
        });
        acts.append(up);
      }
      if (s.backup) {
        var rb = el('button', { class: 'btn mini ghost', type: 'button', text: '回滚' });
        rb.addEventListener('click', function(){
          busy(rb, true);
          api('/api/v1/music/sources/' + encodeURIComponent(s.id) + '/rollback', { method: 'POST' })
            .then(function(r){ toast('已回滚到 v' + (r.version || '?')); loadMusicSources(); })
            .catch(fail).finally(function(){ busy(rb, false); });
        });
        acts.append(rb);
      }
    }
    row.append(main, acts);
    return row;
  }

  function renderMusicSources(d){
    var host = $('#musicSrcList');
    if (!host) return;
    var sig = JSON.stringify((d.sources || []).map(function(s){
      return [
        s.id, s.version, s.enabled, s.reason, s.enabledBy, s.enabledAt,
        s.status, s.failCount, s.lastTestAt, s.lastError, s.lastVerdict,
        s.healthThreshold, s.recoveredAt,
        s.upstream && s.upstream.status,
        s.upstream && s.upstream.latest && s.upstream.latest.version,
        s.backup
      ];
    }));
    if (sig === updState.musicSig) return;
    updState.musicSig = sig;
    host.replaceChildren();
    (d.sources || []).forEach(function(s){ host.append(musicSourceRow(s)); });
  }

  function loadMusicSources(){
    return api('/api/v1/music/sources').then(function(d){
      updState.music = d;
      renderMusicSources(d);
    }).catch(function(err){
      var host = $('#musicSrcList');
      if (host) host.replaceChildren(el('div', { class: 'muted', text: '音源管理不可用：' + (err.message || err) }));
    });
  }

  (function bindUpdate(){
    var check = $('#updCheck');
    if (check) check.addEventListener('click', function(){
      busy(check, true);
      check.textContent = '检查中…';
      api('/api/v1/system/update/check', { method: 'POST' })
        .then(function(d){ renderUpdate(d); toast(d.latestStatus === 'overwrite' ? ('发现同版本新构建 v' + d.latest.version) : d.updateAvailable ? ('发现新版本 v' + d.latest.version) : '已经是最新版本'); })
        .catch(fail)
        .finally(function(){ busy(check, false); check.textContent = '检查更新'; });
    });
    var apply = $('#updApply');
    if (apply) apply.addEventListener('click', function(){
      var d = updState.data;
      if (!d || !d.updateAvailable) return;
      if (!confirm((d.latestStatus === 'overwrite' ? '覆盖重装 v' : '更新到 v') + d.latest.version + '？\n\n会下载 ' + (d.latest.sizeText || '') + ' 的发布包，校验后备份并重启服务。\n重启期间这个页面会短暂断开，通常 10–30 秒内自动重连。')) return;
      busy(apply, true);
      updState.restartAt = 0;
      api('/api/v1/system/update/apply', { method: 'POST' })
        .then(function(r){
          if (r && r.job) renderUpdate(Object.assign({}, updState.data, { job: r.job }));
          toast('已开始下载，进度会显示在下面');
          startUpdPoll();
        })
        .catch(function(err){ fail(err); busy(apply, false); });
    });

    var ac = $('#updAutoCheck');
    if (ac) ac.addEventListener('change', function(){
      busy(ac, true);
      api('/api/v1/system/update/options', { method: 'PATCH', body: { autoCheck: ac.checked } })
        .then(function(d){ renderUpdate(d); toast(ac.checked ? '已开启自动检查' : '已暂停自动检查'); })
        .catch(function(err){ ac.checked = !ac.checked; fail(err); })
        .finally(function(){ busy(ac, false); });
    });
    var aa = $('#updAutoApply');
    if (aa) aa.addEventListener('change', function(){
      if (aa.checked && !confirm('开启自动更新？\n\n发现新版本后会自动下载、校验并重启服务，不再二次确认。')) {
        aa.checked = false;
        return;
      }
      busy(aa, true);
      api('/api/v1/system/update/options', { method: 'PATCH', body: { autoApply: aa.checked } })
        .then(function(d){ renderUpdate(d); toast(aa.checked ? '已开启自动更新' : '已关闭自动更新'); })
        .catch(function(err){ aa.checked = !aa.checked; fail(err); })
        .finally(function(){ busy(aa, false); });
    });
  })();
