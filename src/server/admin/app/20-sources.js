  // ── 筛选谓词：分类条、来源包条、列表、切出口后的复查都用这一份，
  //    以前四处各写一遍「板块 + 出口 + 分类」，漏改一处就会出现「条数对不上列表」
  function onLegado(e){ return typeof boardOf !== 'function' || boardOf(e) === 'legado'; }
  function inChannel(e){ return state.channel === 'all' || (e.channel || 'pure') === state.channel; }
  function inCategory(e){
    if (!state.category) return true;
    if (state.category === '__none') return !e.group;
    return (e.group || '') === state.category;
  }
  function inPack(e){ return !state.pack || (e.pack || 'repo') === state.pack; }

  /** 分类筛选条：全部分类 + 每个分类（带条数）。分类为空时整条不出现，不占版面。 */
  function renderCatChips(){
    var host = $('#catChips');
    var f = state.facets;
    if (!host) return;
    host.replaceChildren();
    if (!f || !(f.categories || []).length) { host.style.display = 'none'; return; }
    host.style.display = '';
    var mk = function(id, label, count){
      var b = el('button', {
        class: 'catchip' + ((state.category || '') === id ? ' on' : ''),
        text: label + (count != null ? ' ' + count : ''),
        onclick: function(){
          state.category = id;
          state.pack = '';
          renderCatChips();
          renderSources();
          if (typeof renderTvboxSources === 'function') renderTvboxSources();
        }
      });
      host.append(b);
    };
    state.packLabels = {};
    (f.packs || []).forEach(function(p){ state.packLabels[p.id] = p.label; });
    // 条数按「当前板块 + 当前出口」现算：facets 给的是全库（含 TVBox），
    // 直接显示会出现「全部 341、下面只列 163 条」的对不上
    var pool = state.sources.filter(function(e){ return onLegado(e) && inChannel(e) && legadoSub(e) === state.sub; });
    var catCount = {};
    pool.forEach(function(e){ var k = e.group || '__none'; catCount[k] = (catCount[k] || 0) + 1; });
    // 批量改分类的选项与筛选条同源，避免两处各写一份分类表
    var bulk = $('#bulkGroup');
    if (bulk && bulk.options.length <= 1) {
      (f.dictionary || f.categories || []).forEach(function(c){
        bulk.append(el('option', { value: c.id, text: c.short || c.label }));
      });
      bindBulkGroup();
    }
    mk('', '全部', pool.length);
    (f.categories || []).forEach(function(c){ if (catCount[c.id]) mk(c.id, c.short || c.label, catCount[c.id]); });
    if (catCount.__none) mk('__none', '未分类', catCount.__none);

    // 书源/漫画/听书本身已经是一级分类，同屏再放一排“书籍 149”就是重复。
    // 只有当前子页签里真的混了多个分类（或未分类）才显示分类条。
    var catKeys = Object.keys(catCount).filter(function(k){ return k !== '__none'; });
    if (catKeys.length <= 1 && !catCount.__none) {
      host.style.display = 'none';
      var ph0 = $('#packChips');
      if (ph0) ph0.style.display = 'none';
      state.category = '';
      state.pack = '';
      return;
    }

    // 二级筛选：选了大类之后才出现「来源包」，避免一上来两排按钮把人劝退。
    // 条数按当前分类 + 当前出口现算：facets 给的是全局包计数，混着别的分类会误导。
    var packHost = $('#packChips');
    if (!packHost) return;
    packHost.replaceChildren();
    if (!state.category) { packHost.style.display = 'none'; state.pack = ''; return; }
    var inCat = state.sources.filter(function(e){ return onLegado(e) && inChannel(e) && legadoSub(e) === state.sub && inCategory(e); });
    var counts = {};
    inCat.forEach(function(e){ var k = e.pack || 'repo'; counts[k] = (counts[k] || 0) + 1; });
    var packs = Object.keys(counts).map(function(k){ return { id: k, count: counts[k] }; })
      .sort(function(a, b){ return b.count - a.count; });
    if (packs.length < 2) { packHost.style.display = 'none'; state.pack = ''; return; }
    packHost.style.display = '';
    var mkp = function(id, label, count){
      packHost.append(el('button', {
        class: 'catchip sm' + ((state.pack || '') === id ? ' on' : ''),
        text: label + (count != null ? ' ' + count : ''),
        onclick: function(){
          state.pack = state.pack === id ? '' : id;
          renderCatChips(); renderSources();
          if (typeof renderTvboxSources === 'function') renderTvboxSources();
        }
      }));
    };
    mkp('', '全部来源', inCat.length);
    packs.forEach(function(p){
      var label = (state.packLabels && state.packLabels[p.id]) || p.id;
      mkp(p.id, label, p.count);
    });
  }

  function renderSources(){
    var body = $('#srcBody');
    body.replaceChildren();
    var kw = state.filter.trim().toLowerCase();
    // 搜的正是另一个分类的名字时（选了「书籍」又搜「漫画」），放开分类再搜：
    // 否则用户只能在这一类里翻，永远搜不到那批源
    var kwCat = '';
    var cats = (state.facets && state.facets.categories) || [];
    if (kw && cats.length) {
      cats.some(function(c){
        if (c.id === state.category) return false;
        // 只认完整分类名（「漫画」「书籍」），输入单字不去猜用户想切类
        if (kw === c.label.toLowerCase() || kw === (c.short || '').toLowerCase()) { kwCat = c.id; return true; }
        return false;
      });
    }
    var list = state.sources.filter(function(e){
      if (!onLegado(e)) return false;
      if (state.sub !== 'all' && legadoSub(e) !== state.sub) return false;
      // 频道过滤：默认看纯净出口，圣人源不混在同一个列表里（容易选错、也容易误启用）
      if (!inChannel(e)) return false;
      if (!kwCat && !inCategory(e)) return false;
      if (!kwCat && !inPack(e)) return false;
      if (!matchQuality(e)) return false;
      if (!kw) return true;
      // 分类和来源包也进搜索：想找「漫画那批」时不必先去点筛选条
      var packLabel = (state.packLabels && state.packLabels[e.pack]) || e.pack || '';
      return (e.id + ' ' + e.name + ' ' + e.engine + ' ' + (e.mediaType || '') + ' ' +
        (e.groupLabel || '') + ' ' + packLabel).toLowerCase().indexOf(kw) >= 0;
    });
    state.visible = list;
    var onCount = list.filter(function(e){ return e.enabled !== false; }).length;
    var cnt = $('#srcCount');
    if (cnt) {
      // 分母只算本板块的：251 是全量（含 TVBox 67 条），写在 Legado 页上像数据错了
      // 分母跟列表同口径（板块 + 出口 + 子类 + 质量），只放开分类和来源包——
      // 否则纯净出口下会写成「显示 163 / 174」，看着像丢了 11 条
      var mine = state.sources.filter(function(e){
        return onLegado(e) && inChannel(e) && (state.sub === 'all' || legadoSub(e) === state.sub) && matchQuality(e);
      }).length;
      if (mine && kwCat) {
        // 跨分类搜索时把「怎么突然出现别的类」说清楚，免得以为筛选条坏了
        cnt.textContent = '在全部 ' + mine + ' 条里搜「' + state.filter.trim() + '」：' + list.length + ' 条 · 已临时跳过分类筛选';
      } else {
        cnt.textContent = mine
          ? '显示 ' + list.length + ' / ' + mine + ' 条 · 其中启用 ' + onCount + ' 条'
          : '还没有源';
      }
    }
    if (!list.length) {
      body.append(el('tr', { class: 'empty' }, [el('td', { colspan: '4' }, [
        el('div', { class: 'muted', text: state.sources.length ? '没有匹配的源，换个关键词或把「全部质量」调回来' : '还没有源。点上方「导入源」粘一段 JSON，或到「源仓库」拉上游。' })
      ])]));
      return;
    }
    list.forEach(function(e){
      var cb = el('input', { type: 'checkbox' });
      cb.checked = e.enabled !== false;
      cb.addEventListener('change', function(){
        api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'PATCH', body: { enabled: cb.checked } })
          .then(function(){ e.enabled = cb.checked; renderSources(); toast(cb.checked ? '已启用' : '已停用'); })
          .catch(function(err){ cb.checked = !cb.checked; fail(err); });
      });
      var test = el('button', { class: 'btn mini', text: '测一下', onclick: function(){
        busy(test, true);
        api('/api/v1/sources/' + encodeURIComponent(e.id) + '/test', { method: 'POST', body: { keyword: '测试' } })
          .then(function(r){
            log('测试 ' + e.name + '：' + (r.status || 'done') + (r.cause ? ' / 归因 ' + r.cause : ''), r);
            var ok = r.status === 'alive' || r.status === 'ok';
            toast((ok ? '可用' : r.status === 'empty' ? '能连上但搜不到' : '有问题') + '：' + e.name, !ok);
          })
          .catch(fail).finally(function(){ busy(test, false); });
      }});
      var del = el('button', { class: 'btn mini icon danger', text: '×', title: '删除这个源', onclick: function(){
        if (!confirm('删除源「' + e.name + '」？')) return;
        api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'DELETE' })
          .then(function(){ state.sources = state.sources.filter(function(x){ return x.id !== e.id; }); renderSources(); toast('已删除'); })
          .catch(fail);
      }});
      var t4 = el('a', { class: 'btn mini ghost', href: withToken('/t4/' + (e.t4Key || '') + '?filter=1'), target: '_blank', text: 'T4' });
      // 体检出问题的源才给「修复」：能点的按钮少一个，误点的机会也少一个
      var qv = state.quality[e.id];
      var needFix = qv && (!qv.ok || qv.paging === 'dup' || qv.paging === 'empty' || qv.paging === 'nofetch' || qv.search === 0 || qv.body === 0);
      var fixBtn = null;
      if (needFix) {
        fixBtn = el('button', { class: 'btn mini warn', text: '修复' });
        fixBtn.addEventListener('click', function(){ fixOneSource(e.id, fixBtn); });
      }
      // 修过的源给一个回滚口子：改坏了能一键回去，才敢让人放心点「修复」
      var rbBtn = null;
      if (e.repairedAt) {
        rbBtn = el('button', { class: 'btn mini ghost', text: '↺', title: '回滚到修复前（' + fmtTime(e.repairedAt) + '）' });
        rbBtn.addEventListener('click', function(){ rollbackSource(e.id, rbBtn); });
      }
      body.append(el('tr', { class: 'source-row', 'data-st': e.enabled === false ? 'off' : 'on' }, [
        el('td', { class: 'l-sw' }, [el('label', { class: 'sw' }, [cb, el('i')])]),
        el('td', { class: 'l-name' }, [
          el('div', { class: 'nm' }, [el('span', { text: e.name }), channelTag(e)]),
          el('code', { class: 'muted', text: e.id }),
          el('div', { class: 'src-meta' }, [
            e.host ? el('span', { class: 'host', text: e.host }) : el('span', { class: 'tag src-engine', text: e.engine }),
            catPick(e),
            e.mediaType ? el('span', { class: 'muted tiny', text: e.mediaType }) : null
          ])
        ]),
        el('td', { class: 'l-status' }, [statusCell(e), qualityCell(e)]),
        el('td', { class: 'l-act' }, [el('div', { class: 'row' }, rbBtn ? [rbBtn, fixBtn, test, t4, del].filter(Boolean) : (fixBtn ? [fixBtn, test, t4, del] : [test, t4, del]))])
      ]));
    });
  }
  /** 批量改分类：套到「当前筛选结果」上，和上面两个批量启停同一口径，不用先勾选。 */
  function bindBulkGroup(){
    var sel = $('#bulkGroup');
    if (!sel || sel.dataset.bound) return;
    sel.dataset.bound = '1';
    sel.addEventListener('change', function(){
      var g = sel.value;
      if (!g) return;
      var list = (state.visible || []).slice();
      sel.value = '';
      if (!list.length) { toast('当前筛选结果为空，没有可改的源', true); return; }
      var label = ((state.facets && state.facets.categories) || []).filter(function(c){ return c.id === g; })[0];
      var name = label ? (label.short || label.label) : g;
      if (!confirm('把当前这 ' + list.length + ' 条源的分类改成「' + name + '」？')) return;
      api('/api/v1/sources/bulk', { method: 'POST', body: { ids: list.map(function(e){ return e.id; }), patch: { group: g } } })
        .then(function(r){
          var byId = {};
          list.forEach(function(e){ byId[e.id] = e; });
          state.sources.forEach(function(e){
            if (!byId[e.id]) return;
            e.group = g;
            e.groupShort = name;
            e.groupLabel = label ? label.label : name;
          });
          renderCatChips(); renderSources();
          if (typeof renderTvboxSources === 'function') renderTvboxSources();
          toast('已改 ' + r.updated + ' 条为「' + name + '」' + (r.missing && r.missing.length ? '，' + r.missing.length + ' 条已不存在' : ''));
        })
        .catch(fail);
    });
  }

  /** 分类标签：直接下拉改类，不用去翻接口。改完重算筛选条，省得条数对不上。 */
  function catPick(e){
    var sel = el('select', { class: 'catpick', title: '改分类' + (e.userGroup ? '（源自带分组：' + e.userGroup + '）' : '') });
    var cats = (state.facets && state.facets.categories) || [];
    var cur = e.group || '';
    cats.forEach(function(c){
      var o = el('option', { value: c.id, text: c.short || c.label });
      if (c.id === cur) o.selected = true;
      sel.append(o);
    });
    if (!cats.length) { sel.append(el('option', { value: cur, text: e.groupShort || '未分类' })); }
    sel.addEventListener('change', function(){
      var g = sel.value;
      sel.disabled = true;
      api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'PATCH', body: { group: g } })
        .then(function(r){
          e.group = r.group || g;
          e.groupLabel = r.groupLabel || '';
          var c = cats.filter(function(x){ return x.id === e.group; })[0];
          e.groupShort = c ? (c.short || c.label) : '';
          renderCatChips(); renderSources();
          if (typeof renderTvboxSources === 'function') renderTvboxSources();
          toast('已改为「' + (e.groupShort || e.group) + '」：出口里的分类跟着变');
        })
        .catch(function(err){ fail(err); renderSources(); })
        .finally(function(){ sel.disabled = false; });
    });
    return sel;
  }

  /** 频道标签：点它在纯净/圣人之间改判，改完立刻影响两个出口。 */
  function channelTag(e){
    var ch = e.channel || 'pure';
    var t = el('span', {
      class: 'tag clickable ' + (ch === 'adult' ? 'ch-adult' : 'ch-pure'),
      title: '点击改判频道（纯净 / 圣人）',
      text: ch === 'adult' ? '圣人' : '纯净'
    });
    t.addEventListener('click', function(){
      var next = ch === 'adult' ? 'pure' : 'adult';
      if (next === 'adult' && !confirm('把这个源改判为圣人？改完只有圣人出口能看到它。')) return;
      api('/api/v1/sources/' + encodeURIComponent(e.id) + '/channel', { method: 'POST', body: { channel: next } })
        .then(function(){ e.channel = next; renderSources(); updateChannelCounts(); toast('已改判为 ' + (next === 'adult' ? '圣人' : '纯净')); })
        .catch(fail);
    });
    return t;
  }

  function updateChannelCounts(){
    var n = { pure: 0, adult: 0, all: 0 };
    state.sources.forEach(function(e){
      if (boardOf(e) !== 'legado') return;
      var ch = e.channel || 'pure';
      n[ch] = (n[ch] || 0) + 1;
      n.all++;
    });
    ['pure', 'adult', 'all'].forEach(function(k){
      var node = $('#ch' + k.charAt(0).toUpperCase() + k.slice(1) + 'N');
      if (node) node.textContent = n[k] || 0;
    });
  }

  /** 当前分类在当前出口下没有源了（比如切到圣人），就退回「全部」，别让列表空着还显示旧筛选。 */
  function resetCatIfEmpty(){
    if (!state.category) return;
    var pool = state.sources.filter(function(e){ return onLegado(e) && inChannel(e) && inCategory(e); });
    if (!pool.length) { state.category = ''; state.pack = ''; }
  }

  /** 频道切换：切的是「看哪个出口的源」，不是开关出口。 */
  function bindChannelSwitch(){
    var box = $('#chSwitch');
    if (!box) return;
    box.addEventListener('click', function(ev){
      var b = ev.target.closest('button[data-ch]');
      if (!b) return;
      var ch = b.getAttribute('data-ch');
      if (ch === 'adult' && state.channels && state.channels.adult && !state.channels.adult.enabled) {
        toast('圣人出口尚未开放：到「模块」页打开圣人出口再来看', true);
      }
      state.channel = ch;
      box.querySelectorAll('button[data-ch]').forEach(function(x){ x.classList.toggle('on', x === b); });
      // 分类条/来源包条的条数是按出口现算的，切出口必须一起重算，
      // 否则切到「圣人」还挂着纯净的 163，点进去却一条没有
      resetCatIfEmpty();
      renderCatChips();
      renderSources();
      updateLegadoSubs();
    });
    api('/api/v1/channels').then(function(c){
      state.channels = c;
      var adultBtn = box.querySelector('button[data-ch="adult"]');
      if (adultBtn) adultBtn.classList.toggle('locked', !(c.adult && c.adult.enabled));
      var hint = $('#chHint');
      if (hint) {
        hint.textContent = c.adult && c.adult.enabled
          ? '圣人出口已开放：' + ((c.stats && c.stats.adult) || 0) + ' 个源只从这里出'
          : '圣人出口关闭时，圣人源不会出现在任何对外配置里';
      }
    }).catch(function(){});
  }

  // 每个板块只显示自己的指标条
  function showBoardCards(board){
    var any = false;
    document.querySelectorAll('#cardHost .cards[data-board]').forEach(function(c){
      var on = c.getAttribute('data-board') === board;
      c.style.display = on ? '' : 'none';
      if (on) any = true;
    });
    // 没有当前板块指标时把整个卡槽收掉；只隐藏内部卡片会留下
    // 「LIVE TELEMETRY」标题和 20px 外边距，详情页顶部出现一条空洞。
    var host = document.querySelector('#cardHost');
    if (host) host.style.display = any ? '' : 'none';
  }
  showBoardCards('legado');
  bindChannelSwitch();

  function updateLegadoSubs(){
    var box = $('#legadoSub');
    if (!box) return;
    var n = { all: 0, novel: 0, comic: 0, audio: 0, rss: 0 };
    state.sources.forEach(function(e){
      // 子页签也跟着出口走：圣人源不该出现在纯净的「全部 174」里
      if (boardOf(e) !== 'legado' || !inChannel(e)) return;
      n.all++; n[legadoSub(e)]++;
    });
    var label = { novel: '书源', comic: '漫画', audio: '听书', rss: '订阅源', repo: '源仓库' };
    box.querySelectorAll('button[data-sub]').forEach(function(b){
      var k = b.getAttribute('data-sub');
      // 名称和数字分成两个 span：窄屏放不下时只留名称（CSS 藏 .n），
      // 五个分类才排得进 390 宽，不用横滑
      // 源仓库数的不是源，是「上游地址」，别在这里编个数字
      b.innerHTML = k === 'repo'
        ? '<span class="lbl">' + (label.repo || '源仓库') + '</span>'
        : '<span class="lbl">' + label[k] + '</span><span class="n">' + (n[k] || 0) + '</span>';
    });
  }

