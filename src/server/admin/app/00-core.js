(function(){
  // 后端两个口令参数名都认（token 是自有约定，pwd 照 drpy-node 的习惯），
  // 前端以前只看 token：拿 ?pwd= 打开首页时页面本身能进（首页免鉴权），
  // 页面里每个 API 却都不带令牌，于是满屏「未授权」。这里两种都收。
  var _q = new URLSearchParams(location.search);
  var TOKEN = _q.get('token') || _q.get('pwd') || localStorage.getItem('wy.token') || '';
  if (TOKEN) localStorage.setItem('wy.token', TOKEN);
  // sub：Legado 板块里当前看的是 全部/书源/漫画源/订阅源；tbFilter：TVBox 板块影视站表的筛选词
  var state = { sources: [], visible: [], health: {}, quality: {}, filter: '', qfilter: '', polling: false, sub: 'novel', tbFilter: '', channel: 'pure', channels: null, category: '', pack: '', facets: null };
  document.body.setAttribute('data-view', 'pool');

  // ---------------- 板块划分 ----------------
  // Legado 收 书源/漫画源/订阅源；TVBox 收 猫源/CMS·drpy；IPTV 是独立一套（不走注册表）
  function boardOf(e) {
    var g = String(e.engine || '');
    if (g === 'legado' || g === 'legado-rss') return 'legado';
    return 'tvbox';
  }
  /**
   * Legado 板块里「源仓库」不是第五个页签，而是这个板块的一块面板——
   * 上游索引页（yck 那种）本来就只服务书源，把它挂在导航上会让人以为
   * 猫源和 IPTV 也能从这儿拉。
   * 实现上 #view-repo 仍是独立 section（老链接 #repo 还能用），
   * 只是导航高亮留在 Legado，靠这个函数在两块之间切。
   */
  function showLegadoPane(sub) {
    var list = $('#paneList');
    var repo = $('#paneRepo');
    if (!list || !repo) return;
    var onRepo = sub === 'repo';
    // 两块面板都在 #view-sources 里面，二级分类条两边共用，
    // 从「源仓库」切回列表时不用再动任何顶层 section
    list.hidden = onRepo;
    repo.hidden = !onRepo;
    // 源仓库那页自带工具条，指标条跟着它一起收，免两排按钮抢注意力
    var cards = $('#cardHost');
    if (cards) cards.style.display = onRepo ? 'none' : '';
    if (onRepo) loadRepo();
  }

  function legadoSub(e) {
    if (e.engine === 'legado-rss') return 'rss';
    if ((e.mediaType || '') === 'comic') return 'comic';
    if ((e.mediaType || '') === 'audio') return 'audio';
    return 'novel';
  }

  function $(s){ return document.querySelector(s); }
  function el(tag, attrs, kids){
    var n = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function(k){
      var v = attrs[k];
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.slice(0,2) === 'on') n.addEventListener(k.slice(2), v);
      else if (v !== null && v !== undefined) n.setAttribute(k, v);
    });
    (kids || []).forEach(function(c){ if (c) n.append(c); });
    return n;
  }
  /** 站内地址拼成可复制的绝对地址（带令牌）。以前每个板块各写一遍 location.origin + withToken。 */
  function absUrl(path){ return location.origin + withToken(path); }
  /**
   * 复制文本：剪贴板 API 只在安全上下文（https / localhost）可用，
   * 局域网 http 打开管理台时必须走 execCommand 兜底，否则按钮像坏的。
   */
  function copyText(text, okMsg){
    var done = function(){ toast(okMsg || '已复制'); };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else fallback();
    function fallback(){
      var ta = el('textarea', { style: 'position:fixed;left:-9999px;top:0' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请长按地址手动复制', true); }
      ta.remove();
    }
  }
  /** 统一的小复制按钮：壳子表、模块表、IPTV 地址区共用一个实现。 */
  function copyBtn(text, label, cls){
    return el('button', { class: 'btn ' + (cls || 'mini'), text: label || '复制', onclick: function(){ copyText(text); } });
  }
  /** 模块/子服务「在跑」的判定只此一处：ready 是原生模块，running 是子进程。 */
  function isLive(m){ return !!m && (m.status === 'running' || m.status === 'ready'); }

  function withToken(path){
    if (!TOKEN) return path;
    return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN);
  }
  function api(path, opts){
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(withToken(path), init).then(function(res){
      return res.text().then(function(text){
        var json = null;
        try { json = JSON.parse(text); } catch (e) {}
        if (res.status === 401) {
          log('未授权：服务配置了 server.token，请在地址后加 ?token=你的令牌 再打开本页。');
          throw new Error('未授权（401）');
        }
        if (!res.ok || !json || json.code !== 0) {
          throw new Error((json && json.msg) || ('HTTP ' + res.status + ' ' + text.slice(0, 120)));
        }
        return json.data;
      });
    });
  }
  function log(msg, detail){
    var body = $('#logBody');
    var line = '[' + fmtTime(new Date()).slice(11) + '] ' + msg;
    if (detail !== undefined) line += '\\n' + JSON.stringify(detail, null, 2);
    body.textContent = (body.textContent === '就绪。' ? '' : body.textContent) + line + '\\n';
    body.scrollTop = body.scrollHeight;
  }
  var toastTimer;
  function toast(msg, isErr){
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ t.className = ''; }, 2600);
  }

  /**
   * 样式统一的确认框。危险操作（停用一批源、批量改分类）先用它问一次，
   * 不直接弹浏览器原生 confirm：手机上原生弹窗会盖住底部操作条，也看不清上下文。
   */
  var confirmResolve = null;
  var confirmOverflow = '';
  var confirmReturnFocus = null;
  function closeConfirm(ok){
    var mask = $('#confirmMask');
    if (mask) mask.hidden = true;
    document.body.style.overflow = confirmOverflow;
    var done = confirmResolve;
    confirmResolve = null;
    if (done) done(!!ok);
    // 关闭后把焦点还给打开它的按钮，键盘用户不会掉回页面开头。
    if (confirmReturnFocus && typeof confirmReturnFocus.focus === 'function') {
      try { confirmReturnFocus.focus(); } catch (e) {}
    }
    confirmReturnFocus = null;
  }
  function askConfirm(title, msg, okText, danger){
    var mask = $('#confirmMask');
    if (!mask) return Promise.resolve(window.confirm(title + '\n\n' + msg));
    $('#confirmTitle').textContent = title;
    $('#confirmMsg').textContent = msg;
    var ok = $('#confirmOk');
    ok.textContent = okText || '确认';
    ok.className = 'btn ' + (danger ? 'danger' : 'primary');
    confirmOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    confirmReturnFocus = document.activeElement;
    mask.hidden = false;
    setTimeout(function(){ ok.focus(); }, 20);
    return new Promise(function(resolve){ confirmResolve = resolve; });
  }
  (function bindConfirm(){
    var mask = $('#confirmMask');
    if (!mask) return;
    $('#confirmCancel').addEventListener('click', function(){ closeConfirm(false); });
    $('#confirmOk').addEventListener('click', function(){ closeConfirm(true); });
    mask.addEventListener('click', function(e){ if (e.target === mask) closeConfirm(false); });
    document.addEventListener('keydown', function(e){
      if (mask.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        closeConfirm(false);
        return;
      }
      // 简易焦点陷阱：两个按钮之间 Tab/Shift+Tab 循环，不跑到背景页面。
      if (e.key === 'Tab') {
        var focusable = [$('#confirmCancel'), $('#confirmOk')].filter(Boolean);
        if (!focusable.length) return;
        var first = focusable[0];
        var last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    });
  })();
  /** HTML 转义：站点名里有 emoji、书名号、尖括号，拼 innerHTML 前必须过一遍。 */
  function escHtml(v){
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function(c){
      return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
    });
  }

  /** 「3 分钟前」这种相对时间：接受毫秒时间戳或 ISO 字符串，空值给自定义占位。 */
  function agoText(t, empty){
    if (!t) return empty || '—';
    var ts = typeof t === 'number' ? t : new Date(t).getTime();
    if (!isFinite(ts)) return empty || '—';
    var diff = Date.now() - ts;
    if (diff < 0) diff = 0;
    var m = Math.floor(diff / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    return Math.floor(h / 24) + ' 天前';
  }

  function pad2(n){ return (n < 10 ? '0' : '') + n; }
  function fmtTime(t){
    if (!t) return '-';
    var d = new Date(t);
    if (isNaN(d.getTime())) return String(t);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  /** 当天时钟：侧栏用 withSeconds=true，巡检用短日期。 */
  function fmtClock(t, withSeconds){
    var d = t ? new Date(t) : new Date();
    if (isNaN(d.getTime())) return '--:--';
    var s = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return withSeconds ? s + ':' + pad2(d.getSeconds()) : s;
  }
  function fmtShortTime(t){
    if (!t) return '还没跑过';
    var d = new Date(t);
    if (isNaN(d.getTime())) return String(t);
    return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + fmtClock(d);
  }
  window.__wyFmtClock = fmtClock;
  window.__wyFmtShortTime = fmtShortTime;
  function fail(err){ toast(err.message || String(err), true); log('失败：' + (err.message || err)); }
  function busy(btn, on){ if (btn) btn.disabled = !!on; }

  (function bindBoards(){
    var lg = $('#legadoSub');
    if (lg) lg.addEventListener('click', function(ev){
      var b = ev.target.closest('button[data-sub]');
      if (!b) return;
      lg.querySelectorAll('button').forEach(function(x){ x.classList.toggle('on', x === b); });
      state.sub = b.getAttribute('data-sub');
      // 分类条按当前子页签计数；从书源切到漫画时旧的“书籍”筛选必须清掉，否则列表空
      state.category = '';
      state.pack = '';
      showLegadoPane(state.sub);
      if (typeof renderCatChips === 'function') renderCatChips();
      renderSources();
    });

    var tb = $('#tvboxSub');
    if (tb) tb.addEventListener('click', function(ev){
      var b = ev.target.closest('button[data-sub]');
      if (!b) return;
      tb.querySelectorAll('button').forEach(function(x){ x.classList.toggle('on', x === b); });
      var k = b.getAttribute('data-sub');
      ['cat', 'cms'].forEach(function(key){
        var pane = $('#tvbox-' + key);
        if (pane) pane.classList.toggle('on', key === k);
      });
      // 子面板也进地址栏：#tvbox/cms 能直接发给别人
      history.replaceState(null, '', '#tvbox' + (k === 'cms' ? '/cms' : ''));
      if (k === 'cat') loadCat(); else renderTvboxSources();
    });

    var tq = $('#tbQ');
    if (tq) tq.addEventListener('input', function(){ state.tbFilter = tq.value.trim(); renderTvboxSources(); });
    var tr = $('#btnTbReload');
    if (tr) tr.addEventListener('click', function(){ busy(tr, true); loadSources().finally(function(){ busy(tr, false); }); });
    bindTbEngTabs();
    bindTvboxTools();
  })();

  // 维护菜单：点其中一项就收起，点外面/按 Esc 也收起（details 默认不会）
  document.addEventListener('click', function(ev){
    var inMenu = ev.target.closest && ev.target.closest('details.advmenu');
    document.querySelectorAll('details.advmenu[open]').forEach(function(d){
      if (!inMenu || ev.target.closest('.advpop button')) d.open = false;
    });
  });
  document.addEventListener('keydown', function(ev){
    if (ev.key === 'Escape') document.querySelectorAll('details.advmenu[open]').forEach(function(d){ d.open = false; });
  });

  var SYSTEM_TABS = { modules: 1, api: 1, auto: 1 };

  /** 全局页签切换：系统三页共用一个顶层入口，不再让「模块/接口/自动化」各占一格。 */
  var VIEW_META = {
    pool: { k: '01 / SOURCE POOL', title: '总源池', desc: '跨阅读、影视、直播的统一索引；启停、分类和体检都在同一张表里。', short: '跨板块统一索引' },
    sources: { k: '02 / LIBRARY INDEX', title: '源库', desc: 'Legado 书源、漫画、听书与订阅源；导入、测试、分类在这里收口。', short: 'Legado 内容源' },
    tvbox: { k: '03 / CINEMA', title: '影视库', desc: 'CatVod 猫源与影视站；猫源包只是影视下的一个分类。', short: '猫源与影视站' },
    tv: { k: '04 / LIVE GRID', title: '直播台', desc: 'IPTV 上游、频道与线路；测速结果决定播放顺序。', short: 'IPTV 频道矩阵' },
    ai: { k: '05 / NEURAL', title: 'AI 工坊', desc: '体检、自动分类、造源与修复；结果回写同一份源池。', short: 'AI 体检与造源' },
    modules: { k: '06 / SYSTEM', title: '系统 / 模块', desc: '模块、接口与自动化；出口和子服务在这里启停。', short: '模块与出口' },
    api: { k: '06 / SYSTEM', title: '系统 / 接口', desc: 'T4、CMS 与模块出口清单；所有对外地址在这一页核对。', short: '对外接口清单' },
    auto: { k: '06 / SYSTEM', title: '系统 / 自动化', desc: '内置调度器；定时体检、分类归位和恢复都在这里。', short: '定时作业' }
  };
  function showTab(tab, opts){
    opts = opts || {};
    if (!tab || tab === 'system') tab = 'modules';
    var sys = !!SYSTEM_TABS[tab];
    var meta = VIEW_META[tab] || VIEW_META.pool;
    var pageTitle = $('#pageTitle'); if (pageTitle) pageTitle.textContent = meta.title;
    var pageKicker = $('#pageKicker'); if (pageKicker) pageKicker.textContent = meta.k;
    var pageDesc = $('#pageDesc'); if (pageDesc) pageDesc.textContent = meta.desc;
    var mTitle = $('#mobileTitle'); if (mTitle) mTitle.textContent = meta.title;
    var mKicker = $('#mobileKicker'); if (mKicker) mKicker.textContent = meta.k;
    var mDesc = $('#mobileDesc'); if (mDesc) mDesc.textContent = meta.short;
    document.body.setAttribute('data-view', tab);
    document.querySelectorAll('nav button').forEach(function(x){
      var on = sys ? x.getAttribute('data-tab') === 'system' : x.getAttribute('data-tab') === tab;
      x.classList.toggle('on', on);
      if (on) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current');
    });
    document.querySelectorAll('.view').forEach(function(v){ v.classList.remove('on'); });
    var view = $('#view-' + tab);
    if (view) view.classList.add('on');
    var sysBar = $('#sysBar');
    if (sysBar) sysBar.classList.toggle('hidden', !sys);
    if (sys) document.querySelectorAll('#sysSub button').forEach(function(b){
      b.classList.toggle('on', b.getAttribute('data-sys') === tab);
    });
    // 订阅面板已经收进源仓库，父级 hidden 会自己管，不再按顶层页签硬切
    if (!opts.noHash && location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
    // 切页签回到顶部：源池里点「管理」会滚到表格，再切影视/智能时不该停在半截。
    // 这里同步滚，goPool 之后再用 rAF 滚到目标表头，不会被覆盖。
    if (!opts.keepScroll && window.scrollY) window.scrollTo(0, 0);
    if (tab === 'sources') showLegadoPane(state.sub);
    if (tab === 'pool' && typeof loadPool === 'function') loadPool();
    if (tab === 'repo') loadRepo();
    if (tab === 'ai') loadAi();
    if (tab === 'tv' && typeof loadTv === 'function') loadTv();
    if (tab === 'tvbox') { loadCat(); renderTvboxSources(); }
    if (tab === 'modules') loadModules();
    if (tab === 'auto') loadAuto();
    // 源池有自己的 KPI，顶部那排通用指标收起来；系统页也不看源指标
    var boardMap = { sources: 'legado', tvbox: 'tvbox', tv: 'iptv', ai: 'tools', pool: '__none__' };
    showBoardCards(boardMap[tab] || (sys ? '__none__' : 'tools'));
  }
  window.__wyShowTab = showTab;

  document.querySelectorAll('nav button').forEach(function(b){
    b.addEventListener('click', function(){ showTab(b.getAttribute('data-tab')); });
  });
  var sysSub = $('#sysSub');
  if (sysSub) sysSub.addEventListener('click', function(ev){
    var b = ev.target.closest('button[data-sys]');
    if (b) showTab(b.getAttribute('data-sys'));
  });

  /** 体检里是否自动 AI 分类：默认开，用户关过一次就记住。 */
  function aiClassifyOn(){
    var box = $('#aiAutoClass');
    if (box) return box.checked;
    return localStorage.getItem('wy.aiClassify') !== '0';
  }
