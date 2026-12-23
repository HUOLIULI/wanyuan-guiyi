(function(){
  // 后端两个口令参数名都认（token 是自有约定，pwd 照 drpy-node 的习惯），
  // 前端以前只看 token：拿 ?pwd= 打开首页时页面本身能进（首页免鉴权），
  // 页面里每个 API 却都不带令牌，于是满屏「未授权」。这里两种都收。
  var _q = new URLSearchParams(location.search);
  var TOKEN = _q.get('token') || _q.get('pwd') || localStorage.getItem('wy.token') || '';
  if (TOKEN) localStorage.setItem('wy.token', TOKEN);
  // sub：Legado 板块里当前看的是 全部/书源/漫画源/订阅源；tbFilter：TVBox 板块影视站表的筛选词
  var state = { sources: [], visible: [], health: {}, quality: {}, filter: '', qfilter: '', polling: false, sub: 'novel', tbFilter: '', tbDetail: '', channel: 'pure', channels: null, category: '', pack: '', facets: null, loaded: false };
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
    // 进入单条源管理时不再显示「源仓库」这一排子页签，避免看着像又进了仓库。
    var subs = $('#legadoSub');
    if (subs) subs.classList.toggle('hidden', !onRepo);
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
    // 带 #hash 的地址（如 /app/#music）不能让 token 落进 hash，否则服务端收不到。
    var hash = '';
    var cut = path.indexOf('#');
    if (cut >= 0) { hash = path.slice(cut); path = path.slice(0, cut); }
    return path + (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(TOKEN) + hash;
  }
  function api(path, opts){
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    var timer = null;
    if (opts.timeout) {
      var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      if (ctrl) {
        init.signal = ctrl.signal;
        timer = setTimeout(function(){ ctrl.abort(); }, opts.timeout);
      }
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
    }).catch(function(err){
      if (err && err.name === 'AbortError') throw new Error('请求超时，请稍后重试');
      throw err;
    }).finally(function(){ if (timer) clearTimeout(timer); });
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
      // 子面板也进地址栏：#tvbox/cat、#tvbox/cms 都能直接发给别人；
      // 老 #tvbox 仍按默认「猫源」解释，不删旧入口。
      history.replaceState(null, '', '#tvbox/' + k);
      syncSourceHub('tvbox');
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

  var SYSTEM_TABS = { modules: 1, auto: 1 };
  // 顶层只留「源 / 接入 / 系统」：
  //   - 源池是唯一源清单，阅读源、影视源、直播降为“单条源详情”，不再与源池并列；
  //   - 接入是 T4 / DSPlayer 地址与模块入口；
  //   - 系统只管模块生命周期与自动化。
  // 旧地址 #sources / #ai / #tv / #tvbox 继续可用，但都落回“源”这个顶层。
  var HUB_PARENT = { sources: 'pool', ai: 'pool', tv: 'pool', tvbox: 'pool' };
  var SOURCE_HUBS = { pool: 1, ai: 1, tvbox: 1, tv: 1 };

  /** 源池二级导航高亮：影视/猫源共用 #view-tvbox，用内层页签区分。 */
  function syncSourceHub(tab){
    var subBtn = document.querySelector('#tvboxSub button.on');
    var sub = subBtn ? subBtn.getAttribute('data-sub') : 'cat';
    document.querySelectorAll('#sourceHub button[data-hub]').forEach(function(b){
      var on = b.getAttribute('data-hub') === tab &&
        (tab !== 'tvbox' || (b.getAttribute('data-sub') || 'cms') === sub);
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  /** 全局页签切换：系统只保留「模块」和「自动化与更新」两个二级页。 */
  var VIEW_META = {
    pool: { k: '01 / SOURCE INDEX', title: '全部源', desc: '所有格式的源只在这一张表：导入、启停、分类、体检、凭证都在行内完成。', short: '一张表管全部源' },
    sources: { k: '01 / SOURCE · SYNC', title: '源仓库', desc: '从上游拉源，去重、探活后写回同一份源池；阅读源不再单独列一张表。', short: '上游源仓库' },
    tvbox: { k: '01 / SOURCE · CINEMA', title: '源详情 / 影视源', desc: '影视源详情；猫源按包管理，CMS / drpy 单源在下方列表。', short: '影视源详情' },
    tv: { k: '01 / SOURCE · LIVE', title: '源详情 / 直播', desc: '从源池点「管理」进入的直播源详情；上游、频道与测速都在这里。', short: '直播源详情' },
    ai: { k: '01 / SOURCE · MAINTAIN', title: '维护', desc: '体检、分类、修源、造源、仓库与清理；所有维护动作回写同一份源池。', short: '维护同一份源池' },
    modules: { k: '03 / SYSTEM', title: '系统 / 模块', desc: '只管模块启停和上游更新；定时作业与本体更新在「自动化与更新」页。', short: '模块生命周期' },
    api: { k: '02 / ACCESS', title: '接入', desc: '给 DSPlayer 的一条 T4 地址为主；TVBox/Legado 只作兼容导出。', short: 'T4 / DSPlayer' },
    auto: { k: '03 / SYSTEM', title: '系统 / 自动化与更新', desc: '一页管定时作业、应用内更新和内置音源：体检、分类归位、隔离源放行与本体升级都在这里。', short: '定时作业与本体更新' },
    update: { k: '03 / SYSTEM', title: '系统 / 自动化与更新', desc: '旧「更新」入口已并入自动化页；应用内检查、下载、校验、备份、替换与重启仍在同一页。', short: '并入自动化页' }
  };
  function showTab(tab, opts){
    opts = opts || {};
    if (!tab || tab === 'system') tab = 'modules';
    // 「更新」已并入「自动化与更新」：旧深链 #update 继续可用，但只落这一页。
    if (tab === 'update') tab = 'auto';
    // 从导航进影视源默认看列表；goPool() 会在这之后设置单条详情。
    if (tab === 'tvbox' && !opts.keepDetail) state.tbDetail = '';
    var sys = !!SYSTEM_TABS[tab];
    var meta = VIEW_META[tab] || VIEW_META.pool;
    var pageTitle = $('#pageTitle'); if (pageTitle) pageTitle.textContent = meta.title;
    var pageKicker = $('#pageKicker'); if (pageKicker) pageKicker.textContent = meta.k;
    var pageDesc = $('#pageDesc'); if (pageDesc) pageDesc.textContent = meta.desc;
    var mTitle = $('#mobileTitle'); if (mTitle) mTitle.textContent = meta.title;
    var mKicker = $('#mobileKicker'); if (mKicker) mKicker.textContent = meta.k;
    var mDesc = $('#mobileDesc'); if (mDesc) mDesc.textContent = meta.short;
    document.body.setAttribute('data-view', tab);
    var canonical = HUB_PARENT[tab] || tab;
    document.querySelectorAll('nav button').forEach(function(x){
      var on = sys ? x.getAttribute('data-tab') === 'system' : x.getAttribute('data-tab') === canonical;
      x.classList.toggle('on', on);
      if (on) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current');
    });
    // 子页导航只在对应顶层页出现，避免源池里又看到「影视/直播」这种跨板块入口。
    var sourceHub = $('#sourceHub');
    if (sourceHub) sourceHub.classList.toggle('hidden', !SOURCE_HUBS[tab]);
    var detailBack = $('#detailBack');
    if (detailBack) detailBack.classList.toggle('hidden', !(tab === 'sources' || tab === 'tvbox' || tab === 'tv'));
    syncSourceHub(tab);
    document.querySelectorAll('.view').forEach(function(v){ v.classList.remove('on'); });
    var view = $('#view-' + tab);
    if (view) view.classList.add('on');
    // 更新内容保留独立 section（利于旧脚本与轮询），但和自动化同页显示。
    if (tab === 'auto') {
      var updView = $('#view-update');
      if (updView) updView.classList.add('on');
    }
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
    if (tab === 'sources') { state.sub = 'repo'; showLegadoPane('repo'); }
    if (tab === 'pool' && typeof loadPool === 'function') loadPool();
    if (tab === 'repo') loadRepo();
    if (tab === 'ai') loadAi();
    if (tab === 'tv' && typeof loadTv === 'function') loadTv();
    if (tab === 'tvbox') { loadCat(); renderTvboxSources(); }
    if (tab === 'modules') loadModules();
    if (tab === 'auto') { loadAuto(); if (typeof loadUpdate === 'function') loadUpdate(); }
    // 源池有自己的 KPI，顶部那排通用指标收起来；系统页也不看源指标
    var boardMap = { sources: '__none__', tvbox: '__none__', tv: '__none__', ai: 'tools', api: '__none__', pool: '__none__' };
    showBoardCards(boardMap[tab] || (sys ? '__none__' : 'tools'));
  }
  window.__wyShowTab = showTab;

  document.querySelectorAll('nav button').forEach(function(b){
    b.addEventListener('click', function(){ showTab(b.getAttribute('data-tab')); });
  });
  document.querySelectorAll('.hubbar button[data-hub]').forEach(function(b){
    b.addEventListener('click', function(){
      var tab = b.getAttribute('data-hub');
      var sub = b.getAttribute('data-sub');
      showTab(tab);
      // 影视 / 猫源共用同一个 view，二级导航负责把内层页签也切过去
      if (tab === 'tvbox' && sub) {
        var target = document.querySelector('#tvboxSub button[data-sub="' + sub + '"]');
        if (target) target.click();
      }
    });
  });
  var detailBackBtn = $('#detailBack');
  if (detailBackBtn) detailBackBtn.addEventListener('click', function(){ showTab('pool'); });
  // 音乐 / MV 前端入口：服务端配了 token 时，静态 href 也要带上，否则前端 API 会 401。
  [['#frontMusic', '/app/#music'], ['#frontMv', '/app/#mv']].forEach(function(pair){
    var a = $(pair[0]);
    if (a) a.href = withToken(pair[1]);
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
