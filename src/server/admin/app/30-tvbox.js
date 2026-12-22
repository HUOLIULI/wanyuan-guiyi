  // 引擎归类：一个「影视站」里混着三种技术形态，用户不该靠引擎字符串认人
  function engKind(e){
    if (e.engine === 'drpy2' || e.engine === 'drpy3') return 'js';
    if (e.engine === 'tvbox-py') return 'py';
    return 'json';
  }

  function adultOn(){
    return !!(state.channels && state.channels.adult && state.channels.adult.enabled);
  }

  function tvboxAllCms(){
    return state.sources.filter(function(e){
      if (boardOf(e) !== 'tvbox' || e.engine === 'catvod') return false;
      // 圣人出口关着时，影视站列表也一起挡住：源页已经这么做，这里不能漏。
      return adultOn() || e.channel !== 'adult';
    });
  }

  function tvboxCmsList(){
    var kw = (state.tbFilter || '').toLowerCase();
    var eng = state.tbEng || 'all';
    return tvboxAllCms().filter(function(e){
      if (eng !== 'all' && engKind(e) !== eng) return false;
      if (!kw) return true;
      return (e.id + ' ' + e.name + ' ' + e.engine + ' ' + (e.mediaType || '')).toLowerCase().indexOf(kw) >= 0;
    });
  }

  // 标签上的条数：切到 JS 才发现是 0 条，比一开始就写「JS 源 1」难受得多
  function paintTbEngTabs(){
    var host = $('#tbEngSub');
    if (!host) return;
    var all = tvboxAllCms();
    var counts = { all: all.length, json: 0, js: 0, py: 0 };
    all.forEach(function(e){ counts[engKind(e)] += 1; });
    Array.prototype.forEach.call(host.querySelectorAll('button'), function(b){
      var k = b.getAttribute('data-eng') || 'all';
      b.textContent = ({ all: '全部', json: 'JSON / XML 配置', js: 'JS 源（drpy）', py: 'Python 源' })[k] + ' ' + (counts[k] || 0);
      b.classList.toggle('on', k === (state.tbEng || 'all'));
    });
  }

  /**
   * 批量复检：一堆 .js/.py 导进来，一条条点「测一下」不现实。
   * 后端走 probeEntry（init → home → category → search），drpy 的 home 是写死的分类表，
   * 只看 home 会全绿；所以判活看的是 search 这一关。
   */
  function recheckTvbox(btn){
    var mine = tvboxCmsList();
    if (!mine.length) return toast('这个分类下没有源', true);
    if (!confirm('逐条真跑一遍搜索，' + mine.length + ' 条大约要 ' + Math.max(10, Math.round(mine.length * 1.5)) + ' 秒。开始？')) return;
    busy(btn, true);
    toast('复检中：' + mine.length + ' 条');
    api('/health-recheck', { method: 'POST', body: {
      ids: mine.map(function(e){ return e.id; }),
      concurrency: 6
    } }).then(function(r){
      var dead = (r.rows || []).filter(function(x){ return x.dead; });
      var weak = (r.rows || []).filter(function(x){ return x.ok && x.degraded; });
      var empty = (r.rows || []).filter(function(x){ return !x.ok && x.status === 'empty'; });
      var retry = (r.rows || []).filter(function(x){ return !x.ok && x.status === 'timeout'; });
      log('批量复检：' + r.total + ' 条 / 活 ' + r.ok + ' / 明确不通 ' + dead.length, r);
      toast(r.total + ' 条：活 ' + r.ok + (dead.length ? '，明确不通 ' + dead.length : '') +
        (weak.length ? '，' + weak.length + ' 条慢/降级' : '') +
        (empty.length ? '，' + empty.length + ' 条暂空' : '') +
        (retry.length ? '，' + retry.length + ' 条超时待重试' : ''), dead.length > 0);
      // 只清「明确不通」；空列表和超时可能只是站点临时抽风，留着下次复检。
      if (!dead.length) return;
      var names = dead.slice(0, 8).map(function(x){ return x.name; }).join('、') + (dead.length > 8 ? ' 等' : '');
      if (!confirm('这 ' + dead.length + ' 条明确连不上：\n' + names + '\n\n删掉？')) return;
      return api('/health-recheck', { method: 'POST', body: {
        ids: dead.map(function(x){ return x.id; }),
        dropDead: true
      } }).then(function(d){
        log('删掉死源 ' + d.dropped.length + ' 条', d);
        toast('已删掉 ' + d.dropped.length + ' 条死源');
        return loadSources();
      });
    }).catch(fail).finally(function(){ busy(btn, false); });
  }

  function bindTbEngTabs(){
    var host = $('#tbEngSub');
    if (!host || host.__bound) return;
    host.__bound = true;
    host.addEventListener('click', function(ev){
      var b = ev.target.closest('button[data-eng]');
      if (!b) return;
      state.tbEng = b.getAttribute('data-eng') || 'all';
      paintTbEngTabs();
      renderTvboxSources();
    });
  }

  // ---------------- 影视源专用导入 ----------------
  // 三种引擎的「该怎么填」完全不同：配置要 json/xml、drpy 要 .js 源码、
  // Python 要 class Spider(BaseSpider)。原来只有一个开关打开通用导入面板，
  // 三种提示全写在同一段 hint 里，等于没说
  // 三种引擎的「该怎么填」完全不同：配置要 json/xml、drpy 要 .js 源码、
  // Python 要 class Spider(BaseSpider)。原来只有一个开关打开通用导入面板，
  // 三种提示全写在同一段 hint 里，等于没说。
  // 写成函数而不是顶层常量：00-core 里 bindTvboxTools() 的调用发生在
  // 本分片执行之前（同名函数提升可用，var 提升是 undefined），
  // 用常量会在 paintTbImp 里直接 TypeError，整个管理台脚本就停在那了
  function tbImpCfg(kind){
    var all = {
      json: {
        fld: '地址：TVBox 配置（json / xml）或海阔采集规则 JSON，一个地址能展开出多个站点',
        ph: 'https://…/tvbox.json 或 https://…/tvbox.xml',
        paste: '（JSON）',
        tip: '贴 JSON 也行，按 sites 数组展开；xml 走地址导入',
        code: '{"sites":[…]}'
      },
      js: {
        fld: '地址：drpy2 / drpy3 的 .js（后缀带 .md5 也可以）',
        ph: 'https://…/js/xxx.js',
        paste: '（.js 源码）',
        tip: '要的是脚本本身；贴一个网页地址会拉回 HTML，导入后会判成解析失败',
        code: 'var rule = { title: … };'
      },
      py: {
        fld: '地址：TVBox / hipy 的 .py',
        ph: 'https://…/spider.py',
        paste: '（.py 源码）',
        tip: '要 class Spider(BaseSpider) 那种，跑在独立子进程里',
        code: 'class Spider(BaseSpider): …'
      }
    };
    return all[kind] || all.json;
  }

  function paintTbImp(){
    var kind = state.tbImpKind || 'json';
    var cfg = tbImpCfg(kind);
    var host = $('#tbImpKind');
    if (host) {
      Array.prototype.forEach.call(host.querySelectorAll('button'), function(b){
        b.classList.toggle('on', b.getAttribute('data-kind') === kind);
      });
    }
    if ($('#tbImpFld')) $('#tbImpFld').textContent = cfg.fld;
    if ($('#tbImpUrl')) $('#tbImpUrl').placeholder = cfg.ph;
    if ($('#tbImpPaste')) $('#tbImpPaste').textContent = cfg.paste;
    if ($('#tbImpTip')) $('#tbImpTip').textContent = cfg.tip;
    if ($('#tbImpText')) $('#tbImpText').placeholder = cfg.code;
  }

  function toggleTbImport(){
    var p = $('#tbImpPanel');
    if (!p) return;
    p.style.display = p.style.display === 'none' || !p.style.display ? 'block' : 'none';
    if (p.style.display === 'block') { paintTbImp(); p.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  }

  function submitTbImport(btn){
    var kind = state.tbImpKind || 'json';
    var url = ($('#tbImpUrl') || {}).value || '';
    var text = ($('#tbImpText') || {}).value || '';
    var name = ($('#tbImpName') || {}).value || '';
    url = url.trim(); text = text.trim(); name = name.trim();
    if (!url && !text) return toast('填一个地址，或者把内容贴进来', true);

    var body = { name: name };
    if (url) body.url = url;
    else if (kind === 'json') {
      var payload;
      try { payload = JSON.parse(text); } catch (e) { return toast('JSON 解析失败：' + e.message, true); }
      body.payload = payload;
    } else {
      // 脚本源码交给注册表自己判别引擎（drpy2 / drpy3 / python 的写法差别很大，
      // 让用户手选引擎反而更容易选错）
      body.raw = text;
    }

    busy(btn, true);
    toast('导入中…');
    api('/api/v1/sources', { method: 'POST', body: body }).then(function(r){
      log('导入影视源（' + kind + '）', r);
      if (r.kind === 'catvod') toast('已接入猫源实例，正在拉站点表');
      else if (r.count) toast('导入 ' + r.count + ' 条' + (r.skipped ? '，跳过 ' + r.skipped + ' 条重复' : ''));
      else toast('已登记 1 条');
      if ($('#tbImpUrl')) $('#tbImpUrl').value = '';
      if ($('#tbImpText')) $('#tbImpText').value = '';
      if ($('#tbImpName')) $('#tbImpName').value = '';
      return loadSources();
    }).catch(function(e){
      // 导入失败八成是「地址拉回来的是网页」或「后缀认不出来」，把原始错误留住
      toast('导入失败：' + (e.message || ''), true);
      log('导入影视源失败', { kind: kind, url: url, error: e.message });
    }).finally(function(){ busy(btn, false); });
  }

  function bindTbImport(){
    var host = $('#tbImpKind');
    if (host && !host.__bound) {
      host.__bound = true;
      host.addEventListener('click', function(ev){
        var b = ev.target.closest('button[data-kind]');
        if (!b) return;
        state.tbImpKind = b.getAttribute('data-kind') || 'json';
        paintTbImp();
      });
    }
    var tg = $('#btnImportToggle2');
    if (tg && !tg.__bound) {
      // 原来这个按钮直接打开全局导入面板；现在开本板块的专用表单，
      // 全局面板仍留给 Legado 的「导入源」，跨板块导入那是它的事
      tg.__bound = true;
      tg.addEventListener('click', toggleTbImport);
    }
    var go = $('#btnTbImp');
    if (go && !go.__bound) {
      go.__bound = true;
      go.addEventListener('click', function(){ submitTbImport(go); });
    }
    paintTbImp();
  }

  function bindTvboxTools(){
    var rc = $('#btnTbRecheck');
    if (rc && !rc.__bound) {
      rc.__bound = true;
      rc.addEventListener('click', function(){ recheckTvbox(rc); });
    }
    bindTbImport();
  }

  /**
   * 单条影视源详情：从源池「管理」进来时不再让用户在整张表里找自己点的那一行。
   * 列表仍保留在「返回影视源列表」后面，批量复检/导入等能力不丢。
   */
  function renderTbSourceDetail(body, e){
    var back = el('button', { class: 'btn mini ghost', type: 'button', text: '← 返回影视源列表' });
    back.addEventListener('click', function(){
      state.tbDetail = '';
      state.tbFilter = '';
      var q = $('#tbQ'); if (q) q.value = '';
      renderTvboxSources();
    });
    var test = el('button', { class: 'btn mini', type: 'button', text: '测一下' });
    test.addEventListener('click', function(){
      busy(test, true);
      api('/api/v1/sources/' + encodeURIComponent(e.id) + '/test', { method: 'POST', body: { keyword: '测试' } })
        .then(function(r){
          var ok = r.status === 'alive' || r.status === 'ok';
          toast((ok ? '可用' : '有问题') + '：' + e.name, !ok);
        }).catch(fail).finally(function(){ busy(test, false); });
    });
    var toggle = el('button', { class: 'btn mini' + (e.enabled === false ? '' : ' ghost'), type: 'button', text: e.enabled === false ? '启用' : '停用' });
    toggle.addEventListener('click', function(){
      busy(toggle, true);
      api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'PATCH', body: { enabled: e.enabled === false } })
        .then(function(){ e.enabled = e.enabled === false; renderTvboxSources(); toast(e.enabled ? '已启用' : '已停用'); })
        .catch(fail).finally(function(){ busy(toggle, false); });
    });
    var del = el('button', { class: 'btn mini icon danger', type: 'button', text: '×', title: '删除这个源' });
    del.addEventListener('click', function(){
      if (!confirm('删除源「' + e.name + '」？')) return;
      api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'DELETE' })
        .then(function(){
          state.sources = state.sources.filter(function(x){ return x.id !== e.id; });
          state.tbDetail = '';
          renderTvboxSources();
          toast('已删除');
        }).catch(fail);
    });
    var t4 = el('a', { class: 'btn mini ghost', href: withToken('/t4/' + (e.t4Key || '') + '?filter=1'), target: '_blank', text: '打开 T4' });
    var meta = el('div', { class: 'source-detail-meta' }, [
      el('span', { class: 'tag src-engine', text: e.engine }),
      el('span', { class: 'tag', text: e.groupShort || '未分类' }),
      e.mediaType ? el('span', { class: 'tag', text: e.mediaType }) : null,
      statusCell(e),
      qualityCell(e)
    ]);
    var health = state.health[e.id] || {};
    var healthLine = health.ok
      ? ('通过' + (health.ms != null ? ' · ' + health.ms + 'ms' : '') + (health.items ? ' · 首屏 ' + health.items : ''))
      : (health.error ? String(health.error).slice(0, 160) : '还没体检');
    var card = el('div', { class: 'panel source-detail' }, [
      el('div', { class: 'source-detail-top' }, [
        el('div', {}, [
          el('div', { class: 'source-detail-kicker', text: 'SOURCE / CINEMA' }),
          el('h2', { text: e.name }),
          el('code', { class: 'muted', text: e.id })
        ]),
        el('div', { class: 'row' }, [back, t4, test, toggle, del])
      ]),
      meta,
      el('p', { class: 'source-detail-health', text: '最近体检：' + healthLine }),
      el('p', { class: 'hint', text: '这里是单条源的详情；返回列表后仍可做导入、批量复检和筛选。' })
    ]);
    body.append(el('tr', {}, [el('td', { colspan: '6' }, [card])]));
  }

  function renderTvboxSources(){
    var body = $('#tbBody');
    if (!body) return;
    paintTbEngTabs();
    var detail = state.tbDetail && state.sources.find(function(e){
      return e.id === state.tbDetail && boardOf(e) === 'tvbox' && e.engine !== 'catvod';
    });
    if (detail) {
      body.replaceChildren();
      renderTbSourceDetail(body, detail);
      return;
    }
    var list = tvboxCmsList();
    var cnt = $('#tbCount');
    if (cnt) {
      var hidden = state.sources.filter(function(e){ return boardOf(e) === 'tvbox' && e.engine !== 'catvod' && e.channel === 'adult'; }).length;
      var tip = (!adultOn() && hidden) ? (' · 圣人 ' + hidden + ' 条已隐藏（开圣人出口后可见）') : '';
      cnt.textContent = list.length ? (list.length + ' 个影视站' + tip) : '没有影视站';
    }
    body.replaceChildren();
    if (!list.length) {
      body.append(el('tr', { class: 'empty' }, [el('td', { colspan: '6' }, [
        el('div', { class: 'muted', text: (function(){
          var eng = state.tbEng || 'all';
          if (eng === 'js') return '还没有 JS 源。导入时贴一个 drpy2/drpy3 的 .js 地址（例如 raw.githubusercontent.com/hjdhnx/dr_py/main/js/xxx.js），或直接拖文件进来。';
          if (eng === 'py') return '还没有 Python 源。导入一个 TVBox / hipy 的 .py（要 <code>class Spider(BaseSpider)</code> 那种），源码会跑在独立子进程里。';
          return '还没有 TVBox / CMS 源。贴一份 TVBox 配置（json/xml）或海阔采集规则 JSON 会自动展开成多个站点，也可以直接粘 .js / .py 的地址。';
        })() })
      ])]));
      return;
    }
    list.forEach(function(e){
      var test = el('button', { class: 'btn mini', text: '测一下', onclick: function(){
        busy(test, true);
        api('/api/v1/sources/' + encodeURIComponent(e.id) + '/test', { method: 'POST', body: { keyword: '测试' } })
          .then(function(r){
            log('测试 ' + e.name + '：' + (r.status || 'done'), r);
            var ok = r.status === 'alive' || r.status === 'ok';
            toast((ok ? '可用' : '有问题') + '：' + e.name, !ok);
          })
          .catch(fail).finally(function(){ busy(test, false); });
      }});
      var del = el('button', { class: 'btn mini icon danger', text: '×', title: '删除这个源', onclick: function(){
        if (!confirm('删除源「' + e.name + '」？')) return;
        api('/api/v1/sources/' + encodeURIComponent(e.id), { method: 'DELETE' })
          .then(function(){ state.sources = state.sources.filter(function(x){ return x.id !== e.id; }); renderTvboxSources(); toast('已删除'); })
          .catch(fail);
      }});
      body.append(el('tr', {}, [
        el('td', { class: 'l-name' }, [el('div', { text: e.name }), el('code', { class: 'muted', text: e.id })]),
        el('td', { class: 'l-eng' }, [el('span', { class: 'tag', text: e.engine })]),
        el('td', { class: 'l-type' }, [
          el('span', { class: 'tag', text: e.groupShort || '未分类' }),
          e.mediaType ? el('span', { class: 'muted tiny', text: ' ' + e.mediaType }) : null
        ]),
        el('td', { class: 'l-status' }, [statusCell(e), qualityCell(e)]),
        el('td', { class: 'c-act' }, [el('a', { class: 'btn mini ghost', href: withToken('/t4/' + (e.t4Key || '') + '?filter=1'), target: '_blank', text: 'T4' })]),
        el('td', { class: 'c-act' }, [el('div', { class: 'row' }, [test, del])])
      ]));
    });
  }

  function loadSources(){
    return Promise.all([
      // 管理台要两个出口的源都拿到：信道过滤在前端做（chSwitch），后端不分页
      api('/api/v1/sources?channel=all'),
      api('/api/v1/health').catch(function(){ return null; }),
      api('/health-report').catch(function(){ return null; }),
      // 分类与计数只认服务端那一份字典，前端不另抄一套
      api('/api/v1/sources/facets?channel=all').catch(function(){ return null; })
    ]).then(function(res){
      state.sources = res[0] || [];
      state.facets = res[3] || null;
      state.loaded = true;
      renderCatChips();
      state.health = {};
      ((res[1] && res[1].sources) || []).forEach(function(h){ state.health[h.id] = h; });
      state.quality = (res[2] && res[2].sources) || {};
      renderSources();
      updateChannelCounts();
      updateLegadoSubs();
      renderTvboxSources();
    }).catch(fail);
  }


  // 外部接口默认收起：先给猫源与站点表，排查时再展开
  (function bindGwToggle(){
    var b = document.getElementById('gwToggle');
    var p = document.getElementById('gwPanel');
    if (!b || !p) return;
    function sync(){
      var open = !p.classList.contains('gw-collapsed');
      b.textContent = open ? '收起接口' : '展开接口';
      b.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    b.addEventListener('click', function(){
      p.classList.toggle('gw-collapsed');
      sync();
    });
    sync();
  })();
