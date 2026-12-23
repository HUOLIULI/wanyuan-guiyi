  // ---------------- 巡检（自动维护） ----------------
  // 这一条只做三件事：显示节奏与上次结果、试跑一轮、按体检重新启用被停用的源。
  // 判断源好坏仍由体检负责，这里不重复任何判据。
  (function bindPatrol(){
    var bar = $('#patrolBar');
    if (!bar) return;
    var polling = null;

    var fmt = window.__wyFmtShortTime;

    // 巡检状态要能被状态列读到（徽标要不要显示「受保护」），变化时重画一次列表
    var lastSig = '';
    var lastProgressDone = 0;
    function syncState(d){
      state.patrol = d || null;
      // 签名只取会改变列表内容的部分，避免轮询每 5 秒重画一遍 285 行
      var sig = d
        ? [d.running ? 1 : 0, (d.keep || []).length, d.pendingTotal || 0, (d.clusters || []).length].join('/')
        : 'none';
      if (sig !== lastSig) {
        lastSig = sig;
        if (typeof renderSources === 'function') renderSources();
        if (typeof renderPoolBody === 'function') renderPoolBody();
      }
    }

    function render(d){
      syncState(d);
      if (!d) { bar.hidden = true; return; }
      bar.hidden = false;
      // 巡检进度统一进顶部维护进度条；巡检条本身只留一句状态，不塞第二根进度。
      var pg = d.progress;
      if (pg && window.__maintProgress) {
        if (d.running) {
          var pgLabel = '巡检 · ' + (pg.label || '进行中');
          window.__maintProgress.start(pgLabel, Number(pg.total) || 0, pg.total ? ('已检 ' + (pg.done || 0) + ' / ' + pg.total) : '正在准备巡检…');
          if (pg.total) window.__maintProgress.set(pg.done || 0, pg.total, '已检 ' + (pg.done || 0) + ' / ' + pg.total);
        } else if (pg.phase === 'done' && pg.finishedAt && pg.finishedAt !== lastProgressDone) {
          lastProgressDone = pg.finishedAt;
          window.__maintProgress.finish('巡检完成：通过 ' + (pg.ok || 0) + ' / 未通过 ' + (pg.dead || 0));
        }
      }
      var s = d.summary;
      /* 汇总里板块批次和「优先复检那批」是分开统计的（防止同一源一轮被打两次），
         但用户只想知道「这轮查了多少、通过多少」。不加这一句，236 通过 184 未通过 52
         跟源库 252 条对不上，差的那 16 条像凭空消失。 */
      var pz = s && s.priority ? s.priority : null;
      var tot = s ? (s.total || 0) + (pz ? pz.total : 0) : 0;
      var okN = s ? (s.ok || 0) + (pz ? pz.ok : 0) : 0;
      var deadN = s ? (s.dead || 0) + (pz ? pz.dead : 0) : 0;
      var healedN = s ? (s.healed || 0) : 0;
      var last = s
        ? '上次 ' + fmt(d.lastRunAt) + ' · 查 ' + tot + ' 通过 ' + okN + ' / 未通过 ' + deadN
          + (healedN ? ' · 自愈 ' + healedN : '')
        : '还没跑过';
      var pace = d.enabled
        ? '每 ' + d.intervalMin + ' 分钟自动体检一轮' + (d.nextRunAt ? '（下次 ' + fmt(d.nextRunAt) + '）' : '')
        : '自动体检已关闭';
      var pending = d.pendingTotal || 0;
      var revived = (d.disabledByPatrol || []).length;
      var removedN = (d.removed || []).length;
      // 策略写出来，不然「源怎么自己关了」没人知道是规则干的
      var policy = d.autoDisable ? '连败 ' + d.threshold + ' 次停用' : '不自动停用';
      // 单源站不参与「整站删源」：一条源就是整站，删它等于加了个更快的死刑，那该走停用线
      if (d.autoRemove) policy += '、多源站失效 ' + d.removeAfter + ' 轮删源（单源站只停用）';
      // 音源没有站点，删源规则是另一条线：连败到「停用阈值 + removeAfter」且库里没有同款可用源才删
      if (d.autoRemove) policy += '、音源连败 ' + ((d.threshold || 3) + (d.removeAfter || 2)) + ' 轮且无同款才删';
      // 板块明细放 title 里：巡检条本身只该给「这轮查了多少、通过多少」，
      // 但用户点开某一栏时会想知道「这一栏上次是什么时候查的、现在库里多少条」
      var boardTip = Object.keys(d.boards || {}).map(function(b){
        var x = d.boards[b] || {};
        var label = { legado: '书源', tvbox: '影视', music: '音乐', iptv: '直播' }[b] || b;
        return label + ' 上轮 ' + (x.total || 0) + ' 条（现 ' + (x.now == null ? x.total : x.now) + '）' +
          ' 通过 ' + (x.ok || 0) + (x.at ? ' · ' + fmt(x.at) : '');
      }).join('\n');
      bar.innerHTML =
        '<span class="pdot' + (d.running ? ' on' : '') + '"></span>' +
        '<span class="ptext" title="' + escHtml(boardTip || '还没跑过') + '">' + escHtml(pace) + ' · ' + escHtml(d.running ? '正在巡检…' : last) +
        escHtml(' · ' + policy) +
        (pending ? escHtml(' · ' + pending + ' 个源在连续失败计数中') : '') + '</span>' +
        ((d.clusters || []).length
          ? '<button class="btn mini ghost" id="btnPatrolClu" title="同一个站下多个源一起失败，按站点问题处理，不记到单源头上">' +
            (d.clusters || []).length + ' 组站点异常' + '</button>'
          : '') +
        '<span class="spacer"></span>' +
        (removedN ? '<button class="btn mini ghost" id="btnPatrolRemoved" title="站点整体失效、且同站已无可用入口，被巡检删掉的源（点开看清单）">已移除 ' +
          removedN + '</button>' : '') +
        (revived ? '<span class="muted">已停用 ' + revived + '</span>' : '') +
        '<button class="btn mini" id="btnPatrolRun"' + (d.running ? ' disabled' : '') +
        ' title="按当前规则试跑一轮：书源/影视/音乐/直播四个板块串行，只出结论，不会停用或删除任何源；跑在后台，可关页面">试跑巡检（不改源）</button>' +
        '<button class="btn mini" id="btnPatrolRevive"' + (revived ? '' : ' disabled') +
        ' title="把巡检停用的源逐个真探一遍：通的重新启用，不通的保持停用并列出原因（换网络或挂了代理之后用）">按体检重新启用</button>';

      var run = bar.querySelector('#btnPatrolRun');
      if (run) run.addEventListener('click', function(){
        busy(run, true);
        api('/api/v1/patrol/once', { method: 'POST', body: { background: true, dryRun: true } })
          .then(function(r){
            toast(r.started ? '试跑巡检已开始（不改源），跑完这里会自己刷新' : '已经有一轮在跑了');
            render(r);
            watch();
          })
          .catch(function(e){ toast('巡检没起来：' + e.message, true); })
          .then(function(){ busy(run, false); });
      });

      var rem = bar.querySelector('#btnPatrolRemoved');
      if (rem) rem.addEventListener('click', function(){
        var lines = (d.removed || []).slice(-8).reverse().map(function(x){
          return x.name + '（' + x.host + '，' + fmt(x.at) + '）';
        });
        toast('巡检已移除：' + lines.join('、'), true);
      });

      var clu = bar.querySelector('#btnPatrolClu');
      if (clu) clu.addEventListener('click', function(){
        var lines = (d.clusters || []).map(function(c){ return c.host + '（' + c.count + ' 条）'; });
        toast('疑似站点/网络问题：' + lines.join('、'));
      });

      var rev = bar.querySelector('#btnPatrolRevive');
      if (rev) rev.addEventListener('click', function(){
        // 以前这里是无条件全开：巡检刚按规则关掉的源，被原样放回去，
        // 下一轮又连败又关，来回震荡。现在走体检，通了才开。
        busy(rev, true);
        api('/api/v1/revive', { method: 'POST', body: { scope: 'patrol', background: true } })
          .then(function(r){
            if (!r.started) { toast('已经有一轮在跑了'); busy(rev, false); return; }
            toast('开始按体检复检这批停用源');
            if (window.__pollRevive) window.__pollRevive();
          })
          .catch(function(e){ toast('重新启用失败：' + e.message, true); busy(rev, false); });
      });
    }

    function status(){ return api('/api/v1/patrol').then(render).catch(function(){ bar.hidden = true; }); }
    // 保护名单在状态列的徽标里也能改，改完要刷这一条
    window.loadPatrolBar = status;

    /** 被巡检停用的源：行内点一下立刻开回来，不要求全量按体检复检。 */
    function revivePatrolSource(e, btn){
      busy(btn, true);
      api('/api/v1/patrol/revive', { method: 'POST', body: { id: e.id } })
        .then(function(list){
          toast((list && list.length ? '已直接启用：' + e.name : '这条已经不在停用名单里'));
          if (state.patrol && list && list.length) {
            state.patrol.disabledByPatrol = (state.patrol.disabledByPatrol || []).filter(function(x){ return x !== e.id; });
          }
          if (typeof renderSources === 'function') renderSources();
          if (typeof loadPatrolBar === 'function') loadPatrolBar();
          // 源池是可见主表：启用后必须立即重拉，否则行上还挂着「已停用 / 直接启用」
          if (typeof loadPool === 'function') loadPool();
          return loadSources();
        })
        .catch(function(err){ toast('启用失败：' + err.message, true); })
        .finally(function(){ busy(btn, false); });
    }

    /** 单条巡检保护：加了之后自动巡检不会再停用它。 */
    function togglePatrolKeep(e, on, btn){
      busy(btn, true);
      api('/api/v1/patrol/keep', { method: 'POST', body: { id: e.id, on: on } })
        .then(function(r){
          toast(on ? '已加保护：' + e.name : '已取消保护：' + e.name);
          if (state.patrol) state.patrol.keep = r.keep || [];
          if (typeof renderSources === 'function') renderSources();
          if (typeof loadPatrolBar === 'function') loadPatrolBar();
          if (typeof renderPoolBody === 'function') renderPoolBody();
        })
        .catch(function(err){ toast('没改成：' + err.message, true); })
        .finally(function(){ busy(btn, false); });
    }
    window.__wyRevivePatrolSource = revivePatrolSource;
    window.__wyTogglePatrolKeep = togglePatrolKeep;

    // 巡检在后台跑，前端只负责看它什么时候停。停了就把源列表重新拉一遍——
    // 体检结果会改变筛选项与徽标，不刷新的话页面上还是旧颜色
    function watch(){
      if (polling) clearInterval(polling);
      // 先立刻查一次：只靠 interval 的话，点击后最长要等 5 秒才变成「正在巡检…」，
      // 这 5 秒里按钮是灰的、文案没变，看起来像点了没反应
      var check = function(){
        api('/api/v1/patrol').then(function(d){
          render(d);
          if (!d.running) {
            if (polling) clearInterval(polling);
            polling = null;
            toast('巡检完成：通过 ' + ((d.summary || {}).ok || 0) + ' / 未通过 ' + ((d.summary || {}).dead || 0));
            loadSources();
          }
        }).catch(function(){});
      };
      check();
      polling = setInterval(check, 5000);
    }

    status().then(function(d){
      if (d && d.running) watch();
    });
  })();
