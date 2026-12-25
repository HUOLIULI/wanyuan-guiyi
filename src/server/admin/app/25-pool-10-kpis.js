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
      ring.setAttribute('aria-label', 'T4 出源 ' + trusted + ' 条，体检通过 ' + pct + '%；异常 ' + pureBad + ' 条；未测 ' + pureUntested + ' 条');
    }
    var ringPct = $('#poolRingPct'); if (ringPct) ringPct.textContent = pct + '%';
    var sub = $('#poolEnableSub'); if (sub) sub.textContent = 'T4 出源 · 拦截 ' + pureBad + ' · 未测 ' + pureUntested;
    var ai = s.ai || {};
    var live = s.live || 0;
    var byChannel = s.byChannel || {};
    var meta = $('#poolMeta');
    var hc = s.health || {};
    var healthText = hc.total ? ('体检 ' + (hc.covered || 0) + '/' + hc.total + (hc.stale ? ' 旧' : '')) : '体检 —';
    var playText = s.playTested ? ('播放 ' + (s.playOk || 0) + '/' + s.playTested) : '播放 —';
    // 主卡只放“池子多大、纯净/圣人各多少”，体检/播放/AI 不在这行挤；
    // 完整口径放 title，鼠标停一下能看到，手机端也不会被截成半句。
    if (meta) {
      // 全池 = 注册源 + 直播上游 + 猫源包。先把这个加法写清楚，
      // 免得“367 / 357 / 346 / 336”四个数同屏出现，看着像互相打架。
      var liveN = s.live || 0, catN = s.cat || 0;
      meta.textContent = '全池 ' + allTotal + ' · 注册 ' + registry
        + (liveN ? ' · 直播 ' + liveN : '') + (catN ? ' · 猫源 ' + catN : '');
      meta.title = meta.textContent
        + ' · 分级 纯净 ' + (byChannel.pure || 0) + ' / 圣人 ' + (byChannel.adult || 0)
        + ' · T4 纯净 ' + (s.registryPure || 0) + ' / 圣人 ' + (s.registryAdult || 0)
        + ' · ' + healthText + ' · ' + playText + ' · AI ' + (ai.model || '—');
    }
    var liveEl = $('#poolLive'); if (liveEl) liveEl.textContent = String(live);
    var regEl = $('#poolRegistry'); if (regEl) regEl.textContent = String(registry);
    var regPct = $('#poolRegistryPct'); if (regPct) regPct.textContent = allTotal ? Math.round(registry / allTotal * 100) + '%' : '—';
    // 大数字位置放「状态」，模型名只做小字补充：模型名又长又偏内部，
    // 放在 12px 大字上会挤成一条看不清的标签。
    var aiEl = $('#poolAiLabel'); if (aiEl) aiEl.textContent = ai.ready ? '就绪' : '未就绪';
    var aiSub = $('#poolAiSub'); if (aiSub) aiSub.textContent = ai.model || '本地规则';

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
          ? ('T4 出源 · 已拦截 ' + bad + ' 条异常')
          : untested
            ? ('T4 出源 · 还有 ' + untested + ' 条未测')
            : 'T4 出源已开启';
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
      ['可用', s.ok || 0, 'ok'],
      ['异常', s.bad || 0, 'bad'],
      ['未测', s.untested || 0, 'untested'],
      ['停用', s.off || 0, 'off']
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
      var text = '显示 ' + shown.length + ' / 共 ' + list.length + ' 条';
      if (list.length !== scopeN) text += ' · 全部 ' + scopeN;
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
        // V37 停用解释入口；点击委托在 42-repair.js，避免源池重渲染后重复绑定。
        var whyBtn = el('button', {
          class: 'btn mini ghost js-why-btn' + (x.enabled === false ? ' warn' : ''),
          type: 'button',
          text: x.enabled === false ? '停因' : '状态',
          title: x.enabled === false ? '查看停用原因、证据和下一步' : '查看源状态、证据和可用操作',
          'data-why-id': x.id
        });
        acts.push(whyBtn);
        var t = el('button', { class: 'btn mini ghost', type: 'button', text: '测一下' });
        t.addEventListener('click', function(){ testPoolItem(x, t); });
        acts.push(t);
      }
      var toggle = el('button', {
        class: 'btn mini ' + (x.enabled ? 'ghost' : ''),
        type: 'button',
        text: x.enabled ? '停用' : '启用',
        title: x.enabled ? '停用这条源；之后可再启用' : '重新启用这条源'
      });
      toggle.addEventListener('click', function(){ poolToggle(x, toggle); });
      acts.push(toggle);
      // 巡检的两个单条动作也放到可见行内：以前只在隐藏的源表里，
      // 触屏上根本点不到；保护名单同样不该只能改配置。
      if (x.scope === 'reg' && state.patrol) {
        var patrolOff = (state.patrol.disabledByPatrol || []).indexOf(x.id) >= 0;
        var kept = (state.patrol.keep || []).indexOf(x.id) >= 0;
        if (patrolOff) {
          var restore = el('button', {
            class: 'btn mini warn',
            type: 'button',
            text: '直接启用',
            title: '巡检停用了这条源；点一下立刻启用，不等下一轮复检'
          });
          restore.addEventListener('click', function(){ window.__wyRevivePatrolSource(x, restore); });
          acts.push(restore);
        }
        var protect = el('button', {
          class: 'btn mini ghost' + (kept ? ' on' : ''),
          type: 'button',
          text: kept ? '已保护' : '保护',
          title: kept ? '取消巡检保护：下轮起重新参与自动停用' : '加巡检保护：自动巡检不会停用这条源'
        });
        protect.addEventListener('click', function(){ window.__wyTogglePatrolKeep(x, !kept, protect); });
        acts.push(protect);
      }
      // 频道与删除放到行内：此前必须先点「管理」跳到源表才能改，常用治理动作被藏了一层
      if (x.scope === 'reg') {
        var chBtn = el('button', {
          class: 'btn mini ghost',
          type: 'button',
          text: '频道',
          title: '当前频道 ' + (x.channel === 'adult' ? '圣人' : '纯净') + '；点一下改判'
        });
        chBtn.addEventListener('click', function(){ poolSetChannel(x, chBtn); });
        acts.push(chBtn);
        var delBtn = el('button', {
          class: 'btn mini icon danger',
          type: 'button',
          text: '×',
          title: '删除这个源'
        });
        delBtn.addEventListener('click', function(){ poolDelete(x, delBtn); });
        acts.push(delBtn);
      }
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

