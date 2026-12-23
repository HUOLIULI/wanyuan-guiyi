  // ── 总源池 ─────────────────────────────────────────────────────────
  // 三个板块的源在这里汇成一张表。业务动作不复制：导入去阅读、猫源去影视、
  // 直播去直播；这里只做“跨板块才看得见”的事——总量、状态、分类、批量启停。
  var POOL_PAGE = 60;
  var poolState = { items: [], stats: null, q: '', board: '', kind: '', channel: '', status: '', failure: '', disposition: '', remedy: '', selected: {}, loading: false, limit: POOL_PAGE };

  var KIND_LABEL = {
    book: '书籍', comic: '漫画', audio: '听书', film: '影视', web: '网页', music: '音源',
    live: '直播', cat: '猫源', adult: '圣人'
  };
  // 「圣人」已经从内容类型里拆出去，作为独立频道筛选；这里只留内容形态。
  var KIND_ORDER = ['book', 'comic', 'audio', 'film', 'cat', 'live', 'music', 'web'];
  var CHANNEL_LABEL = { pure: '纯净', adult: '圣人' };
  var CHANNEL_ORDER = ['pure', 'adult'];
  // 猫源不是并列板块：它是影视下的一种接入方式，归到「影视」里用类型 chip 区分，
  // 否则源池里同一批影视内容被拆成两块，总量和筛选都要重复算。
  var BOARD_ORDER = ['read', 'video', 'live'];
  var BOARD_LABEL = { read: '阅读', video: '影视', live: '直播' };

  function poolStatusMatch(x){
    return (!poolState.status || x.status === poolState.status) &&
      (!poolState.failure || x.failure === poolState.failure) &&
      (!poolState.disposition || x.disposition === poolState.disposition) &&
      (!poolState.remedy || x.remedy === poolState.remedy);
  }
  function poolTextMatch(x){
    if (!poolState.q) return true;
    var q = poolState.q.toLowerCase();
    return [x.name, x.id, x.engine, x.engineLabel, x.groupLabel, x.sourceGroup, x.subtitle,
      x.module, x.moduleName, x.moduleStatusLabel, x.pack, x.packName, x.provider]
      .join(' ').toLowerCase().indexOf(q) >= 0;
  }
  function poolMatch(x){
    if (poolState.board && x.board !== poolState.board) return false;
    if (poolState.kind && x.kind !== poolState.kind) return false;
    if (poolState.channel && x.channel !== poolState.channel) return false;
    return poolStatusMatch(x) && poolTextMatch(x);
  }

  function poolVisible(){ return poolState.items.filter(poolMatch); }
  function poolFacetBase(){ return poolState.items.filter(function(x){ return poolStatusMatch(x) && poolTextMatch(x); }); }
  function poolBoardLabel(id){ return BOARD_LABEL[id] || id; }

  function poolOpenFilters(){
    // 手机上筛选抽屉默认收起；从闸门点原因时必须把它拉开，
    // 否则用户只看到列表变短，却看不到“正在筛什么”、也没有取消入口。
    document.body.classList.add('filters-open');
    var t = $('#poolFilterToggle');
    if (t) t.setAttribute('aria-expanded', 'true');
  }

  function poolKeyOf(x){ return x.key; }
  function poolSelectedKeys(){ return Object.keys(poolState.selected).filter(function(k){ return poolState.selected[k]; }); }
  function poolSelectedItems(){ return poolState.items.filter(function(x){ return poolState.selected[x.key]; }); }

  function poolResetFilters(){
    poolState.board = '';
    poolState.kind = '';
    poolState.channel = '';
    poolState.status = '';
    poolState.failure = '';
    poolState.disposition = '';
    poolState.remedy = '';
    poolState.q = '';
    poolState.limit = POOL_PAGE;
    var q = $('#poolQ'); if (q) q.value = '';
    var st = $('#poolStatus'); if (st) st.value = '';
    renderPoolKpis();
    renderPoolBoards();
    renderPoolKinds();
    renderPoolChannels();
    renderPoolBody();
  }

  function poolApplyKpi(k){
    if (k === 'total') {
      poolResetFilters();
      return;
    } else if (k === 'cat') {
      // 猫源包归影视：点 KPI 直接落到「影视 + 猫源」，不是另开一个板块
      poolState.board = 'video';
      poolState.kind = 'cat';
      poolState.channel = 'pure';
      poolState.status = '';
      poolState.failure = '';
      poolState.disposition = '';
      poolState.remedy = '';
      poolState.q = '';
      var qc = $('#poolQ'); if (qc) qc.value = '';
      var st2 = $('#poolStatus'); if (st2) st2.value = '';
    } else {
      poolState.kind = '';
      poolState.status = k;
      poolState.failure = '';
      poolState.disposition = '';
      poolState.remedy = '';
      var st3 = $('#poolStatus'); if (st3) st3.value = k;
    }
    poolState.limit = POOL_PAGE;
    renderPoolKpis();
    renderPoolBoards();
    renderPoolKinds();
    renderPoolChannels();
    renderPoolBody();
  }

  function renderPoolBoards(){
    var host = $('#poolBoards');
    if (!host) return;
    var base = poolFacetBase().filter(function(x){ return !poolState.channel || x.channel === poolState.channel; });
    var by = {};
    base.forEach(function(x){ by[x.board] = (by[x.board] || 0) + 1; });
    host.replaceChildren();
    var make = function(id, label, count){
      var active = poolState.board === id;
      var zero = count === 0 && !active;
      var b = el('button', {
        class: 'pool-board' + (active ? ' on' : '') + (zero ? ' zero' : ''),
        type: 'button',
        disabled: zero ? 'disabled' : null,
        'data-board': id || 'all',
        title: zero ? '当前筛选下没有' + label + '源' : label + ' ' + count + ' 条'
      }, [
        el('span', { text: label }),
        el('b', { text: String(count) })
      ]);
      b.addEventListener('click', function(){
        if (b.disabled) return;
        poolState.board = id;
        poolState.kind = '';
        poolState.limit = POOL_PAGE;
        renderPoolKpis();
        renderPoolBoards();
        renderPoolKinds();
        renderPoolChannels();
        renderPoolBody();
      });
      host.append(b);
    };
    make('', '全部', base.length);
    BOARD_ORDER.forEach(function(id){
      // 只有池里真的出现过这个板块才给入口；直播没启用时不必占一个 0
      if (by[id] || poolState.board === id) make(id, poolBoardLabel(id), by[id] || 0);
    });
  }

  function renderPoolChannels(){
    var host = $('#poolChannels');
    if (!host) return;
    var base = poolFacetBase().filter(function(x){ return !poolState.board || x.board === poolState.board; });
    var by = {};
    base.forEach(function(x){ by[x.channel || 'pure'] = (by[x.channel || 'pure'] || 0) + 1; });
    var hasAdult = (by.adult || 0) > 0;
    // 没有圣人源时不占一行：纯净是默认语境，给一个「纯净 437」只是噪音。
    host.classList.toggle('hidden', !hasAdult && !poolState.channel);
    host.replaceChildren();
    if (!hasAdult && !poolState.channel) return;
    var make = function(id, label, count){
      var active = poolState.channel === id;
      var b = el('button', {
        class: 'pool-chip channel' + (active ? ' on' : ''),
        type: 'button',
        text: label + ' ' + count,
        title: active ? '取消' + label + '分级筛选' : '只看' + label + '分级的源'
      });
      b.addEventListener('click', function(){
        poolState.channel = active ? '' : id;
        poolState.kind = '';
        poolState.limit = POOL_PAGE;
        renderPoolKpis();
        renderPoolBoards();
        renderPoolKinds();
        renderPoolChannels();
        renderPoolBody();
      });
      host.append(b);
    };
    make('', '全部分级', base.length);
    CHANNEL_ORDER.forEach(function(id){
      if ((by[id] || 0) > 0 || poolState.channel === id) make(id, CHANNEL_LABEL[id] || id, by[id] || 0);
    });
  }

  // 异常原因不是第二条状态线，而是“红在哪”的展开。只统计失败行；
  // 数量从 /api/v1/pool 的 byFailure 来，点击后和状态/板块/频道一起组合筛选。
  function renderPoolFailures(){
    var group = $('#poolFailureGroup');
    var host = $('#poolFailures');
    if (!group || !host) return;
    var s = poolState.stats || {};
    var list = Array.isArray(s.byFailure) ? s.byFailure : [];
    var bad = Number(s.bad || 0);
    var show = bad > 0 && (poolState.failure || (poolState.status === 'bad' && !poolState.disposition));
    group.hidden = !show;
    host.replaceChildren();
    if (!show) return;
    var make = function(id, label, count){
      var active = poolState.failure === id;
      var b = el('button', {
        class: 'pool-chip fail-chip' + (active ? ' on' : ''),
        type: 'button',
        text: (active ? '✓ ' : '') + label + ' ' + count,
        title: active ? '取消原因筛选，回到全部异常' : '只看「' + label + '」的异常源'
      });
      b.addEventListener('click', function(){
        poolState.failure = active ? '' : id;
        poolState.disposition = '';
        poolState.remedy = '';
        poolState.status = 'bad';
        var st = $('#poolStatus'); if (st) st.value = 'bad';
        poolState.limit = POOL_PAGE;
        poolOpenFilters();
        renderPoolKpis();
        renderPoolBoards();
        renderPoolKinds();
        renderPoolChannels();
        renderPoolBody();
      });
      host.append(b);
    };
    make('', '全部异常', bad);
    list.forEach(function(f){ make(f.id, f.label, f.count); });
  }

  /** 把“未测”变成可执行动作：切到维护页的未测范围，按 20 条一批深检。 */
  function poolCheckUntested(){
    var go = function(){
      if (typeof showTab === 'function') showTab('ai');
      var scope = $('#aiHealthScope');
      if (scope) scope.value = 'untested';
      var btn = $('#btnAiHealth');
      if (btn) btn.click();
      else toast('没有找到体检入口', true);
    };
    if (state.sources && state.sources.length) return go();
    loadSources().then(go).catch(fail);
  }

  /**
   * 网络类异常的一键重试：复用 /health-report?refresh=1&ids=...，不新增后端端点。
   * 分批 8 条，原因是服务端快检并发只有 4；一次丢 121 条只会让队列更久，
   * 进度和失败都留在前端，失败批次继续跑，不因为一条 502 中断整批。
   */
  function poolRetryNetwork(btn){
    var items = poolState.items.filter(function(x){ return x.scope === 'reg' && x.disposition === 'retry'; });
    if (!items.length) { toast('当前没有待重试的网络异常源'); return Promise.resolve(); }
    var ids = items.map(function(x){ return x.id; });
    var total = ids.length;
    var chunks = [];
    for (var i = 0; i < ids.length; i += 8) chunks.push(ids.slice(i, i + 8));
    var done = 0;
    var fixed = 0;
    var stillBad = 0;
    if (btn) { btn.disabled = true; btn.textContent = '重试中 0/' + total; }
    var step = function(){
      var batch = chunks.shift();
      if (!batch) return Promise.resolve();
      if (btn) btn.textContent = '重试中 ' + done + '/' + total;
      return api('/health-report?refresh=1&ids=' + batch.map(encodeURIComponent).join(','))
        .then(function(data){
          // /health-report 返回的是整份体检的 map（key=源 id），不是只含 ids 的数组；
          // 这里只按本批 id 取行，避免把别的源的历史状态算进本次重试。
          var rows = data && data.sources;
          var byId = {};
          if (Array.isArray(rows)) {
            rows.forEach(function(row){ if (row && row.id) byId[row.id] = row; });
          } else if (rows && typeof rows === 'object') {
            byId = rows;
          }
          batch.forEach(function(id){
            var row = byId[id];
            if (row && row.ok === false) stillBad += 1;
            else fixed += 1;
          });
          done += batch.length;
        })
        .catch(function(){ stillBad += batch.length; done += batch.length; })
        .then(step);
    };
    return step().then(function(){
      toast('重跑完成：' + total + ' 条已重测，转为可用 ' + fixed + ' 条，仍异常 ' + stillBad + ' 条');
      return loadPool();
    }).catch(function(err){
      toast('重试中断：' + (err.message || err), true);
    }).finally(function(){
      if (btn) btn.disabled = false;
    });
  }

