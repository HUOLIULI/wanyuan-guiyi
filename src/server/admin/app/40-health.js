  // 体检不再绑在某一个板块的工具栏上：源池选一部分、维护页按范围跑，都走这里。
  // 每 20 条一批，批间回填，用户能看到进度，也不会一次挂几分钟。
  function healthCandidates(scope){
    var list = state.sources.filter(function(e){ return e.enabled !== false; });
    if (scope === 'read') list = list.filter(function(e){ return boardOf(e) === 'legado'; });
    if (scope === 'video') list = list.filter(function(e){ return boardOf(e) !== 'legado'; });
    if (scope === 'untested') list = list.filter(function(e){ return !state.quality[e.id]; });
    if (scope === 'bad') list = list.filter(function(e){
      var q = state.quality[e.id];
      return q && (!q.ok || q.paging === 'dup' || q.paging === 'empty' || q.paging === 'nofetch' || q.search === 0 || q.body === 0);
    });
    return list;
  }

  /** 体检后是否把可修源入队（只入队，不自动消费）。 */
  function autoEnqueueOn(){
    var box = $('#aiAutoEnqueue');
    return Boolean(box && box.checked);
  }

  function setAiClassState(text, isErr){
    var box = $('#aiClassState');
    if (!box) return;
    box.textContent = text;
    box.style.color = isErr ? 'var(--bad-ink)' : '';
  }

  async function runHealthEntries(list, opts){
    opts = opts || {};
    var btn = opts.btn || $('#btnAiHealth');
    var label = opts.label || '体检';
    if (!list || !list.length) return toast('没有符合范围的源', true);
    if (opts.confirm !== false && !confirm(label + '：' + list.length + ' 条，逐条跑首屏/翻页/搜索/详情/正文，约几分钟。开始？')) return null;
    if (state.checking) return toast('已有体检在跑，等它结束', true);
    state.checking = true;
    busy(btn, true);
    setAiClassState(label + '进行中：0 / ' + list.length);
    if (window.__maintProgress) window.__maintProgress.start(label, list.length, '正在建立体检批次…');
    var chunks = [];
    for (var i = 0; i < list.length; i += 20) chunks.push(list.slice(i, i + 20).map(function(x){ return x.id; }));
    var done = 0;
    var aiSummary = null;
    var aiErrors = 0;
    var enqueued = 0;
    var planCounts = {};
    try {
      while (chunks.length) {
        var ids = chunks.shift();
        var url = '/health-report?refresh=1&deep=1&ids=' + encodeURIComponent(ids.join(',')) + (opts.aiClassify ? '&aiClassify=1' : '') + (opts.enqueue ? '&enqueue=1' : '');
        var d = await api(url);
        var rows = (d && d.sources) || {};
        Object.keys(rows).forEach(function(id){ state.quality[id] = rows[id]; });
        if (d && d.aiClass) {
          aiSummary = d.aiClass;
          if (d.aiClass.enabled === false) aiErrors++;
        }
        if (d && d.repairs && d.repairs.added) enqueued += Number(d.repairs.added) || 0;
        if (d && d.repairPlan && d.repairPlan.plan) {
          d.repairPlan.plan.forEach(function(p){ planCounts[p.group] = (planCounts[p.group] || 0) + Number(p.count || 0); });
        }
        done += ids.length;
        if (window.__maintProgress) {
          window.__maintProgress.set(Math.min(done, list.length), list.length, label + '：' + Math.min(done, list.length) + ' / ' + list.length);
        }
        renderSources();
        setAiClassState(label + '进行中：' + Math.min(done, list.length) + ' / ' + list.length);
        toast(label + ' ' + Math.min(done, list.length) + ' / ' + list.length);
      }
      var mine = list.map(function(e){ return state.quality[e.id]; }).filter(Boolean);
      var bad = mine.filter(function(r){ return !r.ok || r.paging === 'dup' || r.paging === 'empty' || r.paging === 'nofetch' || r.search === 0 || r.body === 0; });
      var aiText = aiSummary
        ? (aiSummary.enabled === false ? '；AI 分类未执行：' + (aiSummary.reason || '未接模型') : '；' + (aiSummary.reason || ('AI 分类采用 ' + aiSummary.applied + ' 条')))
        : '';
      var planText = Object.keys(planCounts).length
        ? '；可修 ' + Object.keys(planCounts).map(function(k){ return k + ' ' + planCounts[k]; }).join(' / ')
        : '';
      var queueText = enqueued ? '；已入队 ' + enqueued + ' 条' : '';
      setAiClassState(label + '完成：' + mine.length + ' 条，异常 ' + bad.length + ' 条' + aiText + planText + queueText, bad.length > 0);
      toast(label + '完成：' + mine.length + ' 条，' + bad.length + ' 条异常' + (aiSummary && aiSummary.changed ? '，AI 改分类 ' + aiSummary.changed + ' 条' : '') + planText + queueText, bad.length > 0);
      log(label + '完成', { total: mine.length, bad: bad.length, ai: aiSummary, repairPlan: planCounts, enqueued: enqueued });
      await loadSources();
      if (typeof loadPool === 'function') loadPool();
      if (window.__maintProgress) {
        window.__maintProgress.finish(label + '完成：' + mine.length + ' 条，异常 ' + bad.length + ' 条');
      }
      return { total: mine.length, bad: bad.length, ai: aiSummary };
    } catch (err) {
      if (window.__maintProgress) window.__maintProgress.fail(err);
      throw err;
    } finally {
      state.checking = false;
      busy(btn, false);
    }
  }

  /** 维护页：按范围体检，是否顺手 AI 分类由开关决定。 */
  function aiHealthRun(){
    var scope = ($('#aiHealthScope') && $('#aiHealthScope').value) || 'all';
    var list = healthCandidates(scope);
    var label = { all: '全量体检', read: '阅读体检', video: '影视体检', untested: '未体检源', bad: '异常源复检' }[scope] || '体检';
    return runHealthEntries(list, { label: label, aiClassify: aiClassifyOn(), enqueue: autoEnqueueOn(), btn: $('#btnAiHealth') });
  }

  /** 播放深检：只读验证 m3u8/直链首段，不修源、不改出口。 */
  async function playProbeRun(){
    var list = state.sources.filter(function(e){
      return e.enabled !== false && (e.mediaType === 'video' || e.mediaType === 'audio') && state.quality[e.id] && state.quality[e.id].ok;
    });
    if (!list.length) return toast('没有基础体检通过的影视/听书源可验播放', true);
    if (!confirm('播放深检：' + list.length + ' 条，逐条走首屏→详情→播放产物→m3u8/直链首段，约几分钟。只验不改，开始？')) return;
    if (state.checking) return toast('已有体检在跑，等它结束', true);
    state.checking = true;
    var btn = $('#btnPlayProbe');
    busy(btn, true);
    if (window.__maintProgress) window.__maintProgress.start('播放深检', list.length, '正在验证 m3u8 / 直链首段…');
    var chunks = [];
    for (var i = 0; i < list.length; i += 20) chunks.push(list.slice(i, i + 20).map(function(x){ return x.id; }));
    var done = 0, ok = 0, fail = 0;
    try {
      while (chunks.length) {
        var ids = chunks.shift();
        setAiClassState('播放深检进行中：' + done + ' / ' + list.length);
        var r = await api('/api/v1/health/play-probe', { method: 'POST', body: { ids: ids, limit: ids.length, concurrency: 3 } });
        (r.rows || []).forEach(function(row){
          var q = state.quality[row.id] || (state.quality[row.id] = {});
          q.play = row.ok ? 1 : 0;
          q.playOk = row.ok ? 1 : 0;
          q.playStatus = row.status;
          q.playMs = row.playMs || row.ms || 0;
          q.playError = row.error || '';
          q.playHost = row.host || '';
        });
        done += ids.length;
        ok += r.ok || 0;
        fail += r.fail || 0;
        if (window.__maintProgress) window.__maintProgress.set(Math.min(done, list.length), list.length, '播放深检：' + Math.min(done, list.length) + ' / ' + list.length);
        renderSources();
        setAiClassState('播放深检进行中：' + Math.min(done, list.length) + ' / ' + list.length);
        toast('播放深检 ' + Math.min(done, list.length) + ' / ' + list.length);
      }
      setAiClassState('播放深检完成：' + ok + ' 条可播，' + fail + ' 条失败', fail > 0);
      toast('播放深检完成：可播 ' + ok + '，失败 ' + fail, fail > 0);
      log('播放深检完成', { total: list.length, ok: ok, fail: fail });
      await loadSources();
      if (typeof loadPool === 'function') loadPool();
      if (window.__maintProgress) window.__maintProgress.finish('播放深检完成：可播 ' + ok + '，失败 ' + fail);
    } catch (err) {
      if (window.__maintProgress) window.__maintProgress.fail(err);
      throw err;
    } finally {
      state.checking = false;
      busy(btn, false);
    }
  }

  function deepCheckAll(ids, loaded){
    // 从源池直接进来时 state.sources 可能还没落地；先补一次，否则“体检筛选”会空跑。
    if (!loaded && Array.isArray(ids) && ids.length && !state.sources.length) {
      return loadSources().then(function(){ return deepCheckAll(ids, true); });
    }
    var list = Array.isArray(ids) && ids.length
      ? state.sources.filter(function(e){ return ids.indexOf(e.id) >= 0; })
      : healthCandidates('read');
    return runHealthEntries(list, { label: '源体检', aiClassify: aiClassifyOn(), btn: $('#poolCheck') });
  }
  /**
   * 两级修复：先试「确定性目录修复」（试常见容器 + 抓正文验真 + 复核章数），
   * 这一步不需要大模型、秒级、失败会自动回滚；只有它救不了才交给 AI 出补丁。
   * 顺序反了会白烧额度，也会让「能靠结构试出来」的源被模型改得更乱。
   */
  async function fixOneSource(id, btn){
    busy(btn, true);
    var qv = state.quality[id] || {};
    var tocBroken = qv.chapters === 0 || qv.fail && qv.fail.indexOf('toc') >= 0;
    try {
      if (tocBroken) {
        toast('先按目录结构修：探测容器 → 抓首章验真 → 复核章数…');
        var t = await api('/api/v1/sources/' + encodeURIComponent(id) + '/repair-toc', { method: 'POST', body: {} });
        log('目录结构修复 ' + id, t);
        if (t && t.ok) {
          toast('目录已修好：' + t.chapters + ' 章（容器 ' + t.selector + '）');
          await loadSources();
          return;
        }
        if (t && t.rolledBack) toast('结构修复没验过，已自动回滚；转 AI 修源…', true);
      }
      toast('诊断完，交给 AI 出补丁并回归验证…');
      var r = await api('/api/v1/ai/fix', { method: 'POST', body: { id: id } });
      log('AI 修源 ' + id, r);
      toast(r.changed === false ? ('不用修：' + (r.reason || '当前可用')) : (r.ok ? '修复并验证通过' : ('修复未通过：' + (r.reason || ''))), !r.ok);
      if (r.ok !== false) { await loadSources(); }
    } catch (e) {
      // 非 Legado 引擎后端会明确拒绝：这类源要按需用 skill 重建，不能拿规则补丁硬套
      toast(e.message || '修复失败', true);
      log('修复被拒 ' + id, { error: e.message });
    } finally { busy(btn, false); }
  }

  /** 回滚上一次修复（服务端优先还原整份快照）。 */
  async function rollbackSource(id, btn){
    if (!confirm('把「' + id + '」的规则还原到修复前？')) return;
    busy(btn, true);
    try {
      var r = await api('/api/v1/sources/' + encodeURIComponent(id) + '/rollback', { method: 'POST', body: {} });
      toast(r.ok ? ('已回滚 ' + (r.restored || []).length + ' 个字段') : (r.reason || '没有可回滚的记录'), !r.ok);
      if (r.ok) await loadSources();
    } catch (e) { toast(e.message || '回滚失败', true); }
    finally { busy(btn, false); }
  }
  $('#q').addEventListener('input', function(e){ state.filter = e.target.value; renderSources(); });
  $('#qfilter').addEventListener('change', function(e){ state.qfilter = e.target.value; renderSources(); });
  var aiHealthBtn = $('#btnAiHealth');
  if (aiHealthBtn) aiHealthBtn.addEventListener('click', function(){ aiHealthRun().catch(fail); });
  var playProbeBtn = $('#btnPlayProbe');
  if (playProbeBtn) playProbeBtn.addEventListener('click', function(){ playProbeRun().catch(fail); });
  $('#btnFixPaging').addEventListener('click', fixPaging);

  // 搜不到分流：体检给的是「0 条」，但 0 条有四种原因，处置正好相反。
  // 这里一次三个词全实测，搜到的直接回填体检报告，别再挂个红了让人误删好源
  $('#btnProbeSearch').addEventListener('click', function(){
    var btn = this;
    var n = Number(prompt('实测多少条「搜不到」的源？（每条打 3 次搜索请求，建议 40）', '40')) || 0;
    if (!n) return;
    busy(btn, true);
    toast('实测中：每条换三个词，别动…');
    if (window.__maintProgress) window.__maintProgress.start('搜不到分流', 0, '共 ' + n + ' 条候选，每条换三个词实测…');
    api('/api/v1/sources/probe-search-batch', { method: 'POST', body: { limit: n } })
      .then(function(r){
        log('搜不到分流', r);
        var b = r.buckets || {};
        toast(
          '实测 ' + r.checked + ' 条：能搜到 ' + (b.works || 0) + '（已回填），搜不通 ' + (b.searchOnly || 0) +
          '，站点挂了 ' + (b.down || 0)
        );
        var dead = (r.rows || []).filter(function(x){ return x.verdict === 'down'; });
        if (dead.length) log('首页都拿不到，建议停用', dead.map(function(x){ return x.id; }));
        // 回了一大页却解析不出条目，这才是真该修的；空结果页的别动
        var worth = (r.rows || []).filter(function(x){ return x.hint === 'parsed'; });
        if (worth.length) log('搜索有内容没解析出，值得修', worth.map(function(x){ return x.id; }));
        if (window.__maintProgress) window.__maintProgress.finish('搜不到分流完成：实测 ' + (r.checked || 0) + ' 条，能搜到 ' + (b.works || 0) + ' 条');
        loadSources();
      }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){ busy(btn, false); });
  });

  // 批量修：后端先探活扫一批、挑出真跑不通的，再逐个重建规则。
  // 不拿体检报告的「翻页空 / 搜不到」当目标——那是体验问题，源本身能跑，
  // 照那个重建会把好源改坏
  $('#btnFixBatch').addEventListener('click', function(){
    var btn = this;
    // 批量修后端同时支持 Legado 与采集规则 JSON；json-rule 在 boardOf 里归到 tvbox，
    // 这里显式带上，否则规则源永远进不了批量修复。
    var mine = state.sources.filter(function(e){
      return boardOf(e) === 'legado' || e.engine === 'json-rule';
    });
    if (!mine.length) return toast('还没有可修的 Legado / 规则源', true);
    var scan = Math.min(mine.length, Number(prompt('先扫多少条？（逐条探活挑出坏的，扫 ' + mine.length + ' 条里的一部分）', String(Math.min(60, mine.length)))) || 0);
    if (!scan) return;
    var fix = Number(prompt('最多修几条？（每条都要重建规则并复验，建议 10）', '10')) || 0;
    if (!fix) return;
    busy(btn, true);
    toast('扫描中：' + scan + ' 条…');
    if (window.__maintProgress) window.__maintProgress.start('批量修复', 0, '先扫 ' + scan + ' 条探活，再修最多 ' + fix + ' 条…');
    api('/api/v1/ai/fix-batch', { method: 'POST', body: { limit: scan, fixLimit: fix, deep: Boolean($('#fixDeep') && $('#fixDeep').checked) } })
      .then(function(r){
        log('批量修', r);
        toast('扫 ' + r.scanned + ' 条，坏源 ' + r.broken + '：修好 ' + r.fixed + '，站点挂了 ' + r.siteDown + '，没修动 ' + r.failed);
        if (window.__maintProgress) window.__maintProgress.finish('批量修复完成：坏源 ' + r.broken + '，修好 ' + r.fixed + '，站点挂 ' + r.siteDown);
        loadSources();
      }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){ busy(btn, false); });
  });

  function showQueue(detail){
    var elState = $('#aiQueueState');
    api('/api/v1/ai/queue?limit=30').then(function(r){
      var st = r.summary || r;
      if (elState) elState.textContent = '队列 ' + (st.total || 0) + '：到点 ' + (st.due || 0) + ' / 排队 ' + (st.queued || 0) + ' / 已修 ' + (st.repaired || 0) + ' / 复验通过 ' + (st.verified || 0) + ' / 退避中 ' + (st.retrying || 0) + ' / 失败 ' + (st.failed || 0);
      if (detail) log('修源队列', r);
    }).catch(fail);
  }
  var qBtn = $('#btnAiQueue');
  if (qBtn) qBtn.addEventListener('click', function(){ showQueue(true); });
  var qHealth = $('#btnQueueHealth');
  if (qHealth) qHealth.addEventListener('click', function(){
    var btn = this;
    busy(btn, true);
    toast('按最近一次体检生成修复计划…');
    if (window.__maintProgress) window.__maintProgress.start('按体检入队', 0, '读取最近一次体检，筛选规则可修源…');
    api('/api/v1/health/enqueue-repairs', { method: 'POST', body: { limit: 100 } })
      .then(function(r){
        log('体检可修源入队', r);
        toast(r.ok === false ? (r.error || 'AI 服务未启用') : ('可修 ' + (r.candidates || 0) + ' 条，新入队 ' + (r.added || 0) + ' 条'), r.ok === false);
        if (window.__maintProgress) window.__maintProgress.finish(r.ok === false ? ('入队未执行：' + (r.error || 'AI 服务未启用')) : ('入队完成：可修 ' + (r.candidates || 0) + '，新入队 ' + (r.added || 0)), r.ok === false);
        showQueue(false);
      }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){ busy(btn, false); });
  });

  var qRun = $('#btnAiQueueRun');
  if (qRun) qRun.addEventListener('click', function(){
    var btn = this;
    var n = Number(prompt('这次消费几条队列里的坏源？', '5')) || 0;
    if (!n) return;
    busy(btn, true); toast('消费修源队列…');
    if (window.__maintProgress) window.__maintProgress.start('消费修源队列', 0, '这次最多 ' + n + ' 条，逐条修复 + 复验…');
    api('/api/v1/ai/queue/process', { method: 'POST', body: { limit: n } })
      .then(function(r){
        log('消费修源队列', r);
        toast('队列：修好 ' + r.repaired + '，复验通过 ' + r.verified + '，失败 ' + r.failed);
        if (window.__maintProgress) window.__maintProgress.finish('队列完成：修好 ' + r.repaired + '，复验通过 ' + r.verified + '，失败 ' + r.failed);
        showQueue(false); loadSources();
      }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){ busy(btn, false); });
  });
  setTimeout(function(){ showQueue(false); }, 1200);

  function fixPaging(){
    var btn = $('#btnFixPaging');
    if (!confirm('对翻页失效的源逐个试常见写法（每个源最多试十几次请求，跑起来要五到十分钟），开始？\n\n试过没通的源七天内自动跳过，不会每次重跑。')) return;
    busy(btn, true);
    if (window.__maintProgress) window.__maintProgress.start('修翻页', 60, '逐个试常见翻页写法，最多 60 条…');
    var fixed = [], failed = [], empty = 0;
    function step(){
      return api('/api/v1/sources/probe-paging', { method: 'POST', body: { limit: 6 } }).then(function(r){
        fixed = fixed.concat(r.fixed || []);
        failed = failed.concat(r.failed || []);
        if (!r.checked) {
          // 0 条可试有两种：都试过了，或者体检里根本没有翻页问题。
          // 不说清楚的话，用户会以为按钮没生效，反复点
          if (!empty) toast('没有可试的源了：翻页有问题的都试过且没通（七天内跳过）', true);
          empty++;
          return null;
        }
        toast('修翻页：已通 ' + fixed.length + ' / 已试 ' + (fixed.length + failed.length));
        if (window.__maintProgress) window.__maintProgress.set(fixed.length + failed.length, 60, '修翻页：已通 ' + fixed.length + '，已试 ' + (fixed.length + failed.length));
        if (failed.length + fixed.length >= 60) return null;
        return step();
      });
    }
    step().then(function(){
      log('修翻页完成：成功 ' + fixed.length + ' 条，未通 ' + failed.length + ' 条', { fixed: fixed, failed: failed });
      toast('修翻页：成功 ' + fixed.length + ' 条' + (failed.length ? '，未通 ' + failed.length : ''));
      if (window.__maintProgress) window.__maintProgress.finish('修翻页完成：成功 ' + fixed.length + ' 条' + (failed.length ? '，未通 ' + failed.length : ''));
      return loadSources();
    }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){ busy(btn, false); });
  }
  $('#btnReload').addEventListener('click', function(){ loadSources().then(function(){ toast('已刷新'); }); });
