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
        title: active ? '取消' + label + '频道筛选' : '只看' + label + '频道的源'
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
    make('', '全部频道', base.length);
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

  /** 把“未测”变成可执行动作：切到智能页的未测范围，按 20 条一批深检。 */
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
      toast('重跑完成：' + total + ' 条已重测，恢复 ' + fixed + ' 条，仍异常 ' + stillBad + ' 条');
      return loadPool();
    }).catch(function(err){
      toast('重试中断：' + (err.message || err), true);
    }).finally(function(){
      if (btn) btn.disabled = false;
    });
  }

  function renderPoolKpis(){
    var s = poolState.stats || {};
    var host = $('#poolKpis');
    if (!host) return;

    // 主卡：默认能出到 T4 / DS 的源，而不是“库里有几条”。
    // 总源数仍然可见，但退到副文案；用户第一眼应该看到可被壳子消费的量。
    // 「全部源」= 注册源 + 猫源包 + 直播源；猫/直播不进 T4，不能拿来当 T4 分母，
    // 否则会出现「230 / 263 = 87%」这种把猫源算成未出源的假低覆盖。
    var allTotal = s.total || 0;
    var registry = s.registry || 0;
    var t4Total = Number(s.registryPureEnabled ?? s.registryPure) || 0;
    var trusted = s.trusted != null ? s.trusted : t4Total;
    var pct = t4Total ? Math.round(trusted / t4Total * 100) : 0;
    var totalEl = $('#poolTotal'); if (totalEl) totalEl.textContent = String(trusted);
    var bar = $('#poolEnableBar'); if (bar) bar.style.width = pct + '%';
    var pctEl = $('#poolEnablePct'); if (pctEl) pctEl.textContent = trusted + ' / ' + t4Total;
    // 质量环：可信 / 异常 / 未测三段。数字不是装饰，直接对应闸门口径。
    var ring = $('#poolQualityRing');
    var pureBad = Number(s.registryPureBad) || 0;
    var pureUntested = Number(s.registryPureUntested) || 0;
    var regUntested = (s.registryUntested != null ? s.registryUntested : s.untested) || 0;
    if (ring) {
      var badPct = t4Total ? Math.round((pureBad / t4Total) * 100) : 0;
      var badEnd = Math.min(100, pct + badPct);
      ring.style.background = 'conic-gradient(var(--ok-ink) 0 ' + pct + '%, var(--bad-ink) ' + pct + '% ' + badEnd + '%, rgba(255,255,255,.08) ' + badEnd + '% 100%)';
      ring.setAttribute('aria-label', 'T4 默认出源 ' + trusted + ' 条，体检通过 ' + pct + '%；异常 ' + pureBad + ' 条；未测 ' + pureUntested + ' 条');
    }
    var ringPct = $('#poolRingPct'); if (ringPct) ringPct.textContent = pct + '%';
    var sub = $('#poolEnableSub'); if (sub) sub.textContent = 'T4 默认出源 · 拦截 ' + pureBad + ' · 未测 ' + pureUntested;
    var ai = s.ai || {};
    var live = s.live || 0;
    var byChannel = s.byChannel || {};
    var meta = $('#poolMeta');
    var hc = s.health || {};
    var healthText = hc.total ? ('体检 ' + (hc.covered || 0) + '/' + hc.total + (hc.stale ? ' 旧' : '')) : '体检 —';
    var playText = s.playTested ? ('播放 ' + (s.playOk || 0) + '/' + s.playTested) : '播放 —';
    if (meta) meta.textContent = '全池 ' + allTotal + ' · 注册 ' + registry + ' · 纯净 ' + (s.registryPure ?? byChannel.pure ?? 0) + ' / 圣人 ' + (s.registryAdult ?? byChannel.adult ?? 0) + ' · ' + healthText + ' · ' + playText + ' · AI ' + (ai.model || '—');
    var liveEl = $('#poolLive'); if (liveEl) liveEl.textContent = String(live);
    var regEl = $('#poolRegistry'); if (regEl) regEl.textContent = String(registry);
    var regPct = $('#poolRegistryPct'); if (regPct) regPct.textContent = allTotal ? Math.round(registry / allTotal * 100) + '%' : '—';
    var aiEl = $('#poolAiLabel'); if (aiEl) aiEl.textContent = ai.model || '本地规则';
    var aiSub = $('#poolAiSub'); if (aiSub) aiSub.textContent = ai.ready ? '就绪' : '未就绪';

    var totalCard = $('#poolTotalCard');
    if (totalCard && !totalCard.dataset.bound) {
      totalCard.dataset.bound = '1';
      totalCard.addEventListener('click', poolResetFilters);
    }

    // 类型分布：按接口的总量画条，不随筛选缩水；点条直接落到对应类型。
    var typeHost = $('#poolTypes');
    if (typeHost) {
      var defs = [['book', '书籍'], ['comic', '漫画'], ['audio', '听书'], ['film', '影视'], ['other', '其他']];
      var by = s.byKind || {};
      by = Object.assign({}, by, { other: (by.web || 0) + (by.cat || 0) + (by.live || 0) });
      var max = 1;
      defs.forEach(function(d){ max = Math.max(max, by[d[0]] || 0); });
      typeHost.replaceChildren();
      defs.forEach(function(d){
        var n = by[d[0]] || 0;
        var on = poolState.kind === d[0] && !poolState.board && !poolState.status && !poolState.q;
        var fill = el('i');
        fill.style.width = Math.max(3, Math.round(n / max * 100)) + '%';
        var row = el('button', {
          class: 'bento-type' + (on ? ' on' : ''),
          type: 'button',
          title: (on ? '取消' : '只看') + d[1] + ' ' + n + ' 条'
        }, [
          el('span', { class: 'bt-label', text: d[1] }),
          el('span', { class: 'bt-track' }, [fill]),
          el('b', { text: String(n) })
        ]);
        if (d[0] === 'other') { row.disabled = true; row.classList.add('is-static'); row.title = '其他 ' + n + ' 条：资讯/猫源/直播，不参与内容类型筛选'; }
        else row.addEventListener('click', function(){
          var next = on ? '' : d[0];
          poolState.board = '';
          poolState.kind = next;
          poolState.channel = '';
          poolState.status = '';
          poolState.q = '';
          poolState.limit = POOL_PAGE;
          var q = $('#poolQ'); if (q) q.value = '';
          var st = $('#poolStatus'); if (st) st.value = '';
          renderPoolKpis();
          renderPoolBoards();
          renderPoolKinds();
          renderPoolChannels();
          renderPoolBody();
        });
        typeHost.append(row);
      });
    }

    // 质量闸门：把“异常”从一个小 KPI 提升为可行动的主提示。
    // 体检覆盖不足时也直说，避免把 44% 的样本当成全量结论。
    var gate = $('#poolGate');
    if (gate) {
      var bad = s.bad || 0;
      var untested = Number(s.registryUntested != null ? s.registryUntested : s.untested) || 0;
      var hc2 = s.health || {};
      var stale = Boolean(hc2.stale);
      var incomplete = Number(hc2.pct || 0) < 100;
      gate.hidden = !(bad || untested || stale || incomplete);
      var gateTitle = $('#poolGateTitle');
      var gateText = $('#poolGateText');
      var gateBtn = $('#poolGateAction');
      var gateTest = $('#poolGateTest');
      if (gateTitle) {
        gateTitle.textContent = bad
          ? ('T4 默认出源 · 已拦截 ' + bad + ' 条异常')
          : untested
            ? ('T4 默认出源 · 还有 ' + untested + ' 条未测')
            : 'T4 默认出源已开启';
      }
      if (gateText) {
        var bits = [];
        // untested 也被闸门拦住：默认出口只认“有正向体检证据”的源。
        if (bad) bits.push('失败源默认不进入 T4 / DS 配置');
        if (untested) bits.push('未测源补测通过后才进入默认出口');
        if (hc2.total) bits.push('体检覆盖 ' + (hc2.covered || 0) + '/' + hc2.total + '（' + (hc2.pct || 0) + '%）');
        if (stale) bits.push('结果已过期');
        gateText.textContent = bits.join(' · ') || 'T4 默认只出体检通过的源';
      }
      // 首屏先按“处置”拆，而不是按错误代码拆：同样 295 条红源，
      // 用户要先知道哪 32 条能修、哪 121 条要补凭证、哪 68 条只能换源。
      var causes = $('#poolGateCauses');
      if (causes) {
        causes.replaceChildren();
        var rows = bad ? (s.byDisposition || []) : [];
        rows.forEach(function(f){
          var active = poolState.disposition === f.id;
          var c = el('button', {
            class: 'qg-cause disp' + (active ? ' on' : ''),
            type: 'button',
            text: (active ? '✓ ' : '') + f.label + ' ' + f.count,
            title: f.action ? f.action + ' · 只看「' + f.label + '」的异常源' : '只看「' + f.label + '」的异常源'
          });
          c.addEventListener('click', function(){
            poolState.disposition = active ? '' : f.id;
            poolState.failure = '';
            poolState.remedy = '';
            poolState.status = 'bad';
            var st = $('#poolStatus'); if (st) st.value = 'bad';
            poolState.kind = '';
            poolState.limit = POOL_PAGE;
            poolOpenFilters();
            renderPoolKpis();
            renderPoolBoards();
            renderPoolKinds();
            renderPoolChannels();
            renderPoolBody();
          });
          causes.append(c);
        });
      }
      // 选中「补凭证」后，再把 121 条拆成可登录 / 需手填 / 已失效，
      // 否则用户点进去仍然不知道下一步是去登录页，还是找 token。
      var gateRemedies = $('#poolGateRemedies');
      if (gateRemedies) {
        gateRemedies.replaceChildren();
        var rlist = bad && poolState.disposition === 'credential' ? (s.byRemedy || []) : [];
        gateRemedies.hidden = !rlist.length;
        rlist.forEach(function(f){
          var active = poolState.remedy === f.id;
          var r = el('button', {
            class: 'qg-cause remedy' + (active ? ' on' : ''),
            type: 'button',
            text: (active ? '✓ ' : '') + f.label + ' ' + f.count,
            title: active ? '取消凭证子筛选' : '只看「' + f.label + '」的凭证源'
          });
          r.addEventListener('click', function(){
            poolState.remedy = active ? '' : f.id;
            poolState.failure = '';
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
          gateRemedies.append(r);
        });
      }
      if (gateTest) {
        gateTest.hidden = !untested;
        // hidden 属性会被 .btn 的 display 覆盖，这里显式收一次，别留一个“补测 0 条”的死按钮。
        gateTest.style.display = untested ? '' : 'none';
        gateTest.textContent = '补测 ' + untested + ' 条未测';
        gateTest.onclick = untested ? poolCheckUntested : null;
      }
      if (gateBtn) {
        var retryRow = bad ? (s.byDisposition || []).find(function(x){ return x.id === 'retry'; }) : null;
        var retryCount = retryRow ? retryRow.count : 0;
        if (poolState.disposition === 'retry' && retryCount) {
          gateBtn.textContent = '重试 ' + retryCount + ' 条';
          gateBtn.title = '只重跑这批网络异常源的快体检，逐批 8 条';
          gateBtn.onclick = function(){ poolRetryNetwork(gateBtn); };
        } else {
          gateBtn.textContent = bad ? ('处理 ' + bad + ' 条异常') : '去体检';
          gateBtn.title = bad ? '回到全部异常并展开筛选' : '打开体检入口';
          gateBtn.onclick = bad ? function(){ poolApplyKpi('bad'); poolOpenFilters(); } : function(){
            var b = $('#poolCheck');
            if (b) b.click();
          };
        }
      }
    }

    var cells = [
      ['可用(全)', s.ok || 0, 'ok'],
      ['异常', s.bad || 0, 'bad'],
      ['未测', s.untested || 0, 'untested'],
      ['停用', s.off || 0, 'off'],
      ['猫源', s.cat || 0, 'cat']
    ];
    host.replaceChildren();
    cells.forEach(function(c){
      var b = el('b', { text: c[1] });
      var label = el('span', { text: c[0] });
      var on = c[2] === 'cat'
        ? (poolState.board === 'video' && poolState.kind === 'cat' && !poolState.status && !poolState.q)
        : (poolState.status === c[2] && !poolState.kind);
      var btn = el('button', {
        class: 'pk' + (on ? ' on' : ''),
        type: 'button',
        'data-k': c[2],
        title: c[2] === 'cat' ? '在影视里只看猫源包' : (c[2] === 'ok' ? '全渠道可用 ' + (s.ok || 0) + ' 条（含圣人）；T4 默认只发纯净可信 ' + trusted + ' 条' : (c[2] === 'untested' ? '全部未测 ' + (s.untested || 0) + ' 条；其中注册源 ' + regUntested + ' 条，其余是直播/猫源' : '只看' + c[0] + '的源'))
      }, [b, label]);
      btn.addEventListener('click', function(){ poolApplyKpi(c[2]); });
      host.append(btn);
    });
    renderPoolFailures();
  }

  function renderPoolKinds(){
    var host = $('#poolKinds');
    if (!host) return;
    var base = poolFacetBase().filter(function(x){ return (!poolState.board || x.board === poolState.board) && (!poolState.channel || x.channel === poolState.channel); });
    var by = {};
    base.forEach(function(x){ by[x.kind] = (by[x.kind] || 0) + 1; });
    var noKind = Object.keys(by).length === 0 && !poolState.kind;
    // 直播只有一种类型；影视下还有猫源、漫画等子分类，不能一刀隐藏。
    var single = poolState.board === 'live' && Object.keys(by).length <= 1 && !poolState.kind;
    host.classList.toggle('hidden', noKind || single);
    host.replaceChildren();
    if (noKind || single) return;
    var make = function(id, label, count){
      var active = poolState.kind === id;
      var zero = count === 0 && !active;
      var b = el('button', {
        class: 'pool-chip' + (active ? ' on' : '') + (zero ? ' zero' : ''),
        type: 'button',
        disabled: zero ? 'disabled' : null,
        title: zero ? '当前筛选下没有' + label + '源' : (active ? '再点一次取消' + label + '筛选' : label + ' ' + count + ' 条'),
        text: label + ' ' + count
      });
      b.addEventListener('click', function(){
        if (b.disabled) return;
        // 类型是单选，再点当前项就回到本板块全部；不额外放一个“全部”重复板块的数字。
        poolState.kind = active ? '' : id;
        poolState.limit = POOL_PAGE;
        renderPoolKpis();
        renderPoolKinds();
        renderPoolChannels();
        renderPoolBody();
      });
      host.append(b);
    };
    KIND_ORDER.forEach(function(k){
      // 选了板块后只列这个板块里真实存在的类型，别把“影视 0”塞进阅读板块。
      var show = by[k] || poolState.kind === k;
      if (show) make(k, KIND_LABEL[k] || k, by[k] || 0);
    });
  }

  function renderPoolBody(){
    var body = $('#poolBody');
    if (!body) return;
    var list = poolVisible();
    var shown = list.slice(0, poolState.limit);
    var count = $('#poolCount');
    if (count) {
      var scopeN = poolState.items.filter(function(x){
        return (!poolState.board || x.board === poolState.board) && (!poolState.channel || x.channel === poolState.channel);
      }).length;
      var text = '显示 ' + shown.length + ' / 匹配 ' + list.length + ' 条';
      if (list.length !== scopeN) text += ' · ' + (poolState.board ? '板块 ' : '全池 ') + scopeN;
      count.textContent = text;
    }
    var clear = $('#poolClear');
    if (clear) clear.classList.toggle('hidden', !(poolState.q || poolState.board || poolState.kind || poolState.channel || poolState.status || poolState.failure || poolState.disposition || poolState.remedy));
    var more = $('#poolMore');
    if (more) {
      var left = Math.max(0, list.length - shown.length);
      more.classList.toggle('hidden', left === 0);
      more.textContent = left ? '再显示 ' + Math.min(POOL_PAGE, left) + ' 条（还剩 ' + left + ' 条）' : '';
    }
    body.replaceChildren();
    if (!list.length) {
      var empty = el('div', { class: 'pool-empty' }, [
        el('b', { text: poolState.items.length ? '没有符合条件的源' : '源池还是空的' }),
        el('span', { text: poolState.items.length ? '换一个板块、类型或状态；也可以重置筛选看全部。' : '先到阅读或影视导入源，回到这里就会自动汇总。' })
      ]);
      if (poolState.items.length) {
        var clearBtn = el('button', { class: 'btn mini ghost', type: 'button', text: '重置筛选' });
        clearBtn.addEventListener('click', poolResetFilters);
        empty.append(clearBtn);
      }
      body.append(el('tr', {}, [el('td', { colspan: '4' }, [empty])]));
      syncPoolSelection();
      return;
    }
    shown.forEach(function(x){
      var checked = !!poolState.selected[x.key];
      var cb = el('input', { type: 'checkbox', checked: checked ? 'checked' : null, 'aria-label': '选择 ' + x.name });
      cb.checked = checked;
      cb.addEventListener('change', function(){
        if (cb.checked) poolState.selected[x.key] = true;
        else delete poolState.selected[x.key];
        syncPoolSelection();
      });
      var cat = el('span', { class: 'tag', text: x.groupLabel || x.kindLabel || '未分类' });
      if (x.groupSource === 'ai') {
        var conf = Math.round(((x.aiClass && x.aiClass.confidence) || 0) * 100);
        var ai = el('span', {
          class: 'tag ai',
          text: 'AI' + (conf ? ' ' + conf + '%' : ''),
          title: (x.aiClass && x.aiClass.reason ? x.aiClass.reason + ' · ' : '') + '置信 ' + conf + '%'
        });
        cat.append(document.createTextNode(' '), ai);
      } else if (x.groupSource === 'manual') {
        cat.append(document.createTextNode(' '), el('span', { class: 'tag', text: '手改' }));
      }
      var status = el('span', { class: 'badge ' + (x.status === 'ok' ? 'ok' : x.status === 'bad' ? 'bad' : x.status === 'off' ? 'off' : 'warn'), text: x.statusText });
      var failText = x.failureLabel || '';
      if (x.remedyLabel) failText += ' · ' + x.remedyLabel;
      var failTag = failText ? el('span', { class: 'tag src-fail', text: failText }) : null;
      var go = el('button', { class: 'btn mini', type: 'button', text: '管理' });
      go.addEventListener('click', function(){ goPool(x); });
      var acts = [go];
      var credReady = x.loginReady || x.headerCredential;
      if (credReady) {
        var signed = !!(x.credential && (x.credential.hasToken || x.credential.hasHeaders));
        var authNeed = x.failure === 'auth' || x.remedy === 'login';
        var needLogin = x.loginReady || authNeed;
        var credBtn = el('button', {
          class: 'btn mini ' + (signed ? 'ghost' : ''),
          type: 'button',
          text: signed ? (needLogin ? '已登录' : '已注入') : (needLogin ? '登录' : '凭证'),
          title: signed
            ? '已保存凭证，点开可更换或清除'
            : needLogin ? '保存源站登录态 / Cookie，后续请求自动带上' : '粘贴 Cookie / Authorization，后续请求自动带上'
        });
        credBtn.addEventListener('click', function(){ openCredDialog(x); });
        acts.push(credBtn);
      }
      if (x.scope === 'reg') {
        var t = el('button', { class: 'btn mini ghost', type: 'button', text: '测一下' });
        t.addEventListener('click', function(){ testPoolItem(x, t); });
        acts.push(t);
      }
      var toggle = el('button', {
        class: 'btn mini ' + (x.enabled ? 'ghost' : ''),
        type: 'button',
        text: x.enabled ? '停用' : '启用',
        title: x.enabled ? '停用这条源；可再次启用恢复' : '重新启用这条源'
      });
      toggle.addEventListener('click', function(){ poolToggle(x, toggle); });
      acts.push(toggle);
      var boardLabel = x.board === 'read' ? '阅读' : x.board === 'video' ? (x.kind === 'cat' ? '影视 / 猫源' : '影视') : x.board === 'live' ? '直播' : x.board;
      body.append(el('tr', { class: 'pool-row', 'data-st': x.status || 'warn' }, [
        el('td', { class: 'l-sw' }, [cb]),
        el('td', { class: 'l-name' }, [
          el('div', { class: 'nm' }, [el('b', { text: x.name }), document.createTextNode(' '), el('span', { class: 'tag', text: x.kindLabel })]),
          el('div', { class: 'sub', text: x.subtitle || '' }),
          el('div', { class: 'src-meta' }, [
            el('span', { class: 'tag src-engine', text: x.engineLabel || x.engine }),
            el('span', { class: 'tag src-board', text: boardLabel }),
            // 来源模块/源包：一眼看出这条源是聚多多、红果还是某个源包，而不是散源。
            x.moduleName ? el('span', { class: 'tag src-module' + (x.moduleOnline ? '' : ' src-offline'), text: x.moduleName + (x.moduleStatusLabel ? ' · ' + x.moduleStatusLabel : '') }) : null,
            x.packName ? el('span', { class: 'tag src-pack', text: x.packName }) : null,
            // 分类本身已经写「圣人专区」时不再重复一个「圣人」标签；只有频道和分类确实分开时才补。
            x.channel === 'adult' && x.group !== 'adult' ? el('span', { class: 'tag src-channel', text: x.channelLabel || '圣人' }) : null,
            cat
          ])
        ]),
        el('td', { class: 'l-status' }, [status, failTag, el('div', { class: 'sub', text: x.detail || '' })]),
        el('td', { class: 'l-act' }, [el('div', { class: 'row' }, acts)])
      ]));
    });
    syncPoolSelection();
  }

  var credTarget = null;
  function closeCredDialog(){
    var mask = $('#credMask');
    if (mask) mask.hidden = true;
    document.body.style.overflow = '';
    credTarget = null;
  }
  function openCredDialog(x){
    var mask = $('#credMask');
    if (!mask) { toast('当前页面没有登录弹层，请刷新后重试', true); return; }
    var items = Array.isArray(x) ? x : [x];
    var batch = items.length > 1;
    var one = items[0];
    credTarget = batch ? { batch: true, items: items } : one;
    $('#credTitle').textContent = batch ? '批量请求头凭证' : '源登录';
    $('#credSub').textContent = batch
      ? ('已选 ' + items.length + ' 条源 · 同一组 Cookie / 请求头会写入每一条')
      : (one.name + ' · ' + one.id);
    $('#credEmail').value = '';
    $('#credPassword').value = '';
    $('#credCookie').value = '';
    var openRow = $('#credOpenRow');
    var openLink = $('#credOpen');
    if (!batch && one.loginPage && openRow && openLink) {
      openLink.href = one.loginPage;
      openRow.style.display = '';
    } else if (openRow) {
      openRow.style.display = 'none';
      if (openLink) openLink.removeAttribute('href');
    }
    var canPwd = !batch && !!one.passwordLogin;
    $('#credEmailField').style.display = canPwd ? '' : 'none';
    $('#credPasswordField').style.display = canPwd ? '' : 'none';
    $('#credSave').textContent = batch ? '批量保存' : (canPwd ? '保存并登录' : '保存凭证');
    var c = one.credential;
    if (batch) {
      $('#credHint').textContent = '只写入请求头，不保存密码。建议先在浏览器确认这组 Cookie / token 对这批源有效，再批量保存。';
      $('#credDelete').style.display = 'none';
    } else if (c && c.hasHeaders) {
      $('#credHint').textContent = '已保存 Cookie / 请求头 · 最近更新 ' + agoText(c.updatedAt, '未记录') + '。重新粘贴会覆盖旧凭证。';
      $('#credDelete').style.display = '';
    } else if (c && c.hasToken) {
      $('#credHint').textContent = '已保存 ' + (c.emailMasked || '凭证') + ' · 最近登录 ' + agoText(c.lastLoginAt, '未记录') + '。重新填写会覆盖旧凭证。';
      $('#credDelete').style.display = '';
    } else if (!canPwd) {
      $('#credHint').textContent = c && c.lastError ? ('上次失败：' + c.lastError) : '这条源不是标准邮箱登录。请在浏览器登录后粘贴 Cookie 或 Authorization，保存后每次请求自动带上。';
      $('#credDelete').style.display = c ? '' : 'none';
    } else {
      $('#credHint').textContent = c && c.lastError ? ('上次失败：' + c.lastError) : '保存后自动登录，并把 qttoken 写进源头；密码加密存在本机。也可以直接粘贴 Cookie。';
      $('#credDelete').style.display = c ? '' : 'none';
    }
    document.body.style.overflow = 'hidden';
    mask.hidden = false;
    setTimeout(function(){ (canPwd ? $('#credEmail') : $('#credCookie')).focus(); }, 20);
  }
  (function bindCredDialog(){
    var mask = $('#credMask');
    if (!mask) return;
    $('#credCancel').addEventListener('click', closeCredDialog);
    mask.addEventListener('click', function(e){ if (e.target === mask) closeCredDialog(); });
    document.addEventListener('keydown', function(e){ if (!mask.hidden && e.key === 'Escape') closeCredDialog(); });
    $('#credSave').addEventListener('click', function(){
      if (!credTarget) return;
      var batch = !!credTarget.batch;
      var targets = batch ? credTarget.items : [credTarget];
      var email = String($('#credEmail').value || '').trim();
      var password = String($('#credPassword').value || '');
      var cookie = String($('#credCookie').value || '').trim();
      if (batch && !cookie) {
        $('#credHint').textContent = '批量模式必须粘贴 Cookie / Authorization。';
        return;
      }
      if (!batch && !cookie && !(credTarget.passwordLogin && email && password)) {
        $('#credHint').textContent = credTarget.passwordLogin
          ? '请填写源站邮箱和密码，或粘贴 Cookie。'
          : '请粘贴浏览器里登录后的 Cookie 或 Authorization。';
        return;
      }
      var btn = $('#credSave');
      busy(btn, true);
      var body = cookie ? { cookie: cookie } : { email: email, password: password };
      if (!batch) {
        api('/api/v1/sources/' + encodeURIComponent(credTarget.id) + '/credentials', {
          method: 'PUT',
          body: body
        }).then(function(r){
          if (r && r.ok) {
            toast(r.custom ? '凭证已保存' : ('登录成功：' + (r.nickname || r.email || email)));
            closeCredDialog();
            return loadPool();
          }
          $('#credHint').textContent = (r && r.message) || '登录失败，请检查邮箱和密码。';
          toast('登录失败：' + ((r && r.message) || '未知原因'), true);
        }).catch(function(err){
          $('#credHint').textContent = err.message || String(err);
        }).finally(function(){ busy(btn, false); });
        return;
      }
      // 批量写入不并发，避免一次把 100 多条源的 gateway 缓存同时打爆。
      var ok = 0;
      var failed = [];
      var step = function(i){
        if (i >= targets.length) {
          return loadPool().then(function(){
            toast('批量凭证：成功 ' + ok + ' 条' + (failed.length ? '，失败 ' + failed.length + ' 条' : ''));
            closeCredDialog();
          });
        }
        var t = targets[i];
        $('#credHint').textContent = '写入 ' + (i + 1) + ' / ' + targets.length + '：' + t.name;
        return api('/api/v1/sources/' + encodeURIComponent(t.id) + '/credentials', {
          method: 'PUT',
          body: { cookie: cookie }
        }).then(function(r){
          if (r && r.ok) ok += 1;
          else failed.push(t.name + '：' + ((r && r.message) || '保存失败'));
        }).catch(function(err){
          failed.push(t.name + '：' + (err.message || String(err)));
        }).then(function(){ return step(i + 1); });
      };
      step(0).catch(function(err){
        toast('批量凭证中断：' + (err.message || err), true);
      }).finally(function(){ busy(btn, false); });
    });
    $('#credDelete').addEventListener('click', function(){
      if (!credTarget || credTarget.batch) return;
      var id = credTarget.id;
      var btn = $('#credDelete');
      busy(btn, true);
      api('/api/v1/sources/' + encodeURIComponent(id) + '/credentials', { method: 'DELETE' })
        .then(function(){ toast('凭证已清除'); closeCredDialog(); return loadPool(); })
        .catch(function(err){ toast('清除失败：' + (err.message || err), true); })
        .finally(function(){ busy(btn, false); });
    });
  })();

  function syncPoolSelection(){
    var keys = poolSelectedKeys();
    var n = keys.length;
    var sel = $('#poolSel');
    if (sel) {
      var visible = new Set(poolVisible().map(function(x){ return x.key; }));
      var hidden = keys.filter(function(k){ return !visible.has(k); }).length;
      sel.textContent = n
        ? '已选 ' + n + ' 条' + (hidden ? ' · 其中 ' + hidden + ' 条不在当前筛选' : '')
        : '未选择';
      sel.title = hidden
        ? '有 ' + hidden + ' 条被当前筛选隐藏；批量操作仍会作用于这些已选项'
        : '';
    }
    ['poolBulkOn', 'poolBulkOff', 'poolBulkGroup'].forEach(function(id){
      var b = $('#' + id);
      if (b) b.classList.toggle('hidden', !n);
    });
    var cred = $('#poolCred');
    if (cred) {
      var picked = poolSelectedItems();
      // 请求头凭证不要求源有 loginUrl：TVBox / Drpy / Python 也能粘贴 Cookie。
      // 只有所有选中项都属于同一类可注入源时才显示，避免把书源 Cookie 打到直播上。
      var can = picked.length && picked.every(function(x){ return x.scope === 'reg' && x.headerCredential; }) ? picked : null;
      cred.classList.toggle('hidden', !can);
      cred.textContent = can && can.length > 1 ? '批量凭证' : '凭证';
      cred.title = can && can.length > 1
        ? '给选中的 ' + can.length + ' 条源批量写入同一组 Cookie / 请求头'
        : '给选中的源保存 Cookie / 请求头';
      cred.onclick = can ? function(){ openCredDialog(can.length === 1 ? can[0] : can); } : null;
    }
    var clearSel = $('#poolSelClear');
    if (clearSel) clearSel.classList.toggle('hidden', !n);
    var check = $('#poolCheck');
    if (check) {
      check.textContent = n ? '体检选中（' + n + '）' : '体检';
      check.title = n
        ? '只体检选中的 ' + n + ' 条普通源；选择会跨筛选保留'
        : '体检当前筛选里的普通源（含首屏/翻页/搜索/详情/正文），可同时让 AI 分类';
    }
    var list = poolVisible();
    var all = $('#poolSelectAll');
    if (all) {
      all.classList.toggle('hidden', !list.length);
      var every = list.length > 0 && list.every(function(x){ return poolState.selected[x.key]; });
      all.textContent = every ? '取消全选（' + list.length + '）' : '全选筛选（' + list.length + '）';
    }
  }

  function loadPool(){
    if (poolState.loading) return Promise.resolve();
    poolState.loading = true;
    return api('/api/v1/pool').then(function(d){
      poolState.items = d.items || [];
      poolState.stats = d.stats || {};
      // 已经不在池里的选择清掉，避免批量操作打到不存在的 key
      var live = {};
      poolState.items.forEach(function(x){ live[x.key] = 1; });
      Object.keys(poolState.selected).forEach(function(k){ if (!live[k]) delete poolState.selected[k]; });
      renderPoolKpis();
      renderPoolBoards();
      renderPoolKinds();
      renderPoolChannels();
      renderPoolBody();
      var ai = (poolState.stats && poolState.stats.ai) || {};
      var note = $('#poolAiNote');
      if (note) {
        note.classList.toggle('hidden', Boolean(ai.ready));
        if (!ai.ready) note.textContent = '分类不可用：AI 服务和本地规则都没起来，请检查服务日志。';
        else if (ai.local) note.textContent = '未接大模型：当前按站名 / 媒体类型 / 首屏样本走本地规则；在「技能与大模型」里填地址 / Key / 模型，保存即接入；也可改 config/sources.json。';
      }
      var aiBtn = $('#poolAi');
      if (aiBtn) aiBtn.title = ai.ready
        ? '用 ' + (ai.model || '大模型') + ' 判断选中源的一级分类；手改过的源不覆盖'
        : '还没接大模型；点击查看配置提示';
      return d;
    }).catch(function(err){
      toast('源池加载失败：' + (err.message || err), true);
      if (poolState.items.length) return;
      var body = $('#poolBody');
      if (body) {
        body.replaceChildren(el('tr', {}, [
          el('td', { colspan: '4', class: 'muted', text: '源池加载失败：' + (err.message || err) + '。点右上角「刷新」重试。' })
        ]));
      }
      var count = $('#poolCount');
      if (count) count.textContent = '加载失败';
    }).finally(function(){ poolState.loading = false; });
  }


  // 源池「管理」先给一张单条详情卡：状态、问题、动作都在这里完成。
  // 原来的跨页跳转仍保留为「打开原页面」，避免深链和高级操作丢失。
  function poolDetailClose(){
    var mask = $('#poolDetailMask');
    if (mask) mask.hidden = true;
    document.body.style.overflow = '';
  }

  function poolDetailRow(label, value, cls){
    if (!value) return null;
    return el('div', { class: 'pd-row' + (cls ? ' ' + cls : '') }, [
      el('span', { class: 'pd-k', text: label }),
      el('span', { class: 'pd-v', text: value })
    ]);
  }

  function showPoolDetail(x){
    var mask = $('#poolDetailMask');
    if (!mask) return openPoolTarget(x);
    var title = $('#poolDetailTitle');
    var sub = $('#poolDetailSub');
    var dot = $('#poolDetailDot');
    var body = $('#poolDetailBody');
    var acts = $('#poolDetailActs');
    if (!title || !body || !acts) return openPoolTarget(x);
    title.textContent = x.name || x.id || '源详情';
    sub.textContent = x.subtitle || x.id || '';
    dot.textContent = x.scope === 'live' ? '播' : x.scope === 'cat' ? '猫' : x.channel === 'adult' ? '圣' : '源';
    body.replaceChildren();
    acts.replaceChildren();

    var tags = el('div', { class: 'pd-tags' });
    tags.append(el('span', { class: 'tag src-engine', text: x.engineLabel || x.engine || '源' }));
    tags.append(el('span', { class: 'tag src-board', text: x.board === 'read' ? '阅读' : x.board === 'live' ? '直播' : '影视' }));
    if (x.kindLabel) tags.append(el('span', { class: 'tag', text: x.kindLabel }));
    if (x.moduleName) tags.append(el('span', { class: 'tag src-module' + (x.moduleOnline ? '' : ' src-offline'), text: x.moduleName + (x.moduleStatusLabel ? ' · ' + x.moduleStatusLabel : '') }));
    if (x.packName) tags.append(el('span', { class: 'tag src-pack', text: x.packName }));
    if (x.channel === 'adult') tags.append(el('span', { class: 'tag src-channel', text: '圣人' }));
    body.append(tags);

    var status = el('div', { class: 'pd-status' }, [
      el('span', { class: 'badge ' + (x.status === 'ok' ? 'ok' : x.status === 'bad' ? 'bad' : x.status === 'off' ? 'off' : 'warn'), text: x.statusText || x.status || '未测' }),
      el('span', { class: 'pd-detail', text: x.detail || '还没有体检记录' })
    ]);
    body.append(status);

    var rows = el('div', { class: 'pd-rows' });
    [
      ['分类', [x.groupLabel, x.sourceGroup].filter(Boolean).join(' · ')],
      ['来源', [x.moduleName, x.packName].filter(Boolean).join(' · ') + (x.moduleName && x.moduleStatusLabel ? ' · ' + x.moduleStatusLabel : '')],
      ['问题', x.failureLabel || ''],
      ['处理', x.remedyLabel || ''],
      ['体检', x.healthAt ? window.__wyFmtShortTime(x.healthAt) : '还没有跑过'],
      ['登录', (x.loginReady || x.headerCredential) ? (x.credential && (x.credential.hasToken || x.credential.hasHeaders) ? '已保存' : '未保存') : '']
    ].forEach(function(pair){
      var row = poolDetailRow(pair[0], pair[1]);
      if (row) rows.append(row);
    });
    if (rows.childNodes.length) body.append(rows);

    var close = el('button', { class: 'btn', type: 'button', text: '关闭' });
    close.addEventListener('click', poolDetailClose);
    acts.append(close);

    if (x.scope === 'reg') {
      var testBtn = el('button', { class: 'btn', type: 'button', text: '测一下' });
      testBtn.addEventListener('click', function(){ testPoolItem(x, testBtn); });
      acts.append(testBtn);
    }

    // 阅读/漫画/听书源多给一个 Web 源入口：同一个源直接给 DSPlayer 当网页源，
    // 不再要求每个源都另写一份前端；影视仍以 T4 为主，避免播放协议被网页层削弱。
    if (x.scope === 'reg' && ['novel', 'comic', 'audio', 'rss'].indexOf(x.mediaType) >= 0) {
      var webBtn = el('button', { class: 'btn ghost', type: 'button', text: 'Web 源' });
      webBtn.addEventListener('click', function(){
        webBtn.disabled = true;
        api('/api/v1/sources/' + encodeURIComponent(x.id) + '/web').then(function(d){
          copyText(d && d.api || '', 'Web 源地址已复制，DSPlayer 新建 Web 源时填入');
        }).catch(function(e){
          toast(e.message || 'Web 源地址生成失败', true);
        }).finally(function(){ webBtn.disabled = false; });
      });
      acts.append(webBtn);
    }

    var credReady = x.loginReady || x.headerCredential;
    if (credReady) {
      var signed = !!(x.credential && (x.credential.hasToken || x.credential.hasHeaders));
      var authNeed = x.failure === 'auth' || x.remedy === 'login';
      var credBtn = el('button', { class: 'btn ' + (signed ? 'ghost' : ''), type: 'button', text: signed ? ((x.loginReady || authNeed) ? '已登录' : '已注入') : ((x.loginReady || authNeed) ? '登录' : '凭证') });
      credBtn.addEventListener('click', function(){ openCredDialog(x); });
      acts.append(credBtn);
    }

    var toggle = el('button', { class: 'btn ' + (x.enabled ? 'ghost' : ''), type: 'button', text: x.enabled ? '停用' : '启用' });
    toggle.addEventListener('click', function(){
      poolToggle(x, toggle);
      poolDetailClose();
    });
    acts.append(toggle);

    var original = el('button', { class: 'btn ghost', type: 'button', text: '打开原页面' });
    original.addEventListener('click', function(){ poolDetailClose(); openPoolTarget(x); });
    acts.append(original);

    mask.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function goPool(x){ showPoolDetail(x); }

  function bindPoolDetail(){
    var mask = $('#poolDetailMask');
    if (mask) mask.addEventListener('click', function(ev){ if (ev.target === mask) poolDetailClose(); });
    document.addEventListener('keydown', function(ev){ if (ev.key === 'Escape') poolDetailClose(); });
  }

  function openPoolTarget(x){
    var tab = x.tab || 'sources';
    showTab(tab);
    // #sources 默认是「源仓库」；从源池点「管理」时要临时回到阅读源表，
    // 用 id 过滤到这一条，不能把人带到仓库页去。
    if (tab === 'sources') {
      state.sub = x.sub || 'novel';
      showLegadoPane(state.sub);
      var pt = $('#pageTitle'); if (pt) pt.textContent = '源详情 / 阅读源';
      var pk = $('#pageKicker'); if (pk) pk.textContent = '01 / SOURCE · READ';
      var pd = $('#pageDesc'); if (pd) pd.textContent = '从源池点「管理」进来的单条源；返回全部源可回源池。';
      var mt = $('#mobileTitle'); if (mt) mt.textContent = '源详情';
    }
    if (tab === 'sources' && x.channel === 'adult') {
      var ch = document.querySelector('#chSwitch button[data-ch="adult"]');
      if (ch) ch.click();
    }
    if (tab === 'sources' && x.sub) {
      var b = document.querySelector('#legadoSub button[data-sub="' + x.sub + '"]');
      if (b) b.click();
    }
    if (tab === 'tvbox' && x.sub) {
      var c = document.querySelector('#tvboxSub button[data-sub="' + x.sub + '"]');
      if (c) c.click();
    }
    // 源池里点「管理」不是为了看整页 149 条，而是定位到这一条。
    // 用 id 搜（唯一）比用名字搜（同名镜像会出 4 条）更准；清掉分类/来源包，
    // 否则上一次在阅读页留下的「书籍」筛选会把它挡住。
    var box = null;
    if (tab === 'sources') {
      state.category = '';
      state.pack = '';
      if (typeof renderCatChips === 'function') renderCatChips();
      var q = $('#q');
      if (q) {
        q.value = x.id;
        q.dispatchEvent(new Event('input', { bubbles: true }));
      }
      box = $('#srcTableWrap');
    } else if (tab === 'tvbox') {
      state.tbEng = 'all';
      if (typeof paintTbEngTabs === 'function') paintTbEngTabs();
      var tq = $('#tbQ');
      if (tq) {
        tq.value = x.id;
        tq.dispatchEvent(new Event('input', { bubbles: true }));
      }
      var tb = $('#tbBody');
      box = tb ? tb.closest('.wrap') : null;
    }
    if (box) setTimeout(function(){ box.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 180);
  }

  function testPoolItem(x, btn){
    busy(btn, true);
    api('/api/v1/sources/' + encodeURIComponent(x.id) + '/test', { method: 'POST', body: {} })
      .then(function(r){
        toast((r.ok ? '可用' : '有问题') + '：' + (r.ms || 0) + 'ms' + (r.error ? ' · ' + r.error : ''), !r.ok);
        loadPool();
      }).catch(fail).finally(function(){ busy(btn, false); });
  }

  function poolApply(keys, patch, msg, clear){
    return api('/api/v1/pool/bulk', { method: 'POST', body: { keys: keys, patch: patch } })
      .then(function(r){
        var skipped = (r.skipped || []).length;
        toast(msg || ('已执行：更新 ' + r.updated + ' 条' + (skipped ? '，跳过 ' + skipped + ' 条（类型固定）' : '')));
        if (clear) poolState.selected = {};
        return loadPool().then(function(){ return loadSources(); });
      }).catch(fail);
  }

  function poolToggle(x, btn){
    var next = !x.enabled;
    busy(btn, true);
    poolApply([x.key], { enabled: next }, (next ? '已启用：' : '已停用：') + x.name)
      .finally(function(){ busy(btn, false); });
  }

  function poolBulk(patch, action){
    var keys = poolSelectedKeys();
    if (!keys.length) return;
    var noun = action === 'stop' ? '停用' : action === 'group' ? '改分类' : '启用';
    var run = function(){
      return poolApply(keys, patch, '已' + noun + ' ' + keys.length + ' 条' + (action === 'group' ? '（直播/猫源包会跳过）' : ''), true);
    };
    if (action !== 'stop' && action !== 'group') return run();
    var label = action === 'group' ? ('把 ' + keys.length + ' 条源改成「' + (KIND_LABEL[patch.group] || patch.group) + '」？') : ('停用 ' + keys.length + ' 条源？');
    var detail = action === 'group'
      ? '只对普通源生效；直播源和猫源包会跳过，分类不会丢。'
      : '停用后这些源会从 T4、聚合搜索和对应板块下线，之后可以再启用恢复。';
    return askConfirm(noun + '确认', label + '\n' + detail, noun, action === 'stop').then(function(ok){
      if (!ok) return;
      return run();
    });
  }

  // 查重结果不直接动手：每组先选主源，再确认合并；可随时撤销别名。
  function showDuplicates(r){
    var mask = $('#poolDetailMask');
    if (!mask) return;
    var title = $('#poolDetailTitle'), sub = $('#poolDetailSub'), dot = $('#poolDetailDot');
    var body = $('#poolDetailBody'), acts = $('#poolDetailActs');
    if (!title || !body || !acts) return;
    title.textContent = '疑似同名源';
    sub.textContent = (r.totalGroups || 0) + ' 组 / ' + (r.totalSources || 0) + ' 条';
    dot.textContent = '合';
    body.replaceChildren(); acts.replaceChildren();
    var groups = (r.groups || []).slice(0, 12);
    if (!groups.length) body.append(el('p', { class: 'hint', text: '没有发现疑似同名源' }));
    groups.forEach(function(g, gi){
      var card = el('div', { class: 'pd-rows', style: 'margin-bottom:12px' });
      card.append(el('div', { class: 'pd-k', text: (gi + 1) + '. ' + (g.name || g.key) + ' · ' + g.count + ' 条' }));
      g.items.forEach(function(it, i){
        var radio = el('input', { type: 'radio', name: 'dup-' + gi, value: it.id });
        if (i === 0) radio.checked = true;
        var label = el('label', { class: 'row chk', style: 'margin:3px 0' }, [
          radio,
          el('span', { text: (it.name || it.id) + ' · ' + (it.engine || '') + ' · ' + (it.status || '') })
        ]);
        card.append(label);
      });
      var keepDefault = g.items[0] && g.items[0].id;
      var merge = el('button', { class: 'btn mini', type: 'button', text: '合并到选中的主源' });
      merge.addEventListener('click', function(){
        var picked = card.querySelector('input[type=radio]:checked');
        var keep = picked ? picked.value : keepDefault;
        if (!keep) return;
        var ids = g.items.map(function(x){ return x.id; }).filter(function(id){ return id && id !== keep; });
        if (!ids.length) return;
        if (!confirm('把这一组其余 ' + ids.length + ' 条合并到「' + keep + '」？\n它们会停用并保留别名，旧 id 仍能解析到主源，可撤销。')) return;
        busy(merge, true);
        api('/api/v1/pool/merge', { method: 'POST', body: { keep: keep, ids: ids } })
          .then(function(out){ log('合并同名源', out); toast('已合并 ' + (out.merged || []).length + ' 条'); loadPool(); })
          .catch(fail).finally(function(){ busy(merge, false); });
      });
      card.append(merge);
      body.append(card);
    });
    var close = el('button', { class: 'btn', type: 'button', text: '关闭' });
    close.addEventListener('click', poolDetailClose);
    acts.append(close);
    mask.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function bindPool(){
    var q = $('#poolQ');
    if (q) q.addEventListener('input', function(){
      poolState.q = q.value.trim();
      poolState.limit = POOL_PAGE;
      renderPoolKpis();
      renderPoolBoards();
      renderPoolKinds();
      renderPoolChannels();
      renderPoolBody();
    });
    var st = $('#poolStatus');
    if (st) st.addEventListener('change', function(){
      poolState.status = st.value;
      poolState.failure = '';
      poolState.disposition = '';
      poolState.remedy = '';
      poolState.kind = '';
      poolState.limit = POOL_PAGE;
      renderPoolKpis();
      renderPoolBoards();
      renderPoolKinds();
      renderPoolChannels();
      renderPoolBody();
    });
    var clear = $('#poolClear');
    if (clear) clear.addEventListener('click', poolResetFilters);
    var more = $('#poolMore');
    if (more) more.addEventListener('click', function(){
      poolState.limit += POOL_PAGE;
      renderPoolBody();
    });
    var reload = $('#poolReload');
    if (reload) reload.addEventListener('click', function(){ busy(reload, true); loadPool().then(function(){ toast('源池已刷新'); }).finally(function(){ busy(reload, false); }); });
    var check = $('#poolCheck');
    if (check) check.addEventListener('click', function(){
      var picked = poolSelectedItems();
      var ids = (picked.length ? picked : poolVisible())
        .filter(function(x){ return x.scope === 'reg'; }).map(function(x){ return x.id; });
      if (!ids.length) return toast(picked.length ? '选中的条目里没有普通源' : '当前筛选没有普通源', true);
      deepCheckAll(ids);
    });
    var imp = $('#poolImport');
    if (imp) imp.addEventListener('click', function(){
      // 导入面板本来就在页面底部，源池只做入口，不再复制一份导入逻辑。
      var toggle = $('#btnImportToggle');
      if (toggle) toggle.click();
      else toast('导入面板未加载，请刷新页面', true);
    });
    var repoBtn = $('#poolRepo');
    if (repoBtn) repoBtn.addEventListener('click', function(){
      showTab('sources');
      var tab = document.querySelector('#legadoSub button[data-sub="repo"]');
      if (tab) tab.click();
    });
    var dedupe = $('#poolDedupe');
    if (dedupe) dedupe.addEventListener('click', function(){
      busy(dedupe, true);
      api('/api/v1/pool/duplicates?min=2').then(function(r){
        log('语义查重', r);
        toast(r.totalGroups ? '发现 ' + r.totalGroups + ' 组疑似同名，逐组选主源合并' : '没有发现疑似同名源');
        if (r.totalGroups) showDuplicates(r);
      }).catch(fail).finally(function(){ busy(dedupe, false); });
    });
    var playGate = $('#poolGatePlay');
    if (playGate) {
      api('/api/v1/quality/policy').then(function(p){ playGate.checked = !!(p && p.requirePlayForVideo); }).catch(function(){});
      playGate.addEventListener('change', function(){
        var on = playGate.checked;
        api('/api/v1/quality/policy', { method: 'PUT', body: { requirePlayForVideo: on, allowNeedsParse: true } })
          .then(function(){ toast(on ? '播放闸门已开启：影视源要有播放证据才进默认 T4' : '播放闸门已关闭'); loadPool(); })
          .catch(function(e){ playGate.checked = !on; fail(e); });
      });
    }
    var ai = $('#poolAi');
    if (ai) ai.addEventListener('click', function(){
      var picked = poolSelectedItems();
      var ids = (picked.length ? picked : poolVisible())
        .filter(function(x){ return x.scope === 'reg'; }).map(function(x){ return x.id; });
      if (!ids.length) return toast(picked.length ? '选中的条目里没有可分类的普通源' : '当前筛选没有可分类的普通源', true);
      runAiClassify(ids, ai, Math.min(200, ids.length));
    });
    var clearSel = $('#poolSelClear');
    if (clearSel) clearSel.addEventListener('click', function(){
      poolState.selected = {};
      renderPoolBody();
    });
    var selectAll = $('#poolSelectAll');
    if (selectAll) selectAll.addEventListener('click', function(){
      var list = poolVisible();
      if (!list.length) return;
      var every = list.every(function(x){ return poolState.selected[x.key]; });
      list.forEach(function(x){ if (every) delete poolState.selected[x.key]; else poolState.selected[x.key] = true; });
      renderPoolBody();
    });
    var on = $('#poolBulkOn');
    if (on) on.addEventListener('click', function(){ poolBulk({ enabled: true }, 'start'); });
    var off = $('#poolBulkOff');
    if (off) off.addEventListener('click', function(){ poolBulk({ enabled: false }, 'stop'); });
    var grp = $('#poolBulkGroup');
    if (grp && grp.options.length <= 1) {
      [['book', '书籍'], ['comic', '漫画'], ['audio', '听书'], ['film', '影视'], ['web', '网页'], ['music', '音源'], ['adult', '圣人']].forEach(function(c){
        grp.append(el('option', { value: c[0], text: c[1] }));
      });
      grp.addEventListener('change', function(){
        if (!grp.value) return;
        var v = grp.value;
        grp.value = '';
        poolBulk({ group: v }, 'group');
      });
    }
  }

  bindPoolDetail();
  bindPool();
  if ($('#view-pool') && $('#view-pool').classList.contains('on')) {
    showBoardCards('__none__');
    loadPool();
    // 启动期模块源包还在异步导入，首屏可能先看到 444；4 秒后再对一次账，
    // 避免“刷新一下数量才变”的错觉。只补一次，不做轮询。
    setTimeout(function(){
      if ($('#view-pool') && $('#view-pool').classList.contains('on')) loadPool();
    }, 4000);
  }
