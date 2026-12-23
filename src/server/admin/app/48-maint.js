  // ---------------- 维护中心：统一进度条 + 维护概览 ----------------
  // 体检、修复、清理、巡检的进度都走这一个组件。动作本身还在各自文件里，
  // 这里只解决两件事：进度看得见、页面顶部知道现在有多少源要维护。
  (function bindMaintenance(){
    var root = $('#maintProgress');
    var title = $('#maintProgressTitle');
    var pctEl = $('#maintProgressPct');
    var track = $('#maintProgressTrack');
    var bar = $('#maintProgressBar');
    var detail = $('#maintProgressDetail');
    var timeEl = $('#maintProgressTime');
    var st = {
      active: false,
      label: '当前没有维护任务',
      total: 0,
      done: 0,
      startedAt: 0,
      doneAt: 0,
      spin: false,
      bad: false,
      text: '点上方 01 / 02 / 03 开始；巡检、清理、分类扫描在后台跑，关页面也会继续',
      tick: null,
      hideTimer: null
    };
    if (root) root.hidden = false;

    function humanMs(ms){
      var s = Math.max(0, Math.round(Number(ms || 0) / 1000));
      if (s < 60) return s + 's';
      return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
    }

    function paint(){
      if (!root) return;
      root.hidden = false;
      root.classList.toggle('bad', st.bad);
      if (title) title.textContent = st.label || '维护任务';
      if (detail) detail.textContent = st.text || (st.active ? '后台运行中，可关闭页面' : '');
      if (timeEl) timeEl.textContent = st.startedAt ? humanMs((st.active ? Date.now() : (st.doneAt || Date.now())) - st.startedAt) : '0s';
      var pct = st.total > 0 ? Math.min(100, Math.round((st.done / st.total) * 100)) : null;
      if (track) track.classList.toggle('is-spin', st.active && pct === null);
      if (pctEl) pctEl.textContent = pct === null ? (st.active ? '进行中' : (st.bad ? '失败' : (st.doneAt ? '完成' : '—'))) : (st.bad ? '失败' : (pct + '%'));
      if (bar) bar.style.width = pct === null ? (st.active ? '38%' : (st.doneAt && !st.bad ? '100%' : '0%')) : (Math.max(2, pct) + '%');
    }

    function stopTick(){
      if (st.tick) clearInterval(st.tick);
      st.tick = null;
    }

    function start(label, total, text){
      var name = String(label || '维护任务');
      total = Math.max(0, Number(total) || 0);
      if (st.active && st.label === name) {
        // 轮询会重复调用 start：同一条任务只续总数，不重置开始时间，
        // 否则进度条会永远停在 0%、计时也一直归零。
        if (total) st.total = total;
        if (text) st.text = text;
        paint();
        return;
      }
      if (st.hideTimer) clearTimeout(st.hideTimer);
      st.hideTimer = null;
      st.active = true;
      st.label = name;
      st.total = total;
      st.done = 0;
      st.startedAt = Date.now();
      st.doneAt = 0;
      st.spin = !total;
      st.bad = false;
      st.text = text || (total ? ('0 / ' + total) : '正在准备…');
      stopTick();
      st.tick = setInterval(paint, 1000);
      paint();
    }

    function set(done, total, text){
      if (!st.active) start(st.label || '维护任务', total || 0, text);
      st.done = Math.max(0, Number(done) || 0);
      if (total != null) st.total = Math.max(0, Number(total) || 0);
      if (text != null) st.text = text;
      else if (st.total) st.text = st.done + ' / ' + st.total;
      paint();
    }

    function note(text){
      if (text != null) st.text = text;
      paint();
    }

    // 接回一条已经跑完的旧任务：保留它真实的耗时，不要把「上次预检」显示成 0s。
    function restore(label, total, text, elapsedMs){
      start(label, total, text);
      st.startedAt = Date.now() - Math.max(0, Number(elapsedMs) || 0);
      paint();
    }

    function finish(text, bad){
      st.active = false;
      st.spin = false;
      st.bad = Boolean(bad);
      st.doneAt = Date.now();
      if (st.total && !st.bad) st.done = st.total;
      st.text = text || st.text || '完成';
      stopTick();
      paint();
      // 完成后保留 100% 结论，不自动收起：下次任务开始时直接覆盖，
      // 用户回看页面还能知道上一次维护到底跑没跑完。
      if (st.hideTimer) clearTimeout(st.hideTimer);
      st.hideTimer = null;
    }

    function fail(err){
      finish('失败：' + (err && err.message ? err.message : String(err || '未知错误')), true);
    }

    window.__maintProgress = {
      start: start,
      set: set,
      note: note,
      restore: restore,
      finish: finish,
      fail: fail
    };
    paint();

    // 维护概览：只报三个数，不再复制源池那一整套 KPI。
    function updateSummary(){
      var node = $('#maintSummary');
      if (!node) return;
      var list = state.sources || [];
      var q = state.quality || {};
      // 首屏 KPI 可能比源列表先回来：先借用 poolState.stats，别让护头短暂显示「源 0」。
      var ps = (typeof poolState !== 'undefined' && poolState.stats) || {};
      var total = list.length || Number(ps.registry) || (state.facets && Number(state.facets.total)) || 0;
      var enabled = 0;
      var bad = 0;
      var hasList = list.length > 0;
      var hasQuality = Object.keys(q).length > 0;
      list.forEach(function(e){
        if (e.enabled !== false) enabled += 1;
        var v = q[e.id];
        if (v && (!v.ok || v.paging === 'dup' || v.paging === 'empty' || v.paging === 'nofetch' || v.search === 0 || v.body === 0)) bad += 1;
      });
      // 源列表和体检结果还没回来时给骨架，不要先把「源 0」写死。
      if (!hasList && !state.loaded) {
        node.textContent = '源 … · 启用 … · 体检异常 …';
        return;
      }
      var enabledText = hasList ? String(enabled) : (total ? String(Math.max(0, total - Number(ps.off || 0))) : '—');
      var badText = hasQuality ? String(bad) : (ps.bad != null ? String(ps.bad) : '—');
      node.textContent = '源 ' + total + ' · 启用 ' + enabledText + ' · 体检异常 ' + badText;
    }
    setTimeout(updateSummary, 0);
    setInterval(updateSummary, 3000);
    // 维护页也要能独立打开：不先经过「全部源」时，源列表可能还没拉过。
    if (!(state.sources || []).length && typeof loadSources === 'function') loadSources();

    document.querySelectorAll('[data-maint-jump]').forEach(function(b){
      b.addEventListener('click', function(){
        var el = document.getElementById(b.getAttribute('data-maint-jump'));
        if (!el) return;
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        el.classList.add('maint-flash');
        setTimeout(function(){ el.classList.remove('maint-flash'); }, 1200);
      });
    });

    // 按体检重新启用是后台任务，POST 只返回 started；进度靠 /api/v1/revive 轮询。
    var reviveTimer = null;
    function pollRevive(){
      if (reviveTimer) clearInterval(reviveTimer);
      function stop(){ if (reviveTimer) clearInterval(reviveTimer); reviveTimer = null; }
      function tick(){
        api('/api/v1/revive').then(function(d){
          if (d && d.running) {
            var p = d.progress || {};
            var total = Number(p.total) || 0;
            var done = Number(p.done) || 0;
            window.__maintProgress.start('按体检重新启用', total, '正在逐条复检停用源…');
            window.__maintProgress.set(done, total, total ? ('复检 ' + done + ' / ' + total) : '正在准备复检…');
            return;
          }
          stop();
          if (d && d.error) window.__maintProgress.fail(new Error(d.error));
          else window.__maintProgress.finish((d && d.result && d.result.note) || '重新启用完成');
          if (typeof loadSources === 'function') loadSources();
          if (typeof loadPatrolBar === 'function') loadPatrolBar();
        }).catch(function(){ /* 轮询失败下一轮再试 */ });
      }
      tick();
      reviveTimer = setInterval(tick, 1200);
    }
    window.__pollRevive = pollRevive;

    // 刷新后接回：后台还在按体检复检时，顶部进度条要接上，不能显示「当前没有维护任务」。
    setTimeout(function(){
      api('/api/v1/revive').then(function(d){
        if (d && d.running) pollRevive();
      }).catch(function(){});
      // 清理预检可能是在别的页面 / 上一次会话里启动的：清单和进度都从后端接回来。
      if (typeof window.__resumePrune === 'function') window.__resumePrune();
    }, 1400);
  })();
