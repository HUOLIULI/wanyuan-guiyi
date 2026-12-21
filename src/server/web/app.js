/**
 * 万源前端：阅读（Legado）/ 影视（T4 同源池）/ 音乐（LX 的 Subsonic 出口）。
 *
 * 只依赖三个东西：/api/v1/*（网关）、/m/music/rest/*（LX 同步服务）、纯 HTML5 播放器。
 * 不带构建、不引 CDN，离线包里也能跑；token 从 ?pwd=/?token= 或 localStorage 取。
 */
(function () {
  'use strict';

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var params = new URLSearchParams(location.search);
  var TOKEN = params.get('pwd') || params.get('token') || localStorage.getItem('wy-token') || '';
  if (TOKEN) localStorage.setItem('wy-token', TOKEN);

  var S = {
    tab: 'read',
    sources: [],
    read: {
      source: '', items: [], detail: null, chapter: -1, mode: 'discover',
      discover: null, discoverAt: 0, discoverPage: 0, discoverHasMore: false, discoverLoading: false,
      readingType: '', pages: 0, restoring: 0,
      browse: { source: '', classId: '', className: '', page: 1, items: [], classes: [], hasMore: false, loading: false },
      search: { q: '', page: 1, source: '', items: [], hasMore: false }
    },
    music: {
      queue: [], index: -1, songs: [], mode: 'board', boards: [], boardId: '', boardName: '', query: '', ready: false,
      boardPage: 1, boardPageSize: 30, searchAll: [], searchQ: '',
      searchBoxPage: 1, searchBoxHasMore: false, searchMoreLoading: false,
      recs: [], recsAt: 0, recLoading: false, recActive: '', recName: '',
      sourcePref: 'auto', lyric: null, lyricOn: false, lyricKey: '', lyricAt: 0, localFavs: [],
      group: '', pendingLove: false
    },
    mv: { songs: [], q: '', loading: false, active: '', seq: 0 },
    mine: { pinged: false }
  };

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function api(path, query, timeoutMs) {
    var u = new URL(path, location.origin);
    Object.keys(query || {}).forEach(function (k) {
      if (query[k] !== undefined && query[k] !== null && query[k] !== '') u.searchParams.set(k, query[k]);
    });
    if (TOKEN) u.searchParams.set('token', TOKEN);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 20000) : null;
    var clear = function () { if (timer) clearTimeout(timer); };
    return fetch(u.toString(), { headers: { accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        clear();
        return r.json().catch(function () { throw new Error('返回不是 JSON（HTTP ' + r.status + '）'); });
      })
      .then(function (j) {
        if (j && j.code !== undefined && j.code !== 0 && j.code !== 200) throw new Error(j.msg || ('接口错误 ' + j.code));
        return j && j.data !== undefined ? j.data : j;
      }, function (err) {
        clear();
        if (err && err.name === 'AbortError') throw new Error('请求超时，源可能暂时不可用');
        throw err;
      });
  }

  function postApi(path, body) {
    var u = new URL(path, location.origin);
    if (TOKEN) u.searchParams.set('token', TOKEN);
    return fetch(u.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) { return r.json().catch(function () { return null; }); })
      .then(function (j) { return j && j.data !== undefined ? j.data : j; })
      .catch(function () { return null; });
  }


  /** DSPlayer 的 window.ds 只在壳子的 Web 源/动作页里注入；普通手机浏览器打开
   *  /app/ 时不存在。所有书架/壳子动作都必须先探测，不能无条件调用。 */
  function dsBridge() {
    var ds = window.ds;
    return ds && (
      typeof ds.tab === 'function' ||
      typeof ds.openVod === 'function' ||
      (ds.shelf && (typeof ds.shelf.add === 'function' || typeof ds.shelf.open === 'function'))
    ) ? ds : null;
  }

  var toastTimer = null;
  function toast(msg) {
    var el = document.getElementById('wyToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'wyToast';
      el.className = 'wy-toast';
      document.body.appendChild(el);
    }
    el.textContent = String(msg || '');
    el.classList.add('on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('on'); }, 2200);
  }

  /** 壳子书架：旧版 DSPlayer 没有 shelf.add，只能切到它自己的书架 Tab；
   *  新版若注入 ds.shelf.add，就直接把当前书元数据写进书柜，再切过去。
   *  两条路都先探测，绝不在普通浏览器里假写入。 */
  function addDsShelf(detail) {
    var ds = dsBridge();
    if (!ds || !ds.shelf || typeof ds.shelf.add !== 'function' || !detail) return Promise.resolve(false);
    var payload = {
      vod_id: detail.id || '',
      vod_name: detail.title || '',
      vod_pic: detail.cover || '',
      author: detail.author || '',
      source_kind: detail.kind === '漫画' ? 'comic' : 'novel',
      source_id: detail.sourceId || S.read.source || ''
    };
    return Promise.resolve(ds.shelf.add(payload)).then(function (r) {
      if (r && r.ok === false) throw new Error(r.error || '书架写入失败');
      toast('已加入 DSPlayer 书架');
      return true;
    }).catch(function (e) {
      toast((e && e.message) || 'DSPlayer 书架写入失败');
      return false;
    });
  }

  function openDsShelf() {
    var ds = dsBridge();
    if (!ds || (typeof ds.tab !== 'function' && !(ds.shelf && typeof ds.shelf.open === 'function'))) {
      toast('当前不在 DSPlayer 内，先看本机书架');
      openShelfPanel();
      return;
    }
    try {
      var ret = ds.shelf && typeof ds.shelf.open === 'function' ? ds.shelf.open() : ds.tab('shelf');
      if (ret && ret.then) ret.then(function (r) {
        if (r && r.ok === false) toast(r.reason || 'DSPlayer 书架 Tab 未启用，请在设置里打开「书架」');
      }).catch(function (e) { toast((e && e.message) || 'DSPlayer 书架打不开'); });
    } catch (e) {
      toast(e.message || 'DSPlayer 书架打不开');
    }
  }

  /** 前端自己的书架抽屉：服务端 /api/v1/shelf + 本机最近阅读。
   *  用原生 <dialog> 进 top layer：普通 fixed 遮罩在本页的长滚动容器上会被
   *  合成层压在正文下面（实测只露出顶栏上方一条），dialog 不会再被盖住。 */
  function openShelfPanel() {
    var old = document.getElementById('shelfPanel');
    if (old) old.remove();
    var list = recentList();
    var rows = list.length ? list.map(function (x, i) {
      var sub = x.chapterTitle || (x.chapter >= 0 ? '读到第 ' + (x.chapter + 1) + ' 章' : '上次打开');
      return '<button class="sp-row" type="button" data-recent="' + i + '">' +
        '<span class="sp-cover">' + coverImg(x.cover, '书') + '</span>' +
        '<span class="sp-t"><b>' + esc(x.title) + '</b><small>' + esc(sub) + '</small></span>' +
        '<span class="sp-go">继续</span></button>';
    }).join('') : '<div class="sp-empty"><b>书架还是空的</b><span>打开一本书读一章，就会出现在这里。</span></div>';
    var mask = document.createElement('dialog');
    mask.id = 'shelfPanel';
    mask.className = 'sp-mask';
    mask.innerHTML = '<div class="sp-box" role="dialog" aria-label="书架">' +
      '<div class="sp-head"><div><span class="eyebrow">BOOKSHELF</span><b>我的书架</b><span>' + list.length + ' 本 · 跨设备同步</span></div>' +
      '<div class="sp-acts">' + (dsBridge() ? '<button class="btn sm primary" id="spDs" type="button">DSPlayer 书架</button>' : '') +
      '<button class="btn sm" id="spExport" type="button">备份</button>' +
      '<label class="btn sm" for="spImport">恢复</label><input id="spImport" type="file" accept="application/json,.json" hidden>' +
      '<button class="btn sm" id="spClose" type="button">关闭</button></div></div>' +
      '<div class="sp-list">' + rows + '</div></div>';
    document.body.appendChild(mask);
    var close = function () {
      if (typeof mask.close === 'function') mask.close();
      else mask.remove();
    };
    if (typeof mask.showModal === 'function') mask.showModal();
    else mask.setAttribute('open', '');
    mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
    mask.addEventListener('close', function () { mask.remove(); });
    var btnClose = mask.querySelector('#spClose');
    if (btnClose) btnClose.onclick = close;
    // 书架备份/恢复：备份是完整 JSON；恢复默认合并，不覆盖本机更新的阅读进度。
    var btnExport = mask.querySelector('#spExport');
    if (btnExport) btnExport.onclick = function () {
      api('/api/v1/shelf/export').then(function (data) {
        var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        var href = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = href;
        a.download = 'wanyuan-shelf-' + new Date().toISOString().slice(0, 10) + '.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(href); }, 1000);
        toast('书架已备份');
      }).catch(function (e) { toast(e.message || '备份失败', true); });
    };
    var importInput = mask.querySelector('#spImport');
    if (importInput) importInput.onchange = function () {
      var file = importInput.files && importInput.files[0];
      if (!file) return;
      file.text().then(function (text) { return JSON.parse(text); }).then(function (data) {
        if (!data || (!Array.isArray(data.items) && !data.progress)) throw new Error('不是书架备份文件');
        data.mode = 'merge';
        return postApi('/api/v1/shelf/import', data);
      }).then(function (r) {
        if (!r) throw new Error('恢复失败，检查登录令牌或文件格式');
        toast('已恢复：' + ((r.imported && r.imported.books) || 0) + ' 本');
        close();
        return loadShelf();
      }).catch(function (e) { toast(e.message || '恢复失败', true); });
      importInput.value = '';
    };
    var ds = mask.querySelector('#spDs');
    if (ds) ds.onclick = function () { close(); openDsShelf(); };
    mask.querySelector('.sp-list').onclick = function (e) {
      var row = e.target.closest('[data-recent]');
      if (!row) return;
      var r = recentList()[Number(row.dataset.recent)];
      if (!r) return;
      close();
      openReadDetail({ sourceId: r.source, id: r.id, title: r.title, cover: r.cover, author: r.author }, r.chapter);
    };
  }

  function withProxyToken(url) {
    if (!url || !TOKEN) return url;
    try {
      var u = new URL(url, location.origin);
      if (u.origin !== location.origin) return url;
      if (u.pathname !== '/proxy' && u.pathname.indexOf('/proxy/') !== 0) return url;
      if (!u.searchParams.get('token')) u.searchParams.set('token', TOKEN);
      return /^https?:/i.test(url) ? u.toString() : u.pathname + u.search;
    } catch (e) {
      return url;
    }
  }

  function proxyImg(url, source) {
    if (!url) return '';
    if (url.indexOf('data:') === 0) return url;
    if (url.indexOf(location.origin) === 0) return withProxyToken(url);
    // 后端已经给过本机代理地址（相对路径）时别二次套娃，否则会 400。
    if (url.indexOf('/proxy?') === 0 || url.indexOf('/proxy/') === 0) return withProxyToken(url);
    var u = new URL('/proxy', location.origin);
    u.searchParams.set('url', url);
    if (source) u.searchParams.set('source', source);
    if (TOKEN) u.searchParams.set('token', TOKEN);
    return u.toString();
  }

  /** MV 的 m4v 也要走本机流式代理：壳子会丢 Referer，且需要 Range 才能拖动。 */
  function proxyMedia(url) {
    return proxyImg(url);
  }

  /** 封面直连图床：不占本机 6 个连接，避免首屏封面把 API 请求堵在队列里。
   *  图床要求 Referer 时浏览器不带 Referer，反而更容易过防盗链。 */
  function coverFallback(label) {
    return '<div class="cover-fallback"><i>' + esc(label || '书') + '</i><em>暂无封面</em></div>';
  }

  function coverImg(url, label) {
    if (!url) return coverFallback(label);
    var fb = proxyImg(url);
    return '<img src="' + esc(url) + '" data-fallback="' + esc(fb) + '" data-label="' + esc(label || '') + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">';
  }
  // 图床直连被 ORB/CORS 拦下时，只把这一张退回本机代理；不要一开始就全走代理。
  document.addEventListener('error', function (e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.dataset.fallback) return;
    if (!img.dataset.fb) {
      img.dataset.fb = '1';
      img.src = img.dataset.fallback;
      return;
    }
    if (img.dataset.fb === '1') {
      img.dataset.fb = '2';
      var p = img.parentElement;
      if (p && img.dataset.cover === 'song') {
        p.innerHTML = '<span class="cover-note">♪</span>';
      } else if (p) {
        p.classList.add('cover-broken');
        p.innerHTML = coverFallback(img.dataset.label);
      } else {
        img.remove();
      }
    }
  }, true);

  function pill(text, kind) {
    var el = $('#status');
    el.className = 'pill' + (kind ? ' ' + kind : '');
    el.querySelector('span').textContent = text;
    // 窄屏只留「344」这种数字，别变成一个没有含义的绿点
    el.dataset.short = /^\d+\s*个源$/.test(text) ? text.replace(/\s*个源$/, '') : '';
    el.title = text;
  }

  var EMPTY_ICONS = {
    read: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M232,48H160a40,40,0,0,0-32,16A40,40,0,0,0,96,48H24a8,8,0,0,0-8,8V200a8,8,0,0,0,8,8H96a24,24,0,0,1,24,24,8,8,0,0,0,16,0,24,24,0,0,1,24-24h72a8,8,0,0,0,8-8V56A8,8,0,0,0,232,48ZM96,192H32V64H96a24,24,0,0,1,24,24V200A39.81,39.81,0,0,0,96,192Zm128,0H160a39.81,39.81,0,0,0-24,8V88a24,24,0,0,1,24-24h64Z"/></svg>',
    music: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M212.92,17.69a8,8,0,0,0-6.86-1.45l-128,32A8,8,0,0,0,72,56V166.08A36,36,0,1,0,88,196V110.25l112-28v51.83A36,36,0,1,0,216,164V24A8,8,0,0,0,212.92,17.69ZM52,216a20,20,0,1,1,20-20A20,20,0,0,1,52,216ZM88,93.75V62.25l112-28v31.5ZM180,184a20,20,0,1,1,20-20A20,20,0,0,1,180,184Z"/></svg>'
  };

  function viewEmpty(title, sub, kind, action) {
    var icon = kind && EMPTY_ICONS[kind] ? '<div class="empty-ic">' + EMPTY_ICONS[kind] + '</div>' : '';
    return '<div class="empty' + (kind ? ' hero' : '') + '">' + icon + '<b>' + esc(title) + '</b><span>' + (sub || '') + '</span>' +
      (action ? '<div class="empty-act">' + action + '</div>' : '') + '</div>';
  }

  function sourceLabel(m) {
    var map = { novel: '书', comic: '画', audio: '听', video: '影', rss: '订' };
    return map[m] || m || '';
  }

  /* ---------------- 源列表 ---------------- */
  function loadSources() {
    // 网页前端是对外入口，只取纯净出口：成人源在成人出口关闭时不该在这里露名字
    return api('/api/v1/sources?channel=pure').then(function (data) {
      var all = Array.isArray(data) ? data : (data.items || data.sources || []);
      S.sources = all.filter(function (s) { return s && s.enabled !== false; });
      var reads = S.sources.filter(function (s) { return ['novel', 'comic', 'audio', 'rss'].indexOf(s.mediaType) >= 0; });
      if (!S.read.source && reads[0]) S.read.source = reads[0].id;
      renderSources('read', reads);
      pill(S.sources.length + ' 个源', 'ok');
      applyDeepLink();
    }).catch(function (e) {
      pill('连接失败', 'bad');
      $('#readBody').innerHTML = viewEmpty('连不上总服务', esc(e.message));
    });
  }

  function renderSources(tab, list) {
    var host = $('#' + tab + 'Sources');
    var count = $('#' + tab + 'Count');
    if (count) count.textContent = list.length ? list.length + ' 个' : '';
    var rows = [{ id: '', name: '全部源', mediaType: '' }].concat(list);
    // 手机上没有空间摆 170 个横向 chip：用一个原生下拉，选中即切源。
    // 下拉放在阅读工具条里（不在 aside），发现模式隐藏侧栏时也仍然可以切源。
    // 桌面继续保留 chip 条，两套控件共用同一个 S[tab].source。
    var pick = document.getElementById('readPick');
    if (!pick && tab === 'read') {
      pick = document.createElement('select');
      pick.id = 'readPick';
      pick.className = 'srcpick';
      pick.setAttribute('aria-label', '选择阅读源');
      var bar = $('#readSourceBar') || host.parentNode;
      bar.appendChild(pick);
    }
    if (pick) {
      pick.innerHTML = rows.map(function (s) {
        return '<option value="' + esc(s.id) + '">' + esc(s.name || s.id) + (s.mediaType ? ' · ' + sourceLabel(s.mediaType) : '') + '</option>';
      }).join('');
      pick.value = S[tab].source || '';
      pick.hidden = !list.length;
      pick.onchange = function () {
        S[tab].source = pick.value;
        renderSources(tab, list);
        if (tab === 'read') {
          if (!pick.value) { setReadMode('discover', { render: false }); loadDiscover(); }
          else browseSource({ source: pick.value, page: 1 });
        }
      };
    }
    host.innerHTML = rows.map(function (s) {
      return '<div class="src' + (S[tab].source === s.id ? ' on' : '') + '" data-id="' + esc(s.id) + '" title="' + esc(s.id) + '">' +
        '<b>' + esc(s.name || s.id) + '</b><small>' + sourceLabel(s.mediaType) + '</small></div>';
    }).join('') || '<div class="empty" style="padding:22px 8px"><span>没有可用源</span></div>';
    host.onclick = function (e) {
      var row = e.target.closest('.src');
      if (!row) return;
      S[tab].source = row.dataset.id;
      renderSources(tab, list);
      if (tab === 'read') {
        if (!row.dataset.id) { setReadMode('discover', { render: false }); loadDiscover(); }
        else browseSource({ source: row.dataset.id, page: 1 });
      }
    };
  }

  function readSourceMeta(id) {
    return S.sources.filter(function (s) { return s.id === id; })[0] || null;
  }

  /**
   * 书源浏览：home 给分类 + 首屏，点分类后走 /api/v1/category?page=N。
   * 之前只切了 S.read.source 却没请求首页，用户看到的是「输入关键词开始」，
   * 体感就是「换了源也看不到书、列表不能翻页」。
   */
  function browseSource(opts) {
    opts = opts || {};
    var source = opts.source || S.read.source;
    if (!source) {
      S.read.mode = 'discover';
      paintReadMode('discover');
      return loadDiscover();
    }
    S.read.source = source;
    var pick = document.getElementById('readPick');
    if (pick) pick.value = source;
    var meta = readSourceMeta(source);
    var page = Math.max(1, Number(opts.page) || 1);
    var classId = opts.classId !== undefined ? opts.classId : (S.read.browse.classId || '');
    var className = opts.className !== undefined ? opts.className : (S.read.browse.className || '');
    S.read.mode = 'search';
    paintReadMode('search');
    S.read.browse = {
      source: source, classId: classId, className: className, page: page,
      items: [], classes: S.read.browse.classes || [], hasMore: false, loading: true
    };
    var body = $('#readBody');
    body.innerHTML = '<div class="browse"><div class="browse-head"><div><span class="eyebrow">SOURCE</span>' +
      '<h2>' + esc((meta && meta.name) || source) + '</h2><p>' + (classId ? '分类 · ' + esc(className || classId) : '书源首屏') + ' · 正在取书…</p></div></div>' +
      '<div class="browse-grid">' + [0, 1, 2, 3, 4, 5].map(function () {
        return '<div class="book sk-book"><div class="bcover sk"></div><b class="sk"></b><span class="sk"></span></div>';
      }).join('') + '</div></div>';
    var req = classId
      ? api('/api/v1/category', { source: source, class: classId, page: page }, 18000)
      : api('/api/v1/home', { source: source }, 18000);
    req.then(function (d) {
      d = d || {};
      var items = (d.items || []).map(function (it) {
        return Object.assign({}, it, { sourceId: it.sourceId || source, sourceName: it.sourceName || (meta && meta.name) || source });
      });
      var classes = (d.classes || S.read.browse.classes || []).map(function (c) {
        return { id: c.id || c.url || c.name, name: c.name || c.title || c.id };
      });
      S.read.browse.classes = classes;
      S.read.browse.items = items;
      // 首页接口不支持 page：以前只要首页有 12 条就显示「下一页」，
      // 点过去仍请求 /home，结果原样重复。只有分类页才按 page/pageCount 翻页。
      S.read.browse.hasMore = classId
        ? (items.length >= 12 || (Number(d.pageCount) || 0) > page)
        : false;
      S.read.browse.loading = false;
      renderBrowse(meta);
    }).catch(function (e) {
      S.read.browse.loading = false;
      body.innerHTML = viewEmpty('这个源没打开', '<span class="err">' + esc(e.message) + '</span><br>源站维护很常见，换一个书源或直接搜索。', 'read',
        '<button class="btn primary" id="browseRetry">重试</button><button class="btn ghost" id="browsePick">换书源</button>');
      var r = $('#browseRetry');
      if (r) r.onclick = function () { browseSource({ source: source, classId: classId, className: className, page: page }); };
      var p = $('#browsePick');
      if (p) p.onclick = function () { var el = document.getElementById('readPick'); if (el) el.focus(); };
    });
  }

  function browseBook(it, i) {
    var sub = [it.author || '', it.lastChapter || it.remarks || ''].filter(Boolean).join(' · ');
    return '<button class="book browse-book" type="button" data-i="' + i + '">' +
      '<div class="bcover">' + coverImg(it.cover, '书') + '</div>' +
      '<b>' + esc(it.title || '未命名') + '</b><span>' + esc(sub) + '</span></button>';
  }

  function renderBrowse(meta) {
    var b = S.read.browse;
    var body = $('#readBody');
    var name = (meta && meta.name) || b.source;
    var chips = '<button class="bchip' + (!b.classId ? ' on' : '') + '" data-cid="" data-cname="">全部</button>' +
      (b.classes || []).map(function (c) {
        return '<button class="bchip' + (String(c.id) === String(b.classId) ? ' on' : '') + '" data-cid="' + esc(c.id) + '" data-cname="' + esc(c.name) + '">' + esc(c.name) + '</button>';
      }).join('');
    var html = '<div class="browse"><div class="browse-head"><div><span class="eyebrow">SOURCE / ' + esc(b.classId ? 'CATEGORY' : 'HOME') + '</span>' +
      '<h2>' + esc(name) + '</h2><p>' + (b.classId ? '分类 · ' + esc(b.className || b.classId) : '书源首屏') + ' · ' + b.items.length + ' 本 · 第 ' + b.page + ' 页</p></div>' +
      '<div class="browse-acts"><button class="btn sm" id="browseReload" type="button">刷新</button></div></div>' +
      (b.classes.length ? '<div class="browse-classes" id="browseClasses">' + chips + '</div>' : '') +
      (b.items.length ? '<div class="browse-grid" id="browseGrid">' + b.items.map(browseBook).join('') + '</div>' :
        '<div class="empty"><b>这个分类没有书</b><span>换一个分类，或回搜索直接搜书名。</span></div>') +
      '<div class="pager" id="browsePager">' +
      '<button class="btn sm" id="browsePrev" type="button"' + (b.page <= 1 ? ' disabled' : '') + '>上一页</button>' +
      '<span class="pager-n">第 ' + b.page + ' 页</span>' +
      '<button class="btn sm" id="browseNext" type="button"' + (b.hasMore ? '' : ' disabled') + '>下一页</button>' +
      '</div></div>';
    body.innerHTML = html;
    var cls = $('#browseClasses');
    if (cls) cls.onclick = function (e) {
      var c = e.target.closest('.bchip');
      if (!c) return;
      browseSource({ source: b.source, classId: c.dataset.cid, className: c.dataset.cname, page: 1 });
    };
    var grid = $('#browseGrid');
    if (grid) grid.onclick = function (e) {
      var card = e.target.closest('.browse-book');
      if (card && b.items[Number(card.dataset.i)]) openReadDetail(b.items[Number(card.dataset.i)]);
    };
    var prev = $('#browsePrev');
    if (prev) prev.onclick = function () { browseSource({ source: b.source, classId: b.classId, className: b.className, page: Math.max(1, b.page - 1) }); };
    var next = $('#browseNext');
    if (next) next.onclick = function () { browseSource({ source: b.source, classId: b.classId, className: b.className, page: b.page + 1 }); };
    var re = $('#browseReload');
    if (re) re.onclick = function () { browseSource({ source: b.source, classId: b.classId, className: b.className, page: b.page }); };
  }

  /** 深链要的源可能还没注册（模块源要等子服务起来），先记着，源出现再开。 */
  var PENDING_OPEN = params.get('open') || '';

  function applyDeepLink() {
    if (!PENDING_OPEN || PENDING_OPEN.indexOf('|') < 0) return;
    var pair = PENDING_OPEN.split('|');
    var srcMeta = S.sources.filter(function (s) { return s.id === pair[0]; })[0];
    if (!srcMeta) return;
    PENDING_OPEN = '';
    if (srcMeta.mediaType === 'video') {
      // 前端只保留阅读与音乐；影视由 T4/DSPlayer 壳子直接消费。
      PENDING_OPEN = '';
      return;
    }
    S.read.source = pair[0];
    renderSources('read', S.sources.filter(function (s) { return ['novel', 'comic', 'audio', 'rss'].indexOf(s.mediaType) >= 0; }));
    switchTab('read');
    paintReadMode('search');
    openReadDetail({ sourceId: pair[0], id: pair[1], title: '' });
  }

  /* ---------------- 阅读 ---------------- */
  function readItemsHtml(items, source) {
    return '<div class="grid">' + items.map(function (it, i) {
      var from = it.sourceName || (S.sources.filter(function (s) { return s.id === it.sourceId; })[0] || {}).name || '';
      var sub = [it.author || it.kind || '', from].filter(Boolean).join(' · ');
      return '<div class="card" data-i="' + i + '"><div class="cover">' + coverImg(it.cover, '书') + '</div>' +
        '<div class="meta"><b>' + esc(it.title) + '</b><span>' + esc(sub) + '</span></div></div>';
    }).join('') + '</div>';
  }

  function bindReadCards(items) {
    $('#readBody').onclick = function (e) {
      var c = e.target.closest('.card');
      if (c) openReadDetail(items[Number(c.dataset.i)]);
    };
  }

  // 单源搜不到时，优先挑这些口碑源换着搜；名字对不上就按列表顺位补足。
  var READ_ALT_NAMES = ['觅涯', '山海', '笔趣阁', '红袖招', '九怀', '爱书', '盐选', '点点', '推书', '七猫'];
  function readAltSources() {
    var reads = S.sources.filter(function (s) { return ['novel', 'comic', 'audio', 'rss'].indexOf(s.mediaType) >= 0 && s.id !== S.read.source; });
    var out = [];
    READ_ALT_NAMES.forEach(function (n) {
      var hit = reads.filter(function (s) { return String(s.name || '').indexOf(n) >= 0; })[0];
      if (hit && out.indexOf(hit) < 0) out.push(hit);
    });
    reads.forEach(function (s) { if (out.length < 5 && out.indexOf(s) < 0) out.push(s); });
    return out.slice(0, 5);
  }

  function readEmpty(q, why, noAlt) {
    var alts = noAlt ? [] : readAltSources();
    var act = alts.length ? '<button class="btn primary" id="readAlt">换 ' + alts.length + ' 个源再搜</button>' : '';
    $('#readBody').innerHTML = viewEmpty('没搜到', why || '当前源没有结果，可以换几个源再试', 'read', act);
    var b = $('#readAlt');
    if (b) b.onclick = function () { searchReadAlternates(q, alts); };
  }

  function showReadSearching(q) {
    var alts = readAltSources();
    var act = alts.length ? '<button class="btn" id="readAltNow">换 ' + alts.length + ' 个源并行搜</button>' : '';
    $('#readBody').innerHTML = viewEmpty('搜索中…', esc(q), 'read', act);
    var b = $('#readAltNow');
    if (b) b.onclick = function () { searchReadAlternates(q, alts); };
  }

  /* ---------------- 发现页 ---------------- */
  function paintReadMode(mode) {
    $('#view-read').dataset.mode = mode;
    $$('#readSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.mode === mode); });
  }

  function setReadMode(mode, opts) {
    opts = opts || {};
    mode = mode === 'search' ? 'search' : 'discover';
    S.read.mode = mode;
    paintReadMode(mode);
    if (mode === 'discover') {
      if (opts.render !== false) loadDiscover();
      return;
    }
    if (opts.render === false) return;
    if ($('#readQ').value.trim()) searchRead(); else showReadHome();
  }

  function discoverSkeleton() {
    var cards = '';
    for (var i = 0; i < 5; i++) cards += '<div class="book"><div class="bcover sk"></div><b class="sk"></b><span class="sk"></span></div>';
    return '<div class="discover loading">' +
      '<div class="discover-head"><div><span class="eyebrow">DISCOVER</span><h1>今天读点什么</h1><p>正在从口碑书源拼书架…</p></div></div>' +
      '<div class="feature"><div class="feature-cover sk"></div><div class="feature-copy">' +
      '<div class="sk" style="width:74px;height:12px"></div><div class="sk" style="width:58%;height:27px;margin-top:13px"></div>' +
      '<div class="sk" style="width:42%;height:11px;margin-top:10px"></div><div class="sk" style="width:84%;height:11px;margin-top:16px"></div>' +
      '</div></div>' +
      '<div class="shelf"><div class="shelf-h"><h2>书架</h2><span class="sk" style="width:72px;height:10px"></span></div><div class="shelf-row">' + cards + '</div></div>' +
      '</div>';
  }

  function loadDiscover(force, page) {
    page = Math.max(1, Number(page) || 1);
    // 第一页命中十分钟缓存时直接复用；已翻到的页数要保留，不能把 state 重置成 1。
    if (page === 1 && !force && S.read.discover && Date.now() - S.read.discoverAt < 10 * 60_000) {
      if (!S.read.discoverPage) S.read.discoverPage = 1;
      S.read.discoverHasMore = Boolean(S.read.discover.hasMore);
      renderDiscover(S.read.discover);
      setTimeout(maybeDiscoverMore, 80);
      return;
    }
    if (S.read.discoverLoading) return;
    S.read.discoverLoading = true;
    var body = $('#readBody');
    if (page === 1) {
      S.read.discover = null;
      S.read.discoverPage = 0;
      S.read.discoverHasMore = false;
      body.innerHTML = discoverSkeleton();
    } else {
      var more = $('#discoverMore');
      if (more) more.innerHTML = '<span class="discover-more-note">正在加载第 ' + page + ' 页…</span>';
    }
    api('/api/v1/discover', { limit: 12, page: page, refresh: force ? '1' : undefined }, 30000)
      .then(function (d) {
        d = d || {};
        S.read.discoverLoading = false;
        if (page === 1) {
          S.read.discover = d;
          S.read.discoverPage = 1;
        } else {
          S.read.discover = mergeDiscover(S.read.discover, d);
          S.read.discoverPage = page;
        }
        S.read.discoverHasMore = Boolean(d.hasMore);
        S.read.discoverAt = Date.now();
        renderDiscover(S.read.discover, page > 1 ? body.scrollTop : 0);
        setTimeout(maybeDiscoverMore, 80);
      })
      .catch(function (e) {
        S.read.discoverLoading = false;
        if (page === 1) {
          $('#readBody').innerHTML = viewEmpty('书架暂时没拼出来',
            '<span class="err">' + esc(e.message) + '</span><br>可以先用搜索，书源还在线。', 'read',
            '<button class="btn primary" id="discoverSearch">去搜索</button>');
          var b = $('#discoverSearch');
          if (b) b.onclick = function () { setReadMode('search', { render: false }); $('#readQ').focus(); };
          return;
        }
        var more = $('#discoverMore');
        if (more) {
          more.innerHTML = '<button class="btn sm" id="discoverMoreRetry" type="button">第 ' + page + ' 页加载失败，重试</button>';
          var retry = $('#discoverMoreRetry');
          if (retry) retry.onclick = function () { loadDiscover(false, page); };
        }
        toast('下一页加载失败：' + (e.message || '网络错误'));
      });
  }

  /** 自动翻页时把新一页按 section 合并，不重复追加同一本书。 */
  function mergeDiscover(old, next) {
    if (!old || !old.sections) return next || old;
    var sections = old.sections.map(function (s) {
      return Object.assign({}, s, { items: (s.items || []).slice() });
    });
    (next && next.sections || []).forEach(function (ns) {
      var hit = sections.filter(function (s) { return String(s.id) === String(ns.id); })[0];
      if (!hit) {
        sections.push(Object.assign({}, ns, { items: (ns.items || []).slice() }));
        return;
      }
      var seen = {};
      hit.items.forEach(function (it) { seen[(it.title || '') + '|' + (it.author || '')] = 1; });
      (ns.items || []).forEach(function (it) {
        var k = (it.title || '') + '|' + (it.author || '');
        if (!seen[k]) { seen[k] = 1; hit.items.push(it); }
      });
      hit.sub = ns.sub || hit.sub;
      hit.total = ns.total;
    });
    return Object.assign({}, old, next || {}, { sections: sections, featured: old.featured || (next && next.featured) });
  }

  function maybeDiscoverMore() {
    if (S.read.mode !== 'discover' || S.read.discoverLoading || !S.read.discoverHasMore) return;
    var body = $('#readBody');
    if (!body) return;
    // 距离底部 320px 内就预加载下一页；内容不足一屏时也会自动补下一页。
    if (body.scrollHeight - body.scrollTop - body.clientHeight > 320) return;
    loadDiscover(false, (S.read.discoverPage || 1) + 1);
  }

  function maybeMusicMore() {
    if (S.music.mode !== 'search' || S.music.searchMoreLoading || !S.music.searchBoxHasMore) return;
    var body = $('.music-body');
    if (!body) return;
    if (body.scrollHeight - body.scrollTop - body.clientHeight > 320) return;
    loadMoreMusicSearch();
  }

  function discoverBook(it, kind, i) {
    var label = kind === 'comic' ? '漫画' : kind === 'audio' ? '听书' : '小说';
    var cover = it.cover || '';
    var sub = [it.author || '', it.lastChapter || it.remarks || ''].filter(Boolean).join(' · ');
    return '<div class="book" data-kind="' + esc(kind) + '" data-i="' + i + '">' +
      '<div class="bcover bk-kind" data-kind="' + label + '">' + coverImg(cover, label.charAt(0)) + '</div>' +
      '<b>' + esc(it.title) + '</b><span>' + esc(sub) + '</span></div>';
  }

  function renderDiscover(d, keepScroll) {
    d = d || {};
    var keepTop = Number(keepScroll) || 0;
    var sections = (d.sections || []).filter(function (s) { return s.items && s.items.length; });
    var f = d.featured;
    var rec = recentHtml();
    if (!f && !sections.length && !rec) {
      $('#readBody').innerHTML = viewEmpty('书架暂时是空的', '源可能刚好在维护，直接搜书名/作者更快。', 'read',
        '<button class="btn primary" id="discoverSearch">去搜索</button>');
      var b0 = $('#discoverSearch');
      if (b0) b0.onclick = function () { setReadMode('search', { render: false }); $('#readQ').focus(); };
      return;
    }
    var stats = d.stats || {};
    var pageNo = Number(d.page) || 1;
    var metaText = (stats.ok ? stats.ok + ' 个源在线 · ' : '') + (stats.items ? stats.items + ' 本可读' : '') +
      (pageNo > 1 ? ' · 第 ' + pageNo + ' 页' : '');
    var html = '<div class="discover">' +
      '<div class="discover-head"><div><span class="eyebrow">DISCOVER</span><h1>今天读点什么</h1>' +
      '<p>小说、漫画、听书，一次从口碑源里捞上来。</p></div><div class="d-meta">' +
      '<span class="stat">' + esc(metaText) + '</span>' +
      '<button class="d-refresh" id="discoverRefresh">换一批</button></div></div>' +
      rec;
    if (f) {
      var fcover = f.cover || '';
      var fmeta = [f.sourceName, f.author, f.lastChapter || f.remarks].filter(Boolean).join(' · ');
      html += '<div class="feature" id="discoverFeature" role="button" tabindex="0">' +
        '<div class="feature-cover">' + coverImg(fcover, '书') + '</div>' +
        '<div class="feature-copy"><span class="feature-badge">' + esc(f.badge || '编辑精选') + '</span>' +
        '<h2>' + esc(f.title) + '</h2><div class="fmeta">' + esc(fmeta) + '</div>' +
        '<p class="freason">' + esc(f.reason || '打开就能读的一本。') + '</p>' +
        '<div class="fbtns"><button class="btn primary" id="featureStart">查看详情</button>' +
        '<button class="btn ghost" id="featureRefresh">换一本</button></div></div></div>';
    }
    sections.forEach(function (s) {
      var kind = s.kind || s.id;
      html += '<section class="shelf" id="shelf-' + esc(s.id) + '"><div class="shelf-h"><h2>' + esc(s.name || '书架') + '</h2>' +
        '<span>' + esc(s.sub || (s.items.length + ' 本')) + '</span></div><div class="shelf-row">' +
        s.items.map(function (it, i) { return discoverBook(it, kind, i); }).join('') + '</div></section>';
    });
    html += '<div class="discover-foot"><span class="d-note">内容来自已启用的纯净源，封面走本机代理；源站维护时换一批即可。</span>' +
      '<button class="btn sm" id="discoverSearch">直接搜索</button></div>';
    if (d.hasMore) {
      html += '<div class="discover-more" id="discoverMore"><button class="btn sm" id="discoverMoreBtn" type="button">加载更多</button></div>';
    } else if (pageNo > 1) {
      html += '<div class="discover-more" id="discoverMore"><span class="discover-more-note">已经到底了</span></div>';
    }
    html += '</div>';
    $('#readBody').innerHTML = html;

    var body = $('#readBody');
    function openFeature() { if (f) openReadDetail(f); }
    var feat = $('#discoverFeature');
    if (feat) {
      feat.onclick = function (e) { if (!e.target.closest('button')) openFeature(); };
      feat.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFeature(); } };
    }
    var fs = $('#featureStart');
    if (fs) fs.onclick = function (e) { e.stopPropagation(); openFeature(); };
    var fr = $('#featureRefresh');
    if (fr) fr.onclick = function (e) { e.stopPropagation(); loadDiscover(true); };
    var rf = $('#discoverRefresh');
    if (rf) rf.onclick = function () { loadDiscover(true); };
    var ds = $('#discoverSearch');
    if (ds) ds.onclick = function () { setReadMode('search', { render: false }); $('#readQ').focus(); };
    var mb = $('#discoverMoreBtn');
    if (mb) mb.onclick = function () { loadDiscover(false, pageNo + 1); };
    body.onclick = function (e) {
      if (e.target.closest('[data-recent-clear]')) {
        try { localStorage.removeItem('wy-recent'); } catch (_) {}
        postApi('/api/v1/shelf', { clear: true });
        renderDiscover(S.read.discover || {});
        return;
      }
      var rec = e.target.closest('.recent-book');
      if (rec) {
        var r = recentList()[Number(rec.dataset.recent)];
        if (r) openReadDetail({ sourceId: r.source, id: r.id, title: r.title, cover: r.cover, author: r.author }, r.chapter);
        return;
      }
      var book = e.target.closest('.book');
      if (!book) return;
      var shelf = book.closest('.shelf');
      var id = (shelf && shelf.id || '').replace('shelf-', '');
      var sec = sections.filter(function (s) { return String(s.id) === id; })[0];
      if (sec && sec.items[Number(book.dataset.i)]) openReadDetail(sec.items[Number(book.dataset.i)]);
    };
    if (keepTop) body.scrollTop = keepTop;
  }

  function renderReadSearch() {
    var st = S.read.search;
    var srcName = st.source ? ((readSourceMeta(st.source) || {}).name || st.source) : '全部源';
    var html = '<div class="search-read"><div class="search-read-head"><div>' +
      '<span class="eyebrow">SEARCH / ' + esc(srcName) + '</span>' +
      '<h2>“' + esc(st.q) + '”</h2><p>第 ' + st.page + ' 页 · 已显示 ' + st.items.length + ' 本' + (st.partial ? ' · 部分源未在时限内返回' : '') + '</p></div>' +
      '<button class="btn sm" id="readSearchAgain" type="button">重新搜</button></div>' +
      readItemsHtml(st.items, st.source) +
      '<div class="pager"><span class="pager-n">第 ' + st.page + ' 页</span>' +
      '<button class="btn sm" id="readSearchMore" type="button"' + (st.hasMore ? '' : ' disabled') + '>加载更多</button></div></div>';
    $('#readBody').innerHTML = html;
    bindReadCards(st.items);
    var more = $('#readSearchMore');
    if (more) more.onclick = function () { searchRead(st.page + 1); };
    var again = $('#readSearchAgain');
    if (again) again.onclick = function () { searchRead(1, true); };
  }

  function searchRead(page, force) {
    var q = $('#readQ').value.trim();
    if (!q) return showReadHome();
    page = Math.max(1, Number(page) || 1);
    if (page === 1 || force) showReadSearching(q);
    var source = S.read.source || '';
    api('/api/v1/search', { wd: q, source: source || undefined, limit: 24, page: page, fast: source ? undefined : 1 }, 9000)
      .then(function (d) {
        var items = (d.items || []).map(function (it) {
          return Object.assign({}, it, { sourceId: it.sourceId || source || undefined });
        });
        S.read.mode = 'search';
        if (page === 1) {
          S.read.search = { q: q, page: 1, source: source, items: items, partial: Boolean(d.partial), hasMore: d.hasMore === undefined ? items.length >= 24 : Boolean(d.hasMore) };
        } else {
          var seen = {};
          S.read.search.items.forEach(function (x) { seen[(x.title || '') + '|' + (x.author || '')] = 1; });
          items.forEach(function (x) {
            var k = (x.title || '') + '|' + (x.author || '');
            if (!seen[k]) { seen[k] = 1; S.read.search.items.push(x); }
          });
          S.read.search.page = page;
          S.read.search.hasMore = d.hasMore === undefined ? items.length >= 24 : Boolean(d.hasMore);
        }
        S.read.items = S.read.search.items;
        if (!S.read.items.length) {
          // 抖音短剧不是“没内容”，而是上游要求登录态；把原因说清楚，别让用户以为源坏了
          var why = '';
          if (/hongguo|抖音短剧/i.test(source)) {
            why = '这个源要先导入抖音登录 Cookie：打开「手机扫码助手」扫码，再回来搜索。首页不需要登录，所以能看但搜不到。';
          }
          return readEmpty(q, why);
        }
        renderReadSearch();
      })
      .catch(function (e) {
        if (page === 1) $('#readBody').innerHTML = viewEmpty('搜索失败', '<span class="err">' + esc(e.message) + '</span><br>全部源聚合会慢，换单个书源再搜会更快。', 'read',
          '<button class="btn primary" id="readSearchFallback">换书源再搜</button>');
        else $('#readBody').insertAdjacentHTML('beforeend', '<div class="empty" style="padding:18px"><span class="err">第 ' + page + ' 页失败：' + esc(e.message) + '</span></div>');
        var fb = $('#readSearchFallback');
        if (fb) fb.onclick = function () { var el = document.getElementById('readPick'); if (el) el.focus(); };
      });
  }

  function searchReadAlternates(q, alts) {
    if (!alts || !alts.length) return;
    $('#readBody').innerHTML = viewEmpty('换源搜索中…', alts.map(function (s) { return s.name || s.id; }).join(' / '), 'read');
    Promise.all(alts.map(function (s) {
      return api('/api/v1/search', { wd: q, source: s.id, limit: 8 }, 6000)
        .then(function (d) { return d.items || []; })
        .catch(function () { return []; });
    })).then(function (groups) {
      var seen = {};
      var items = [];
      groups.forEach(function (arr) {
        arr.forEach(function (it) {
          var k = (it.title || '') + '|' + (it.author || '');
          if (!it.title || seen[k]) return;
          seen[k] = 1; items.push(it);
        });
      });
      S.read.items = items;
      S.read.search = { q: q, page: 1, source: S.read.source, items: items, hasMore: false };
      S.read.mode = 'search';
      if (!items.length) return readEmpty(q, '这几个源也没有，换个关键词，或点上面的书源下拉换一个源', true);
      renderReadSearch();
    });
  }

  function showReadHome() {
    S.read.detail = null;
    if (!S.read.source) { S.read.mode = 'discover'; paintReadMode('discover'); return loadDiscover(); }
    browseSource({ source: S.read.source, page: 1 });
  }

  function openReadDetail(item, at) {
    var body = $('#readBody');
    // 从“继续阅读”进来时，先把当前源切过去：详情和正文都按这个源取，
    // 否则下拉里还停在另一个源，翻两章就会出现“换源失败”。
    if (item.sourceId) S.read.source = item.sourceId;
    body.innerHTML = viewEmpty('打开中…', esc(item.title));
    api('/api/v1/detail', { source: item.sourceId || S.read.source, id: item.id })
      .then(function (d) {
        S.read.detail = d;
        S.read.chapter = -1;
        var chapters = d.chapters || [];
        var sourceId = d.sourceId || S.read.source;
        // 同一本书上次读到哪一章：详情页默认把主按钮变成「继续第 N 章」，
        // 但不自动跳进去，用户仍然可以先看简介/目录。
        var last = recentList().filter(function (x) { return x.key === sourceId + '|' + d.id; })[0];
        var resumeAt = last && Number(last.chapter) >= 0
          ? Math.min(Number(last.chapter), Math.max(0, chapters.length - 1))
          : -1;
        var startAt = (at !== undefined && at !== null && Number(at) >= 0)
          ? Math.min(Number(at), Math.max(0, chapters.length - 1))
          : resumeAt;
        // 聚合搜索合并过同作品时，详情页直接给一个换源入口；每个源带自己的条目 ID
        var alts = (item.sources || []).filter(function (x) { return x && x.id && x.itemId; });
        var switchHtml = alts.length > 1 ? '<select class="src-pick" id="rdSwitch" aria-label="换源打开">' +
          alts.map(function (x) {
            return '<option value="' + esc(x.id) + '" data-item="' + esc(x.itemId) + '"' +
              (x.id === (item.sourceId || S.read.source) ? ' selected' : '') + '>' + esc(x.name || x.id) + '</option>';
          }).join('') + '</select>' : '';
        var srcName = (d.sourceName || (readSourceMeta(d.sourceId || S.read.source) || {}).name || '');
        var metaText = [d.author, d.kind, d.status].filter(Boolean).join(' · ');
        body.innerHTML =
          '<div class="detail">' +
          '<div class="detail-hero"><div class="poster">' + coverImg(d.cover, '书') + '</div>' +
          '<div class="detail-copy"><div class="detail-top">' +
          '<span class="badge-src">' + esc(srcName || '书源') + '</span>' +
          '<span class="badge-len">' + (chapters.length ? chapters.length + ' 章' : '单页') + '</span></div>' +
          '<h2>' + esc(d.title || item.title) + '</h2>' +
          '<div class="sub">' + esc(metaText || '作者/状态未标注') + '</div>' +
          '<div class="detail-actions">' +
          '<button class="btn primary" id="rdStart" type="button">' +
          (chapters.length ? (startAt > 0 ? '继续第 ' + (startAt + 1) + ' 章' : (last ? '继续阅读' : '开始阅读')) : '直接打开') + '</button>' +
          '<button class="btn sm" id="rdAddShelf" type="button">加入书架</button>' + switchHtml +
          '<button class="btn sm ds-only hidden" id="rdDsShelf" type="button">DSPlayer 书架</button>' +
          '</div></div></div>' +
          '<p class="intro">' + esc(d.intro || '暂无简介') + '</p>' +
          (chapters.length ? '<div class="chapter-head"><b>目录</b><span>' + chapters.length + ' 章 · 点章直接读</span></div>' +
            '<div class="episodes" id="rdChs">' + chapters.map(function (c, i) {
              return '<button class="ep" data-i="' + i + '"><i>' + String(i + 1).padStart(2, '0') + '</i><span>' + esc(c.title || ('第 ' + (i + 1) + ' 章')) + '</span></button>';
            }).join('') + '</div>' : '') +
          '</div>';
        $('#rdStart').onclick = function () { openChapter(startAt >= 0 ? startAt : 0); };
        var sw = $('#rdSwitch');
        if (sw) sw.onchange = function () {
          var opt = sw.options[sw.selectedIndex];
          if (!opt) return;
          openReadDetail({ sourceId: opt.value, id: opt.dataset.item, title: item.title, sources: item.sources });
        };
        var add = $('#rdAddShelf');
        if (add) add.onclick = function () {
          add.disabled = true;
          var local = function (msg) {
            rememberRead();
            add.textContent = '已加入';
            add.disabled = true;
            toast(msg || (TOKEN ? '已加入书架' : '已加入本机书架'));
          };
          // 壳内优先写 DSPlayer 书柜；桥不存在/旧版壳子时退回本机书架。
          addDsShelf(d).then(function (ok) {
            if (ok) { rememberRead(); add.textContent = '已加入'; add.disabled = true; return; }
            add.disabled = false;
            local(dsBridge() ? '已存本机书架；DSPlayer 书架需在详情页点收藏' : '');
          });
        };
        var dss = $('#rdDsShelf');
        if (dss) {
          if (dsBridge()) dss.classList.remove('hidden');
          dss.onclick = function () { openDsShelf(); };
        }
        var chs = $('#rdChs');
        if (chs) chs.onclick = function (e) {
          var b = e.target.closest('.ep');
          if (b) openChapter(Number(b.dataset.i));
        };
        // 续读：目录拿到后直接回到上次那一章；没有目录就按单页打开。
        if (at !== undefined && at !== null && Number(at) >= 0) {
          openChapter(chapters.length ? Math.min(Number(at), chapters.length - 1) : 0);
        }
      })
      .catch(function (e) { body.innerHTML = viewEmpty('详情失败', '<span class="err">' + esc(e.message) + '</span>'); });
  }

  function readPosKey() {
    var d = S.read.detail;
    if (!d) return '';
    return (d.sourceId || S.read.source) + '|' + (d.id || '') + '|' + S.read.chapter;
  }

  function readPosMap() {
    try { return JSON.parse(localStorage.getItem('wy-read-pos') || '{}') || {}; } catch (e) { return {}; }
  }

  function recentList() {
    try {
      var list = JSON.parse(localStorage.getItem('wy-recent') || '[]');
      return Array.isArray(list) ? list.filter(function (x) { return x && x.id && x.title; }) : [];
    } catch (e) { return []; }
  }

  /** 服务端书架：跨设备共用最近阅读；本机 localStorage 仍是离线兜底。 */
  function loadShelf() {
    if (!TOKEN) return Promise.resolve();
    return api('/api/v1/shelf').then(function (data) {
      if (!data || !Array.isArray(data.items)) return;
      var local = recentList();
      var merged = data.items.concat(local).filter(function (x, i, arr) {
        return x && x.key && arr.findIndex(function (y) { return y.key === x.key; }) === i;
      }).sort(function (a, b) { return (b.at || 0) - (a.at || 0); }).slice(0, 12);
      try { localStorage.setItem('wy-recent', JSON.stringify(merged)); } catch (e) { /* 无痕模式忽略 */ }
      var progress = data.progress || {};
      var pos = readPosMap();
      Object.keys(progress).forEach(function (k) {
        if (!pos[k] || (progress[k].at || 0) > (pos[k].at || 0)) pos[k] = progress[k];
      });
      try { localStorage.setItem('wy-read-pos', JSON.stringify(pos)); } catch (e) { /* 无痕模式忽略 */ }
    }).catch(function () { /* 服务端书架不可用不影响本地阅读 */ });
  }

  function syncShelf(item) {
    if (!TOKEN || !item) return;
    postApi('/api/v1/shelf', { item: item });
  }

  function syncProgress(key, value) {
    if (!TOKEN || !key || !value) return;
    var body = {};
    body[key] = value;
    postApi('/api/v1/shelf', { progress: body });
  }


  function rememberRead() {
    var d = S.read.detail;
    if (!d || !d.id) return;
    var source = d.sourceId || S.read.source;
    var key = source + '|' + d.id;
    var chapter = S.read.chapter;
    var chapters = d.chapters || [];
    var ch = chapters[chapter] || null;
    var list = recentList().filter(function (x) { return x.key !== key; });
    var row = {
      key: key,
      source: source,
      id: d.id,
      title: d.title || '未命名',
      author: d.author || '',
      cover: d.cover || '',
      kind: S.read.readingType || '',
      chapter: chapter,
      chapterTitle: (ch && ch.title) || (chapter >= 0 ? '第 ' + (chapter + 1) + ' 章' : ''),
      total: chapters.length,
      at: Date.now()
    };
    list.unshift(row);
    try { localStorage.setItem('wy-recent', JSON.stringify(list.slice(0, 12))); } catch (e) { /* 无痕模式写不进去就算了 */ }
    syncShelf(row);
  }

  function recentHtml() {
    var list = recentList().slice(0, 8);
    if (!list.length) return '';
    return '<div class="recent"><div class="recent-h"><b>接着上次读</b><span class="recent-meta">' + list.length + ' 本 · ' + (TOKEN ? '书架同步' : '本机记录') + '<button class="recent-clear" type="button" data-recent-clear>清空</button></span></div>' +
      '<div class="recent-row">' + list.map(function (x, i) {
        var sub = x.chapterTitle || (x.chapter >= 0 ? '读到第 ' + (x.chapter + 1) + ' 章' : '上次打开');
        return '<button class="recent-book" type="button" data-recent="' + i + '">' +
          '<em>' + coverImg(x.cover, '书') + '</em>' +
          '<span><b>' + esc(x.title) + '</b><span>' + esc(sub) + '</span>' +
          '<strong>' + esc(x.chapter >= 0 ? '继续第 ' + (x.chapter + 1) + ' 章' : '继续阅读') + '</strong></span></button>';
      }).join('') + '</div></div>';
  }

  function saveReadPos() {
    if (S.read.readingType !== 'text' || S.read.restoring) return;
    var key = readPosKey();
    if (!key) return;
    var sc = $('#rdScroll');
    var max = sc.scrollHeight - sc.clientHeight;
    var map = readPosMap();
    var entry = { pct: max > 0 ? Math.min(1, sc.scrollTop / max) : 0, at: Date.now() };
    map[key] = entry;
    var keys = Object.keys(map).sort(function (a, b) { return (map[b].at || 0) - (map[a].at || 0); }).slice(0, 40);
    var out = {};
    keys.forEach(function (k) { out[k] = map[k]; });
    try { localStorage.setItem('wy-read-pos', JSON.stringify(out)); } catch (e) { /* 无痕模式写不进去就算了 */ }
    syncProgress(key, entry);
  }

  function restoreReadPos() {
    if (S.read.readingType !== 'text') return;
    var p = readPosMap()[readPosKey()];
    if (!p || !p.pct) return;
    S.read.restoring = 1;
    var apply = function () {
      var sc = $('#rdScroll');
      sc.scrollTop = p.pct * Math.max(0, sc.scrollHeight - sc.clientHeight);
    };
    requestAnimationFrame(apply);
    setTimeout(apply, 420);
    setTimeout(function () { S.read.restoring = 0; updateReadProgress(); }, 700);
  }

  function updateReadProgress() {
    var sc = $('#rdScroll');
    var bar = $('#rdProgress');
    var page = $('#rdPage');
    if (!sc || !bar || !page) return;
    var max = sc.scrollHeight - sc.clientHeight;
    var pct = max > 0 ? Math.min(1, Math.max(0, sc.scrollTop / max)) : 1;
    bar.style.width = (pct * 100).toFixed(1) + '%';
    if (S.read.readingType === 'audio') { page.textContent = '音频'; return; }
    if (S.read.readingType === 'comic') {
      var pages = $$('.comic-page', sc);
      if (!pages.length) { page.textContent = '0%'; return; }
      // 图片还没量出高度时先停在第一页，别把整章都算成「已读完」。
      var sized = pages.filter(function (p) { return p.getBoundingClientRect().height > 1; });
      if (!sized.length) { page.textContent = '第 1 / ' + pages.length + ' 页'; return; }
      var y = sc.getBoundingClientRect().top + sc.clientHeight * 0.28;
      var idx = 1;
      pages.forEach(function (p, i) { if (p.getBoundingClientRect().top <= y) idx = i + 1; });
      page.textContent = '第 ' + idx + ' / ' + pages.length + ' 页';
      return;
    }
    page.textContent = Math.round(pct * 100) + '%';
  }

  function syncReaderNav() {
    var n = ((S.read.detail && S.read.detail.chapters) || []).length;
    var prev = $('#rdPrev');
    var next = $('#rdNext');
    prev.disabled = S.read.chapter <= 0;
    next.disabled = n ? S.read.chapter + 1 >= n : true;
    prev.textContent = '上一章';
    next.textContent = '下一章';
  }

  function closeToc() {
    var mask = $('#rdTocMask');
    if (mask) mask.classList.add('hidden');
    document.body.style.overflow = '';
  }

  function renderTocList(chapters, query) {
    var list = $('#rdTocList');
    if (!list) return;
    var kw = String(query || '').trim().toLowerCase();
    var rows = chapters.map(function (c, i) {
      return { c: c, i: i, title: c.title || ('第 ' + (i + 1) + ' 章') };
    }).filter(function (x) { return !kw || x.title.toLowerCase().indexOf(kw) >= 0; });
    var n = $('#rdTocN');
    if (n) n.textContent = chapters.length ? (kw ? '匹配 ' + rows.length + ' 章' : chapters.length + ' 章') : '暂无目录';
    if (!chapters.length) {
      list.innerHTML = '<div class="rd-toc-empty">这条源没有目录，直接用底部按钮翻页。</div>';
      return;
    }
    if (!rows.length) {
      list.innerHTML = '<div class="rd-toc-empty">没有匹配的章节，换个关键词试试。</div>';
      return;
    }
    list.innerHTML = rows.map(function (x) {
      return '<button class="rd-toc-item' + (x.i === S.read.chapter ? ' on' : '') + '" type="button" data-i="' + x.i + '">' +
        '<i>' + (x.i + 1) + '</i><span>' + esc(x.title) + '</span></button>';
    }).join('');
    list.onclick = function (e) {
      var b = e.target.closest('.rd-toc-item');
      if (!b) return;
      closeToc();
      openChapter(Number(b.dataset.i));
    };
  }

  function openToc() {
    var mask = $('#rdTocMask');
    var list = $('#rdTocList');
    var q = $('#rdTocQ');
    if (!mask || !list) return;
    var chapters = (S.read.detail && S.read.detail.chapters) || [];
    if (q) {
      q.value = '';
      q.oninput = function () { renderTocList(chapters, q.value); };
    }
    renderTocList(chapters, '');
    mask.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    var cur = list.querySelector('.rd-toc-item.on');
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'center' });
  }

  function openChapter(index) {
    var d = S.read.detail;
    if (!d) return;
    closeToc();
    saveReadPos();
    var chapters = d.chapters || [];
    var ch = chapters[index];
    if (!ch) {
      // 没有目录的源（单页/整本）：直接把详情 id 当正文地址
      ch = { id: d.tocUrl || d.id, title: d.title };
      index = 0;
    }
    S.read.chapter = index;
    S.read.pages = 0;
    rememberRead();
    var reader = $('#reader');
    reader.classList.remove('hidden');
    $('#rdTitle').textContent = (d.title ? d.title + ' · ' : '') + (ch.title || '');
    $('#rdSub').textContent = chapters.length ? ('第 ' + (index + 1) + ' / ' + chapters.length + ' 章 · 加载中') : '加载中…';
    $('#rdBody').innerHTML = '<div class="reader-loading"><i></i><span>正在取正文…</span></div>';
    $('#rdScroll').scrollTop = 0;
    $('#rdProgress').style.width = '0%';
    $('#rdPage').textContent = '0%';
    syncReaderNav();

    api('/api/v1/content', { source: d.sourceId || S.read.source, id: ch.id, index: index, title: ch.title || '' })
      .then(function (c) {
        var rawType = String(c.type || '');
        var imgs = (c.images || []).map(function (im) {
          return typeof im === 'string' ? im : (im && (im.url || im.src));
        }).filter(Boolean);
        // 漫画源有两种返回：type=image（图集）或 type=comic；只有图没有正文也按漫画处理。
        var isComic = rawType === 'image' || rawType === 'comic' || (imgs.length > 0 && !String(c.text || '').trim());
        var isAudio = !isComic && (rawType === 'audio' || /\.(mp3|m4a|aac|flac|ogg|wav)(\?|$)/i.test(String(c.url || '')));
        var kind = isComic ? 'comic' : (isAudio ? 'audio' : 'text');
        S.read.readingType = kind;
        rememberRead();
        reader.classList.toggle('comic', kind === 'comic');
        var body = $('#rdBody');
        if (kind === 'comic') {
          S.read.pages = imgs.length;
          body.innerHTML = imgs.length
            ? '<div class="comic-strip">' + imgs.map(function (u, i) {
              return '<figure class="comic-page" data-i="' + i + '"><img loading="lazy" decoding="async" src="' + esc(proxyImg(u, d.sourceId)) + '" alt="第 ' + (i + 1) + ' 页"></figure>';
            }).join('') + '</div><div class="comic-end">— 本章完 · ' + imgs.length + ' 页 —</div>'
            : '<div class="reader-blank"><b>这一章没有图片</b><span>源可能只给了文字页，返回目录换一章试试。</span></div>';
          $('#rdSub').textContent = '漫画 · ' + (imgs.length ? imgs.length + ' 页' : '暂无图片');
          // 图片加载会改变页面高度：每张落地后都重算一次页码，避免一进来就显示「第 4 / 4 页」。
          $$('.comic-page img', body).forEach(function (img) {
            if (img.complete) return;
            img.addEventListener('load', function () { requestAnimationFrame(updateReadProgress); }, { once: true });
          });
        } else if (kind === 'audio') {
          body.innerHTML = '<h1>' + esc(c.title || ch.title || '') + '</h1>' +
            '<div class="audio-bar"><audio controls autoplay src="' + esc(proxyMedia(c.url, d.sourceId)) + '"></audio></div>' +
            '<div class="hint" style="margin-top:12px">' + esc(c.text || '') + '</div>';
          $('#rdSub').textContent = '听书 · 正在播放';
        } else {
          var srcText = (c.html && /<\/(p|div|h\d|li)>|<br\s*\/?>/i.test(c.html)) ? c.html : (c.text || c.html || '');
          var text = String(srcText)
            .replace(/<(br|\/p|\/div|\/h\d|\/li)\b[^>]*>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&quot;/gi, '"')
            .replace(/\r/g, '\n')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          var paras = text.split(/\n+/).filter(function (p) { return p.trim(); });
          var chars = text.replace(/\s/g, '').length;
          body.innerHTML = '<h1>' + esc(c.title || ch.title || '') + '</h1>' +
            '<div class="chapter-meta">' + (chapters.length ? '第 ' + (index + 1) + ' / ' + chapters.length + ' 章' : '正文') +
            (chars ? ' · ' + chars.toLocaleString() + ' 字' : '') + '</div>' +
            (paras.length ? paras.map(function (p) { return '<p>' + esc(p) + '</p>'; }).join('') : '<p>这一章是空的</p>');
          $('#rdSub').textContent = (chapters.length ? '第 ' + (index + 1) + ' / ' + chapters.length + ' 章' : '正文') + (chars ? ' · ' + chars.toLocaleString() + ' 字' : '');
        }
        syncReaderNav();
        requestAnimationFrame(updateReadProgress);
        if (kind === 'text') restoreReadPos();
      })
      .catch(function (e) {
        reader.classList.remove('comic');
        S.read.readingType = '';
        $('#rdBody').innerHTML = viewEmpty('正文失败', '<span class="err">' + esc(e.message) + '</span>');
        $('#rdSub').textContent = '加载失败';
      });
  }

  /**
   * 播放地址：自家出口（/jdd/play 302、/m/...、/proxy）直接给播放器，
   * 只有外站直链才套 /proxy 补 Referer——把自家地址再代理一遍会被「拒内网」挡住。
   */
  function proxyMedia(url, source) {
    if (!url) return '';
    if (url.indexOf('http') !== 0) return url;
    try {
      var u = new URL(url, location.origin);
      if (u.origin === location.origin) return withProxyToken(u.pathname + u.search);
    } catch (e) { /* 交给下面的代理 */ }
    return proxyImg(url, source);
  }

  /* ---------------- 音乐（LX 的 Subsonic 出口） ---------------- */
  var SUB = { user: localStorage.getItem('wy-sub-user') || 'wanyuan', pass: localStorage.getItem('wy-sub-pass') || 'wanyuan' };
  var MUSIC_VOL = Math.max(0, Math.min(100, Number(localStorage.getItem('wy-vol') || 80)));
  var AUDIO = null;

  var ICONS = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.6v12.8L19 12z"></path></svg>',
    pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="5" width="3.6" height="14" rx="1.2"></rect><rect x="13.4" y="5" width="3.6" height="14" rx="1.2"></rect></svg>',
    prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5v14M18 6l-8 6 8 6z"></path></svg>',
    next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 5v14M6 6l8 6-8 6z"></path></svg>',
    heart: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20s-7.2-4.5-9.1-8.7C1.4 7.6 3.6 5 6.7 5c2 0 3.4 1.1 4.3 2.3C12 6.1 13.4 5 15.4 5c3.1 0 5.3 2.6 3.8 6.3C19.2 15.5 12 20 12 20z"></path></svg>'
  };

  function subUrl(method, query) {
    var u = new URL('/m/music/rest/' + method + '.view', location.origin);
    u.searchParams.set('u', SUB.user);
    u.searchParams.set('p', SUB.pass);
    u.searchParams.set('v', '1.16.1');
    u.searchParams.set('c', 'wanyuan-web');
    u.searchParams.set('f', 'json');
    if (TOKEN) u.searchParams.set('token', TOKEN);
    Object.keys(query || {}).forEach(function (k) { if (query[k] !== undefined && query[k] !== '') u.searchParams.set(k, query[k]); });
    return u.toString();
  }

  function subApi(method, query) {
    return fetch(subUrl(method, query)).then(function (r) { return r.json(); }).then(function (j) {
      var res = j['subsonic-response'];
      if (!res) throw new Error('音乐服务没有返回 Subsonic 数据');
      if (res.status !== 'ok') throw new Error((res.error && res.error.message) || '音乐接口失败');
      return res;
    });
  }

  /** 模块出口 /m/... 也要带主服务口令；音频标签不会自己加。 */
  function withModuleToken(url) {
    if (!url || !TOKEN) return url;
    if (url.indexOf('/m/') !== 0) return url;
    try {
      var u = new URL(url, location.origin);
      if (!u.searchParams.get('token')) u.searchParams.set('token', TOKEN);
      return u.pathname + u.search;
    } catch (e) {
      return url;
    }
  }

  /** 一首歌可能有 LX 原始出口和多平台兜底出口；统一在这里决定 audio 的 src。 */
  function streamOf(s) {
    if (!s) return '';
    var alt = s.fallback;
    if (alt && alt.streamPath) return withModuleToken(alt.streamPath);
    if (s.streamPath) return withModuleToken(s.streamPath);
    if (s.provider === 'musicbox') return '';
    return subUrl('stream', { id: s.id, maxBitrate: 320 });
  }

  function musicPing() {
    $('#musicTip').textContent = '正在连同步曲库…';
    subApi('ping').then(function () {
      $('#musicTip').textContent = '同步曲库 · ' + SUB.user;
      if (S.music.mode === 'board') { loadBoards(); loadRecommend(); }
      else if (!S.music.songs.length) $('#musicList').innerHTML = '<div class="empty"><b>搜一首歌</b><span>输入歌名或歌手，回车开始</span></div>';
    }).catch(function (e) {
      $('#musicBoard').innerHTML = '<div class="board-empty"><b>同步曲库未就绪</b><span class="err">' + esc(e.message) + '</span></div>';
      api('/api/v1/music/status', {}, 8000).then(function (st) {
        if (st && st.online) $('#musicTip').textContent = '同步曲库未就绪 · 多平台搜索与播放仍可用';
        else $('#musicTip').innerHTML = '<span class="err">音乐服务未就绪：' + esc(e.message) + '</span>';
      }).catch(function () {
        $('#musicTip').innerHTML = '<span class="err">音乐服务未就绪：' + esc(e.message) + '</span>';
      });
    });
  }

  function setMusicMode(mode, render) {
    mode = mode === 'search' ? 'search' : 'board';
    S.music.mode = mode;
    $$('#musicSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.mode === mode); });
    $('#musicBoard').classList.toggle('hidden', mode !== 'board');
    $('#musicList').classList.toggle('hidden', mode === 'board');
    var search = $('#musicSearch');
    if (search) search.classList.toggle('hidden', mode === 'board');
    $('#musicQ').placeholder = '搜歌名 / 歌手，支持试听';
    if (mode === 'search') setTimeout(function () { $('#musicQ').focus(); }, 30);
    if (mode === 'board' && render !== false) loadBoards();
  }

  function boardLabel(name) {
    return String(name || '').replace(/^榜单[·・]\s*/, '');
  }

  function boardDisplay(board) {
    if (board && board.id === 'love') return '我的喜爱';
    return boardLabel(board && board.name);
  }

  function songCover(s) {
    var c = s && (s.coverArt || s.cover || '');
    if (!c) return '';
    if (/^https?:\/\//i.test(c)) return c;
    return subUrl('getCoverArt', { id: c });
  }

  /** 音乐封面统一走本机代理，代理失败再退回图床直连；避免图床 503 时整块空白。 */
  function songCoverMarkup(url, label) {
    if (!url) return '<span class="cover-note">♪</span>';
    var prox = proxyImg(url);
    return '<img src="' + esc(prox) + '" data-fallback="' + esc(url) + '" data-cover="song" data-label="音" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">';
  }

  function qualityOf(s) {
    var q = String((s && (s.fallback && s.fallback.bitrate || s.bitrate || s.suffix)) || '').trim();
    if (q === '-' || q === '0') q = '';
    if (!q && Number(s && s.bitRate) >= 900) q = '无损';
    return q;
  }

  function sourceOf(s) {
    if (s && s.fallback && s.fallback.sourceName) return s.fallback.sourceName;
    if (s && s.sourceName) return s.sourceName;
    var m = String(s && s.id || '').match(/^(kw|kg|tx|wy|mg|qq)_/i);
    return m ? ({ kw: '酷我', kg: '酷狗', tx: 'QQ', wy: '网易', mg: '咪咕', qq: 'QQ' }[m[1].toLowerCase()] || '') : '';
  }

  /** LX 曲目补上 provider：前端后面收藏/歌词/换源都按这个字段分流。 */
  function normalizeLx(s) {
    if (!s || !s.id) return s;
    s.provider = 'lx';
    s.title = s.title || s.name || '';
    if (!s.sourceName) s.sourceName = '曲库';
    return s;
  }

  var SOURCE_LABELS = { auto: '自动', kuwo: '酷我', qq: 'QQ', migu: '咪咕', kugou: '酷狗', netease: '网易', lx: '曲库' };

  function musicSourceLabel(id) {
    return SOURCE_LABELS[id] || id || '自动';
  }

  function paintSourceBtn() {
    var btn = $('#nowSource');
    if (!btn) return;
    var pref = S.music.sourcePref || 'auto';
    btn.disabled = !currentSong();
    btn.querySelector('span').textContent = musicSourceLabel(pref);
    btn.classList.toggle('on', pref !== 'auto');
    var pop = $('#nowSrcPop');
    if (pop) {
      Array.prototype.forEach.call(pop.querySelectorAll('button'), function (b) {
        b.classList.toggle('on', b.getAttribute('data-src') === pref);
      });
    }
  }

  function favKey(s) {    return String((s && s.provider) || 'lx') + '|' + String((s && s.id) || '');
  }

  // musicbox 的曲目 id 是 box_<平台>_<原始ID>，上游歌词接口只认原始 ID。
  // 新搜索结果有 boxId；旧收藏可能没有，按前缀还原一次，避免旧数据继续查不到。
  function boxRawId(s) {
    if (s && s.boxId) return String(s.boxId);
    return String((s && s.id) || '').replace(/^box_[a-z0-9]+_/, '');
  }

  function loadLocalFavs() {
    try {
      var list = JSON.parse(localStorage.getItem('wy-music-fav') || '[]');
      S.music.localFavs = Array.isArray(list) ? list.filter(function (x) { return x && x.id; }) : [];
    } catch (e) {
      S.music.localFavs = [];
    }
    return S.music.localFavs;
  }

  function localFav(s) {
    if (!s || !s.id) return null;
    var key = favKey(s);
    return loadLocalFavs().filter(function (x) { return favKey(x) === key; })[0] || null;
  }

  function isFaved(s) {
    return !!(s && (s.starred || localFav(s)));
  }

  function writeLocalFav(s, on) {
    var list = loadLocalFavs().slice();
    var key = favKey(s);
    list = list.filter(function (x) { return favKey(x) !== key; });
    if (on) {
      var copy = {};
      Object.keys(s).forEach(function (k) {
        if (k === 'fallback') return;
        copy[k] = s[k];
      });
      copy.starred = true;
      copy.favAt = Date.now();
      list.unshift(copy);
    }
    S.music.localFavs = list.slice(0, 200);
    try { localStorage.setItem('wy-music-fav', JSON.stringify(S.music.localFavs)); } catch (e) { /* 无痕模式忽略 */ }
  }

  function trackMeta(s) {
    return [s.artist, s.album].filter(Boolean).join(' · ') || '未知歌手';
  }

  function trackRow(s, i, board) {
    var title = s.title || s.name || '未命名';
    var q = qualityOf(s);
    var src = sourceOf(s);
    return '<div class="' + (board ? 'brow' : 'song') + '" data-i="' + i + '">' +
      '<div class="' + (board ? 'brank' : 'n') + '">' + (board ? (i + 1) : String(i + 1).padStart(2, '0')) + '</div>' +
      '<div class="' + (board ? 'bcover' : 'scover') + '">' + songCoverMarkup(songCover(s), '音') + '</div>' +
      '<div class="' + (board ? 'bt' : 'i') + '"><b title="' + esc(title) + '">' + esc(title) + '</b><span>' + esc(trackMeta(s)) + '</span></div>' +
      '<div class="td">' + (q ? '<i class="qbadge">' + esc(q) + '</i>' : '') + (src ? '<i class="srcbadge">' + esc(src) + '</i>' : '') +
      '<span class="dur">' + fmtDur(s.duration) + '</span></div></div>';
  }

  /** 推荐歌单：来自内置 musicbox 的 /recommend，不依赖 LX 是否登录。 */
  function loadRecommend(force) {
    if (!force && S.music.recs.length && Date.now() - S.music.recsAt < 10 * 60_000) return renderRecRow();
    if (S.music.recLoading) return;
    S.music.recLoading = true;
    api('/api/v1/music/recommend', { limit: 12, refresh: force ? '1' : undefined }, 20000)
      .then(function (d) {
        S.music.recs = (d && d.playlists) || [];
        S.music.recsAt = Date.now();
        S.music.recLoading = false;
        renderRecRow();
      })
      .catch(function () {
        S.music.recLoading = false;
        var host = $('#recRow');
        if (host) host.innerHTML = '';
      });
  }

  function renderRecRow() {
    var host = $('#recRow');
    if (!host) return;
    var recs = S.music.recs || [];
    if (!recs.length) { host.innerHTML = ''; host.classList.add('hidden'); return; }
    host.classList.remove('hidden');
    host.innerHTML = '<div class="rec-head"><div><span class="eyebrow">FOR YOU / PLAYLISTS</span><b>推荐歌单</b></div>' +
      '<button class="rec-refresh" id="recRefresh" type="button">换一批</button></div>' +
      '<div class="rec-row">' + recs.map(function (r, i) {
        var cover = r.cover ? '<img src="' + esc(proxyImg(r.cover)) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '<span class="rec-note">' + esc((r.name || '歌').slice(0, 1)) + '</span>';
        return '<button class="rec-card" type="button" data-ri="' + i + '">' +
          '<span class="rec-cover">' + cover + '<i class="rec-play">' + ICONS.play + '</i></span>' +
          '<b>' + esc(r.name) + '</b><small>' + esc([r.creator, r.sourceName].filter(Boolean).join(' · ')) + '</small></button>';
      }).join('') + '</div>';
    host.onclick = function (e) {
      var refresh = e.target.closest('#recRefresh');
      if (refresh) { loadRecommend(true); return; }
      var card = e.target.closest('.rec-card');
      if (!card) return;
      var r = recs[Number(card.dataset.ri)];
      if (r) loadRecPlaylist(r);
    };
  }

  function loadRecPlaylist(rec) {
    if (!rec) return;
    S.music.recActive = rec.source + '|' + rec.id;
    S.music.recName = rec.name || '推荐歌单';
    S.music.boardPage = 1;
    var sub = $('#boardSub');
    if (sub) sub.textContent = S.music.recName + ' · 正在取歌…';
    var host = $('#boardBody');
    if (host) host.innerHTML = '<div class="board-empty"><b>正在打开歌单…</b><span>' + esc(rec.name) + '</span></div>';
    api('/api/v1/music/playlist', {
      source: rec.source, id: rec.id, name: rec.name,
      cover: rec.cover, creator: rec.creator, link: rec.link
    }, 25000).then(function (d) {
      var songs = uniqueTracks((d && d.songs) || []);
      S.music.songs = songs;
      S.music.index = -1;
      $$('#boardTabs .board-tab').forEach(function (b) { b.classList.remove('on'); });
      if (sub) sub.textContent = S.music.recName + ' · 共 ' + songs.length + ' 首';
      $('#musicTip').textContent = '推荐歌单 · ' + S.music.recName + ' ' + songs.length + ' 首';
      renderBoardBody();
    }).catch(function (e) {
      if (host) host.innerHTML = '<div class="board-empty"><b>歌单没打开</b><span class="err">' + esc(e.message) + '</span></div>';
    });
  }

  function localBoard() {
    return { id: 'local-love', name: '我的喜爱', local: true };
  }

  function loadBoards() {
    if (S.music.boards.length) { renderBoard(); return; }
    $('#musicBoard').innerHTML = '<div class="board-empty"><b>正在取榜单…</b><span>从同步曲库读取公开榜单</span></div>';
    subApi('getPlaylists').then(function (res) {
      var raw = (res.playlists && res.playlists.playlist) || [];
      if (!Array.isArray(raw)) raw = raw ? [raw] : [];
      var mine = raw.filter(function (p) { return String(p.id || '') === 'love'; });
      var boards = raw.filter(function (p) { return String(p.id || '').indexOf('lb_') === 0; });
      S.music.boards = mine.concat(boards);
      // 本机收藏始终保留入口：LX 没有 love 歌单时，多平台收藏也不该消失。
      if (!mine.length) S.music.boards = [localBoard()].concat(S.music.boards);
      loadRecommend();
      // 曲库没有公开榜单时，至少把本机收藏作为「我的喜爱」摆出来；
      // 只有 love 歌单、没有 lb_ 榜单时也不能误报「榜单还没开」。
      if (!S.music.boards.length) S.music.boards = [localBoard()];
      renderBoard();
    }).catch(function (e) {
      // 同步曲库离线不等于音乐前端不可用：本机收藏仍应能打开和播放。
      if (loadLocalFavs().length) {
        S.music.boards = [localBoard()];
        loadRecommend();
        renderBoard();
        $('#musicTip').textContent = '同步曲库未就绪 · 本机收藏可用';
        return;
      }
      $('#musicBoard').innerHTML = '<div class="board-empty"><b>榜单读取失败</b><span class="err">' + esc(e.message) + '</span>' +
        '<div style="margin-top:14px"><button class="btn" id="boardRetry">重试</button>' +
        '<button class="btn" id="boardToSearch" type="button">去搜索</button></div></div>';
      var b = $('#boardRetry');
      if (b) b.onclick = function () { S.music.boards = []; loadBoards(); };
      var s = $('#boardToSearch');
      if (s) s.onclick = function () { setMusicMode('search'); $('#musicQ').focus(); };
    });
  }

  var BOARD_GROUPS = [
    { id: 'hot', name: '热歌', match: /热歌|流行指数|飙升|抖快|K歌/ },
    { id: 'new', name: '新歌', match: /新歌|原创|校园|综艺/ },
    { id: 'style', name: '风格', match: /说唱|电音|网络|国风|动漫|游戏|有声|影视|DJ/ },
    { id: 'region', name: '地区', match: /内地|欧美|香港|韩国|日本|台湾/ }
  ];

  /** 26 个 LX 榜单不再平铺成 26 个 tab：按「热歌 / 新歌 / 风格 / 地区」四组收口，
   *  组内再出二级 chip。用户先选场景，再选细分榜，首屏只看到 5 个入口。 */
  function boardGroupOf(board) {
    if (!board) return 'hot';
    if (board.local || board.id === 'love') return 'love';
    var label = boardLabel(board.name);
    var hit = BOARD_GROUPS.filter(function (g) { return g.match.test(label); })[0];
    return hit ? hit.id : 'style';
  }

  function boardsInGroup(boards, group) {
    return (boards || []).filter(function (b) { return boardGroupOf(b) === group; });
  }

  function loveBoardOf(boards) {
    return (boards || []).filter(function (b) { return boardGroupOf(b) === 'love'; })[0] || localBoard();
  }

  function renderBoard() {
    var boards = S.music.boards;
    if (!boards.length) return;
    var realBoards = boards.filter(function (b) { return boardGroupOf(b) !== 'love'; });
    var groups = BOARD_GROUPS.map(function (g) {
      return { id: g.id, name: g.name, count: boardsInGroup(realBoards, g.id).length };
    }).filter(function (g) { return g.count; });
    var love = loveBoardOf(boards);
    var loveCount = loadLocalFavs().length;

    if (S.music.pendingLove) {
      S.music.pendingLove = false;
      S.music.boardId = love.id;
    }
    var activeBoard = boards.filter(function (b) { return b.id === S.music.boardId; })[0];
    if (!activeBoard) {
      activeBoard = boardsInGroup(realBoards, 'hot')[0] || realBoards[0] || love;
    }
    var activeGroup = boardGroupOf(activeBoard);
    S.music.group = activeGroup;
    var subBoards = activeGroup === 'love' ? [] : boardsInGroup(realBoards, activeGroup);
    var today = new Date();
    var date = today.getFullYear() + '.' + String(today.getMonth() + 1).padStart(2, '0') + '.' + String(today.getDate()).padStart(2, '0');

    $('#musicBoard').innerHTML =
      '<div class="board-head"><div class="board-head-main"><span class="eyebrow">CHARTS / DAILY</span><h1>音乐榜单</h1>' +
      '<p id="boardSub">' + esc(boardDisplay(activeBoard)) + ' · 实时热歌</p></div>' +
      '<div class="board-head-side"><div class="board-date">' + date + ' · ' + groups.length + ' 组 / ' + boards.length + ' 榜</div>' +
      '<button class="btn sm primary" id="boardPlayAll" type="button">' + ICONS.play + '<span>播放全部</span></button></div></div>' +
      '<div id="recRow" class="rec-shelf"></div>' +
      '<div class="board-groups" id="boardGroups">' + groups.map(function (g) {
        return '<button class="board-group' + (g.id === activeGroup ? ' on' : '') + '" data-g="' + g.id + '" type="button">' +
          esc(g.name) + '<small>' + g.count + '</small></button>';
      }).join('') +
      '<button class="board-group board-group-love' + (activeGroup === 'love' ? ' on' : '') + '" data-g="love" type="button">喜爱<small>' + loveCount + '</small></button></div>' +
      (subBoards.length > 1 ? '<div class="board-tabs board-subtabs" id="boardTabs">' + subBoards.map(function (b) {
        return '<button class="board-tab' + (b.id === activeBoard.id ? ' on' : '') + '" data-bid="' + esc(b.id) + '" type="button">' + esc(boardDisplay(b)) + '</button>';
      }).join('') + '</div>' : '<div class="board-tabs board-subtabs hidden" id="boardTabs"></div>') +
      '<div id="boardBody"></div>';
    $('#boardGroups').onclick = function (e) {
      var g = e.target.closest('.board-group');
      if (!g) return;
      var group = g.dataset.g;
      S.music.recActive = '';
      if (group === 'love') {
        loadBoard(love.id);
        return;
      }
      var first = boardsInGroup(realBoards, group)[0];
      if (first) loadBoard(first.id);
    };
    $('#boardTabs').onclick = function (e) {
      var b = e.target.closest('.board-tab');
      if (b) { S.music.recActive = ''; loadBoard(b.dataset.bid); }
    };
    renderRecRow();
    $('#musicBoard').onclick = function (e) {
      var row = e.target.closest('[data-i]');
      if (row && row.dataset.i !== '') playSong(Number(row.dataset.i));
    };
    var pa = $('#boardPlayAll');
    if (pa) pa.onclick = function () { if (S.music.songs.length) playSong(0); };
    loadBoard(activeBoard.id);
  }

  function loadBoard(id) {
    var board = S.music.boards.filter(function (b) { return b.id === id; })[0];
    if (!board) return;
    S.music.boardId = id;
    S.music.recActive = '';
    S.music.boardPage = 1;
    S.music.boardName = boardDisplay(board);
    S.music.group = boardGroupOf(board);
    // 点一级分组时只换榜单不重建二级 chip，会停在上一组的 6 个入口；
    // 这里按当前组重画二级 chip，组内数量和选中态才和榜单一致。
    var subBoards = S.music.group === 'love' ? [] : boardsInGroup(S.music.boards, S.music.group);
    var tabs = $('#boardTabs');
    if (tabs) {
      tabs.classList.toggle('hidden', subBoards.length <= 1);
      tabs.innerHTML = subBoards.map(function (b) {
        return '<button class="board-tab' + (b.id === id ? ' on' : '') + '" data-bid="' + esc(b.id) + '" type="button">' + esc(boardDisplay(b)) + '</button>';
      }).join('');
    }
    $$('#boardGroups .board-group').forEach(function (b) { b.classList.toggle('on', b.dataset.g === S.music.group); });
    var sub = $('#boardSub');
    if (board.local) {
      var localSongs = uniqueTracks(loadLocalFavs());
      S.music.songs = localSongs;
      S.music.index = -1;
      if (sub) sub.textContent = '我的喜爱 · 共 ' + localSongs.length + ' 首';
      $('#musicTip').textContent = '本机收藏 · ' + localSongs.length + ' 首';
      renderBoardBody();
      return;
    }
    if (sub) sub.textContent = S.music.boardName + ' · 正在取榜…';
    var pa = $('#boardPlayAll');
    if (pa) pa.disabled = true;
    $('#boardBody').innerHTML = '<div class="podium podium-skeleton"><div class="podium-item p2"><div class="pcover sk"></div></div>' +
      '<div class="podium-item p1"><div class="pcover sk"></div></div>' +
      '<div class="podium-item p3"><div class="pcover sk"></div></div></div>' +
      '<div class="songlist">' + [1, 2, 3, 4, 5].map(function () {
        return '<div class="brow"><span class="brank sk"></span><span class="bcover sk"></span><span class="bt"><b class="sk"></b><span class="sk"></span></span></div>';
      }).join('') + '</div>';
    subApi('getPlaylist', { id: id }).then(function (res) {
      var p = res.playlist || {};
      var entries = p.entry || [];
      if (!Array.isArray(entries)) entries = entries ? [entries] : [];
      entries = entries.map(normalizeLx);
      // 「我的喜爱」把本机收藏并进来：多平台曲目没有 LX 星标，但用户仍然应该
      // 在这里看到自己收藏过的歌，而不是被 provider 挡在门外。
      if (id === 'love') entries = uniqueTracks(loadLocalFavs().concat(entries));
      S.music.songs = entries;
      S.music.index = -1;
      S.music.boardName = boardDisplay({ ...board, name: p.name || board.name });
      if (sub) sub.textContent = S.music.boardName + ' · 共 ' + entries.length + ' 首';
      $('#musicTip').textContent = '同步曲库 · ' + S.music.boardName + ' ' + entries.length + ' 首';
      renderBoardBody();
    }).catch(function (e) {
      $('#boardBody').innerHTML = '<div class="board-empty"><b>这个榜单没取到</b><span class="err">' + esc(e.message) + '</span>' +
        '<div style="margin-top:14px"><button class="btn" id="boardRetryOne">重试</button></div></div>';
      var b = $('#boardRetryOne');
      if (b) b.onclick = function () { loadBoard(id); };
    });
  }

  function renderBoardBody() {
    var host = $('#boardBody');
    if (!host) return;
    var songs = S.music.songs;
    var pa = $('#boardPlayAll');
    if (pa) pa.disabled = !songs.length;
    if (!songs.length) {
      host.innerHTML = S.music.boardId === 'love'
        ? '<div class="board-empty"><b>还没有收藏</b><span>播放时点「收藏」，就会收进这里</span></div>'
        : '<div class="board-empty"><b>这个榜单是空的</b><span>换一个榜单看看</span></div>';
      return;
    }
    var size = S.music.boardPageSize || 30;
    var totalPages = Math.max(1, Math.ceil(songs.length / size));
    var page = Math.min(totalPages, Math.max(1, Number(S.music.boardPage) || 1));
    S.music.boardPage = page;
    var start = (page - 1) * size;
    var pageSongs = songs.slice(start, start + size);
    var podium = '';
    var restStart = start;
    if (page === 1) {
      var top = pageSongs.slice(0, 3);
      var slots = [
        { n: 1, cls: 'p1', i: 0, s: top[0] },
        { n: 2, cls: 'p2', i: 1, s: top[1] },
        { n: 3, cls: 'p3', i: 2, s: top[2] }
      ].filter(function (x) { return x.s; });
      // 领奖台视觉顺序：2 / 1 / 3，中间最高
      var order = slots.slice().sort(function (a, b) { return (a.cls === 'p1' ? 1 : a.cls === 'p2' ? 0 : 2) - (b.cls === 'p1' ? 1 : b.cls === 'p2' ? 0 : 2); });
      podium = '<div class="podium">' + order.map(function (x) {
        var s = x.s;
        return '<div class="podium-item ' + x.cls + '" data-i="' + x.i + '">' +
          '<div class="pcover">' + songCoverMarkup(songCover(s), '音') + '</div>' +
          '<div class="prank">0' + x.n + '</div><b title="' + esc(s.title || s.name) + '">' + esc(s.title || s.name) + '</b><span>' + esc(s.artist || '') + '</span></div>';
      }).join('') + '</div>';
      pageSongs = pageSongs.slice(3);
      restStart = 3;
    }
    var list = '<div class="board-list">' + pageSongs.map(function (s, k) {
      return trackRow(s, restStart + k, true);
    }).join('') + '</div>';
    var pager = totalPages > 1
      ? '<div class="pager board-pager">' +
        '<button class="btn sm" id="boardPrev" type="button"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>' +
        '<span class="pager-n">第 ' + page + ' / ' + totalPages + ' 页</span>' +
        '<button class="btn sm" id="boardNext" type="button"' + (page >= totalPages ? ' disabled' : '') + '>下一页</button></div>'
      : '';
    host.innerHTML = podium + list + pager;
    var prev = $('#boardPrev');
    if (prev) prev.onclick = function () { S.music.boardPage = page - 1; renderBoardBody(); var b = $('#boardBody'); if (b) b.scrollIntoView({ block: 'start', behavior: 'smooth' }); };
    var next = $('#boardNext');
    if (next) next.onclick = function () { S.music.boardPage = page + 1; renderBoardBody(); var b = $('#boardBody'); if (b) b.scrollIntoView({ block: 'start', behavior: 'smooth' }); };
  }

  /** 同一首歌多平台出现时，优先留直链成功率高的版本（酷我/QQ/咪咕），
   *  而不是盲目保留搜索结果里的第一行。 */
  function sourceRank(x) {
    var src = String((x && (x.source || '')) || '').toLowerCase();
    if (!src) {
      var m = String((x && x.id) || '').match(/^(kw|kg|tx|wy|mg|qq)_/i);
      src = m ? m[1].toLowerCase() : '';
    }
    var rank = ({ kw: 0, kuwo: 0, qq: 1, tx: 1, mg: 2, migu: 2, kg: 4, kugou: 4, wy: 5, netease: 5 })[src];
    return rank === undefined ? 3 : rank;
  }

  /** 搜索结果是多平台平铺，直接渲染会出现同一首歌 2–3 行；按歌名+歌手归一后只留最能播的一首。 */
  function uniqueTracks(list) {
    var seen = {};
    var out = [];
    (list || []).forEach(function (x) {
      if (!x) return;
      var key = String(x.title || x.name || '').replace(/[\s（）()【】\[\]·・]/g, '').toLowerCase() + '|' +
        String(x.artist || '').split(/[、,，&/]/)[0].replace(/[\s（）()【】\[\]·・]/g, '').toLowerCase();
      if (seen[key] !== undefined) {
        var at = seen[key];
        if (sourceRank(x) < sourceRank(out[at])) out[at] = x;
        return;
      }
      seen[key] = out.length;
      out.push(x);
    });
    return out;
  }

  function renderSearchPage(keepBottom) {
    var all = S.music.searchAll || [];
    S.music.songs = all;
    var body = $('.music-body');
    var keepTop = body ? body.scrollTop : 0;
    $('#musicTip').textContent = '曲库 + 多平台 · 合并后 ' + all.length + ' 首';
    var more = S.music.searchBoxHasMore
      ? '<div class="music-more" id="musicMoreWrap"><button class="btn sm" id="searchMore" type="button"' +
        (S.music.searchMoreLoading ? ' disabled' : '') + '>' + (S.music.searchMoreLoading ? '正在加载…' : '加载更多') + '</button></div>'
      : '';
    $('#musicList').innerHTML = '<div class="search-head"><div><span class="eyebrow">SEARCH RESULT / MULTI-SOURCE</span>' +
      '<b>“' + esc(S.music.searchQ) + '”</b><span>共 ' + all.length + ' 首 · 同曲版本已合并</span></div>' +
      '<button class="btn sm primary" id="searchPlayAll" type="button">' + ICONS.play + '<span>播放全部</span></button></div>' +
      '<div class="songlist">' + all.map(function (s, i) { return trackRow(s, i, false); }).join('') + '</div>' + more;
    $('#musicList').onclick = function (e) {
      var row = e.target.closest('.song');
      if (row) playSong(Number(row.dataset.i));
    };
    var pa = $('#searchPlayAll');
    if (pa) pa.onclick = function () { playSong(0); };
    var sm = $('#searchMore');
    if (sm) sm.onclick = function () { loadMoreMusicSearch(); };
    if (body) body.scrollTop = keepBottom ? body.scrollHeight : keepTop;
  }

  /** 多平台搜索的第二批结果：服务端支持 page，前端追加并保持当前播放曲目索引。 */
  function loadMoreMusicSearch() {
    if (S.music.searchMoreLoading || !S.music.searchBoxHasMore) return;
    var q = S.music.searchQ;
    if (!q) return;
    S.music.searchMoreLoading = true;
    var btn = $('#searchMore');
    if (btn) { btn.disabled = true; btn.textContent = '正在加载…'; }
    var cur = currentSong();
    api('/api/v1/music/search', {
      q: q, limit: 50, page: (Number(S.music.searchBoxPage) || 1) + 1,
      sources: 'kuwo,qq,kugou,netease'
    }, 16000).then(function (res) {
      var incoming = (res && res.songs) || [];
      S.music.searchBoxPage = Number(res && res.page) || ((Number(S.music.searchBoxPage) || 1) + 1);
      S.music.searchBoxHasMore = Boolean(res && res.hasMore);
      var songs = uniqueTracks((S.music.searchAll || []).concat(incoming));
      S.music.searchAll = songs;
      S.music.songs = songs;
      if (cur) {
        var at = -1;
        var curTitle = String(cur.title || cur.name || '');
        var curArtist = String(cur.artist || '');
        songs.forEach(function (x, i) {
          if (favKey(x) === favKey(cur)) at = i;
          else if (at < 0 && String(x.title || x.name || '') === curTitle && String(x.artist || '') === curArtist) at = i;
        });
        S.music.index = at;
      }
      S.music.searchMoreLoading = false;
      renderSearchPage(true);
    }).catch(function (e) {
      S.music.searchMoreLoading = false;
      var b = $('#searchMore');
      if (b) { b.disabled = false; b.textContent = '加载更多'; }
      $('#musicTip').innerHTML = '<span class="err">加载更多失败：' + esc(e.message || '网络错误') + '</span>';
    });
  }

  function searchMusic(q) {
    q = String(q || '').trim();
    if (!q) return;
    S.music.query = q;
    S.music.searchQ = q;
    S.music.searchAll = [];
    S.music.searchBoxPage = 1;
    S.music.searchBoxHasMore = false;
    S.music.searchMoreLoading = false;
    setMusicMode('search', false);
    $('#musicList').innerHTML = '<div class="empty"><b>搜索中…</b><span>正在向曲库 + 多平台取结果</span></div>';
    // 同步曲库只是补充，不能让一个卡住的 Subsonic search3 把多平台结果一起拖死。
    // 2.5 秒拿不到就先渲染多平台结果，曲库慢回来也不影响试听。
    var lx = Promise.race([
      subApi('search3', { query: q, songCount: 80, artistCount: 0, albumCount: 0 })
        .then(function (res) { return ((res.searchResult3 && res.searchResult3.song) || []).map(normalizeLx); })
        .catch(function () { return []; }),
      new Promise(function (resolve) { setTimeout(function () { resolve([]); }, 2500); })
    ]);
    var box = api('/api/v1/music/search', { q: q, limit: 50, page: 1, sources: 'kuwo,qq,kugou,netease' }, 16000)
      .then(function (res) {
        S.music.searchBoxPage = Number(res && res.page) || 1;
        S.music.searchBoxHasMore = Boolean(res && res.hasMore);
        return (res && res.songs) || [];
      })
      .catch(function () {
        S.music.searchBoxHasMore = false;
        return [];
      });
    Promise.all([lx, box]).then(function (both) {
      var raw = (both[0] || []).concat(both[1] || []);
      var songs = uniqueTracks(raw);
      S.music.searchAll = songs;
      S.music.songs = songs;
      S.music.index = -1;
      if (!songs.length) {
        $('#musicList').innerHTML = '<div class="empty"><b>没搜到</b><span>换个歌名/歌手，或换一首原唱</span></div>';
        return;
      }
      var lxCount = (both[0] || []).length;
      var boxCount = (both[1] || []).length;
      $('#musicTip').textContent = '曲库 ' + lxCount + ' 首 · 多平台 ' + boxCount + ' 首 · 合并后 ' + songs.length + ' 首';
      renderSearchPage();
    }).catch(function (e) {
      $('#musicList').innerHTML = '<div class="empty"><b>搜索失败</b><span class="err">' + esc(e.message) + '</span></div>';
    });
  }

  function fmtDur(sec) {
    var n = Number(sec) || 0;
    if (!isFinite(n) || n <= 0) return '0:00';
    return Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0');
  }

  function currentSong() {
    var i = S.music.index;
    return i >= 0 ? S.music.songs[i] : null;
  }

  function setNowArt(url) {
    var img = $('#nowArtImg');
    var note = $('#nowArtNote');
    var art = $('#nowArt');
    if (!img || !note || !art) return;
    img.onerror = null;
    if (!url) {
      img.hidden = true;
      img.removeAttribute('src');
      note.hidden = false;
      art.style.removeProperty('--now-art');
      return;
    }
    var direct = url;
    var prox = proxyImg(url);
    img.dataset.try = '0';
    img.hidden = false;
    note.hidden = true;
    img.onerror = function () {
      if (img.dataset.try !== '1') {
        img.dataset.try = '1';
        img.src = direct;
      } else {
        img.hidden = true;
        note.hidden = false;
      }
    };
    img.src = prox;
    art.style.setProperty('--now-art', 'url("' + String(direct).replace(/"/g, '%22') + '")');
  }

  function paintTransport() {
    var a = AUDIO || $('#nowAudio');
    var btn = $('#nowPlay');
    if (!a || !btn) return;
    var has = !!currentSong() && !!a.getAttribute('src');
    btn.disabled = !has;
    btn.innerHTML = has && !a.paused ? ICONS.pause : ICONS.play;
    btn.setAttribute('aria-label', has && !a.paused ? '暂停' : '播放');
    btn.classList.toggle('is-playing', !!(has && !a.paused));
    var now = $('#musicNow');
    if (now) now.classList.toggle('playing', !!(has && !a.paused));
  }

  function updateProgress() {
    var a = AUDIO || $('#nowAudio');
    if (!a) return;
    var d = Number(a.duration);
    if (!isFinite(d) || d < 0) d = 0;
    var t = Number(a.currentTime) || 0;
    var cur = $('#nowCur');
    var dur = $('#nowDur');
    if (cur) cur.textContent = fmtDur(t);
    if (dur) dur.textContent = fmtDur(d);
    var seek = $('#nowSeek');
    if (seek && document.activeElement !== seek) seek.value = d ? String(Math.round(t / d * 1000)) : '0';
    paintLyricHighlight(t);
  }

  function paintQueue() {
    var host = $('#nowQueue');
    if (!host) return;
    var songs = S.music.songs || [];
    var idx = S.music.index;
    var n = Number(idx);
    if (n < 0 || songs.length < 2) { host.hidden = true; host.innerHTML = ''; return; }
    var rows = [];
    var seen = {};
    var current = songs[n];
    var keyOf = function (x) { return String((x && (x.title || x.name)) || '').replace(/[\s（）()【】\[\]·・]/g, '').toLowerCase(); };
    if (current) seen[keyOf(current)] = 1;
    for (var step = 1; step < songs.length && rows.length < 3; step++) {
      var k = (n + step) % songs.length;
      var x = songs[k];
      if (!x || seen[keyOf(x)]) continue;
      seen[keyOf(x)] = 1;
      var title = x.title || x.name || '未命名';
      rows.push('<button type="button" class="nq-row" data-qi="' + k + '">' +
        '<span class="nq-cover">' + songCoverMarkup(songCover(x), '音') + '</span>' +
        '<span class="nq-t"><b>' + esc(title) + '</b><small>' + esc(x.artist || '未知歌手') + '</small></span>' +
        '<span class="nq-d">' + fmtDur(x.duration) + '</span></button>');
    }
    if (!rows.length) { host.hidden = true; host.innerHTML = ''; return; }
    host.hidden = false;
    host.innerHTML = '<div class="nq-head"><span>接下来</span><em>' + rows.length + ' 首</em></div>' + rows.join('');
  }

  function parseLyricText(text) {
    var raw = String(text || '').replace(/\r/g, '').trim();
    if (!raw) return [];
    var out = [];
    raw.split('\n').forEach(function (line) {
      var stamps = [];
      var rest = line;
      var m;
      var re = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
      while ((m = re.exec(line))) {
        var frac = m[3] ? Number(('0.' + m[3]).slice(0, 4)) : 0;
        stamps.push(Number(m[1]) * 60 + Number(m[2]) + frac);
        rest = line.slice(re.lastIndex);
      }
      var body = rest.replace(/^\s+|\s+$/g, '');
      if (!body || /^\[[a-z]+:/i.test(line)) return;
      if (!stamps.length) stamps = [out.length * 4];
      stamps.forEach(function (t) { out.push({ t: t, text: body }); });
    });
    return out.sort(function (a, b) { return a.t - b.t; });
  }

  function lyricEmpty(msg) {
    var body = $('#nowLrcBody');
    if (body) body.innerHTML = '<div class="now-lyric-empty">' + esc(msg || '暂无歌词') + '</div>';
  }

  function paintLyricHighlight(forceTime) {
    var data = S.music.lyric;
    if (!data || !data.lines || !data.lines.length) return;
    var a = AUDIO || $('#nowAudio');
    var t = Number(forceTime);
    if (!isFinite(t)) t = Number(a && a.currentTime) || 0;
    var idx = -1;
    for (var i = 0; i < data.lines.length; i++) {
      if (data.lines[i].t <= t + 0.12) idx = i;
      else break;
    }
    if (idx === data.at) return;
    data.at = idx;
    var rows = $$('#nowLrcBody p');
    rows.forEach(function (p, k) { p.classList.toggle('on', k === idx); });
    var on = rows[idx];
    var body = $('#nowLrcBody');
    if (on && body && S.music.lyricOn) {
      var top = on.offsetTop - body.clientHeight / 2 + on.offsetHeight / 2;
      body.scrollTop = Math.max(0, top);
    }
  }

  function renderLyrics(lines) {
    var body = $('#nowLrcBody');
    if (!body) return;
    S.music.lyric = { lines: lines || [], at: -2 };
    if (!lines || !lines.length) { lyricEmpty('纯音乐 / 暂无歌词'); return; }
    body.innerHTML = lines.map(function (x, i) {
      return '<p data-i="' + i + '">' + esc(x.text) + '</p>';
    }).join('');
    paintLyricHighlight(0);
  }

  function loadLyrics() {
    var s = currentSong();
    if (!s || !s.id) { lyricEmpty('先播放一首歌'); return; }
    var key = favKey(s);
    var body = $('#nowLrcBody');
    if (S.music.lyricKey === key && S.music.lyric && Date.now() - S.music.lyricAt < 600000) {
      renderLyrics(S.music.lyric.lines || []);
      return;
    }
    S.music.lyricKey = key;
    S.music.lyricAt = Date.now();
    if (body) body.innerHTML = '<div class="now-lyric-empty">正在加载歌词…</div>';
    var title = s.title || s.name || '';
    var done = function (text) {
      if (favKey(currentSong()) !== key) return;
      renderLyrics(parseLyricText(text));
    };
    // 曲库没有这首歌的歌词时，用同名曲目的多平台结果兜底。
    var fallbackLyrics = function () {
      return api('/api/v1/music/resolve', { name: title, artist: s.artist || '', prefer: 'kuwo,qq,kugou,netease', limit: 8 }, 18000)
        .then(function (alt) {
          if (!alt || !alt.id) throw new Error('无匹配歌词');
          return api('/api/v1/music/lyrics', {
            id: alt.id, source: alt.source || '', name: alt.name || title, artist: alt.artist || s.artist || '',
            album: alt.album || '', extra: alt.extra ? JSON.stringify(alt.extra) : ''
          }, 16000);
        }).then(function (res) {
          var text = res && res.lrc;
          if (!text || /lyrics?\s+not\s+found|not\s+found\s+in\s+library|no\s+lyrics/i.test(text)) throw new Error('无匹配歌词');
          done(text);
        });
    };
    if (s.provider === 'musicbox') {
      api('/api/v1/music/lyrics', {
        // 搜索结果里的 id 是 box_<平台>_<原始ID>，musicbox 的 /lyric 只认原始 ID；
        // 把前缀整串发过去，上游查不到歌，前端就表现为「歌词不显示」。
        id: boxRawId(s),
        source: s.source || s.platform || '',
        name: title,
        artist: s.artist || '',
        album: s.album || '',
        extra: s.extra ? (typeof s.extra === 'string' ? s.extra : JSON.stringify(s.extra)) : ''
      }, 16000).then(function (res) { done(res && res.lrc); }).catch(function (e) {
        lyricEmpty('歌词加载失败：' + (e.message || '未知错误'));
      });
      return;
    }
    subApi('getLyrics', { artist: s.artist || '', title: title }).then(function (res) {
      var l = res.lyrics || {};
      var text = l.value || l.lyrics || l.text || '';
      // Subsonic 在曲库没收录时会回一段英文提示，不是歌词；当成空结果去多平台补。
      if (!text || /lyrics?\s+not\s+found|not\s+found\s+in\s+library|no\s+lyrics/i.test(text)) return fallbackLyrics();
      done(text);
      return null;
    }).catch(function () {
      // LX 没收录时用多平台补：拿同名曲目的歌词，比直接空着有用。
      return fallbackLyrics();
    }).catch(function () { lyricEmpty('暂无歌词'); });
  }

  function toggleLyrics(open) {
    var host = $('#nowLrc');
    var btn = $('#nowLyric');
    if (!host) return;
    var next = open === undefined ? host.hidden : !!open;
    host.hidden = !next;
    S.music.lyricOn = next;
    if (btn) { btn.classList.toggle('on', next); btn.setAttribute('aria-expanded', next ? 'true' : 'false'); }
    if (next) loadLyrics();
  }

  function paintNow() {
    var host = $('#musicNow');
    var s = currentSong();
    if (!host) return;
    host.classList.toggle('has-song', !!s);
    if (!s) {
      $('#nowTitle').textContent = '未在播放';
      $('#nowSub').textContent = '选一首歌开始';
      $('#nowQuality').textContent = '';
      setNowArt('');
      paintFav();
      paintSourceBtn();
      paintTransport();
      paintQueue();
      updateProgress();
      return;
    }
    $('#nowTitle').textContent = s.title || s.name || '未命名';
    $('#nowTitle').title = $('#nowTitle').textContent;
    $('#nowSub').textContent = trackMeta(s);
    $('#nowQuality').textContent = [qualityOf(s), sourceOf(s)].filter(Boolean).join(' · ');
    setNowArt(songCover(s));
    paintFav();
    paintSourceBtn();
    paintTransport();
    paintQueue();
    paintLyricHighlight();
    updateProgress();
  }

  /** 当前平台直链失效时，用同曲名/歌手找另一平台的可播版本。
   *  先走 Go 多平台聚合（酷我/QQ/咪咕），再退回 LX 的 kw_ 搜索。 */
  function rememberPosition(a) {
    var at = Number(a && a.currentTime) || 0;
    if (!at) return null;
    return function () {
      try {
        if (Number(a.duration) > at) a.currentTime = at;
      } catch (e) { /* 某些流不支持 seek，忽略 */ }
    };
  }

  function playResolved(res, label, atFn) {
    var a = AUDIO || $('#nowAudio');
    var s = currentSong();
    res = res || {};
    if (s) s.fallback = res;
    a.src = res.streamPath ? withModuleToken(res.streamPath) : subUrl('stream', { id: res.id, maxBitrate: 320 });
    a.load();
    if (atFn) a.addEventListener('loadedmetadata', atFn, { once: true });
    $('#nowQuality').textContent = [qualityOf(s), res.sourceName || label, res.bitrate ? res.bitrate + 'k' : ''].filter(Boolean).join(' · ');
    var p = a.play();
    if (p && p.catch) p.catch(function () { paintTransport(); });
  }

  /** 手动换源：auto 走多平台全量，指定平台只认该平台，lx 走 LX 曲库。
   *  手动失败不会静默跳回别家，避免“点了酷我实际播 QQ”的假象。 */
  function switchPlaybackSource(s, prefer, manual) {
    var title = s.title || s.name || '';
    var q = [title, s.artist].filter(Boolean).join(' ').trim();
    if (!q) { $('#musicTip').innerHTML = '<span class="err">这首暂时没有可用音源</span>'; return; }
    prefer = prefer || 'auto';
    var auto = prefer === 'auto';
    var a = AUDIO || $('#nowAudio');
    var keepAt = rememberPosition(a);
    if (manual) {
      S.music.sourcePref = prefer;
      try { localStorage.setItem('wy-music-src', prefer); } catch (e) { /* ignore */ }
    }
    paintSourceBtn();
    $('#musicTip').textContent = auto ? '正在自动换源…' : '正在切换到' + musicSourceLabel(prefer) + '…';

    var lxFallback = function () {
      return subApi('search3', { query: q, songCount: 20, artistCount: 0, albumCount: 0 })
        .then(function (res) {
          var list = ((res.searchResult3 && res.searchResult3.song) || []).map(normalizeLx);
          var alt = list.filter(function (x) { return x && x.id && x.id !== s.id; }).sort(function (x, y) {
            var rank = function (z) { return /^kw_/i.test(z.id) ? 0 : (/^mg_/i.test(z.id) ? 1 : 2); };
            return rank(x) - rank(y);
          })[0];
          if (!alt) throw new Error('曲库也没有备用音源');
          delete s.fallback;
          playResolved({ id: alt.id, sourceName: sourceOf(alt) || '曲库', bitrate: 320 }, '曲库', keepAt);
          $('#musicTip').textContent = '已切换到' + (sourceOf(alt) || '曲库') + '音源';
        });
    };

    if (prefer === 'lx') {
      lxFallback().catch(function (e) {
        $('#musicTip').innerHTML = '<span class="err">切换失败：' + esc(e.message || '曲库无可用音源') + '</span>';
        paintTransport();
      });
      return;
    }

    api('/api/v1/music/resolve', {
      name: title,
      artist: s.artist || '',
      prefer: auto ? 'kuwo,qq,migu,kugou,netease' : prefer,
      limit: 10
    }, 22000).then(function (alt) {
      if (!alt || !alt.streamPath) throw new Error('该平台没有解析到可播地址');
      playResolved(alt, alt.sourceName || musicSourceLabel(prefer), keepAt);
      $('#musicTip').textContent = (manual ? '已手动切换到' : '已自动切换到') + (alt.sourceName || musicSourceLabel(prefer)) + '音源';
    }).catch(function (e) {
      if (!auto) {
        $('#musicTip').innerHTML = '<span class="err">' + esc(musicSourceLabel(prefer)) + '切换失败：' + esc(e.message || '无可用音源') + '</span>';
        paintTransport();
        return;
      }
      // 自动模式才允许兜底 LX；手动模式让用户明确看到失败。
      return lxFallback().catch(function () {
        $('#musicTip').innerHTML = '<span class="err">这首暂时没有可用音源，换一首或换个平台试试</span>';
        paintTransport();
      });
    });
  }

  function playSong(i) {
    var s = S.music.songs[i];
    if (!s) return;
    S.music.index = i;
    S.music.fallbackTried = false;
    delete s.fallback;
    $$('#musicList .song').forEach(function (x, k) { x.classList.toggle('on', k === i); });
    $$('#musicBoard .brow, #musicBoard .podium-item').forEach(function (x) {
      if (x.dataset.i !== undefined) x.classList.toggle('on', Number(x.dataset.i) === i);
    });
    var a = AUDIO || $('#nowAudio');
    if (!a) return;
    var src = streamOf(s);
    if (!src) {
      paintNow();
      if (S.music.lyricOn) loadLyrics();
      switchPlaybackSource(s);
      return;
    }
    a.src = src;
    a.load();
    paintNow();
    // 歌词面板开着时切歌/自动下一首，必须重新按新歌加载；
    // 否则面板还停在上面的歌词，看起来像「歌词不显示/不对」。
    if (S.music.lyricOn) loadLyrics();
    var p = a.play();
    if (p && p.catch) p.catch(function () { paintTransport(); });
  }

  function paintFav() {
    var btn = $('#nowFav');
    if (!btn) return;
    var s = currentSong();
    var on = isFaved(s);
    btn.disabled = !s;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    var label = btn.querySelector('span');
    if (label) label.textContent = on ? '已收藏' : '收藏';
    else btn.textContent = on ? '已收藏' : '收藏';
  }

  function toggleFav() {
    var s = currentSong();
    if (!s || !s.id) return;
    var next = !isFaved(s);
    var btn = $('#nowFav');
    if (btn) btn.disabled = true;
    // 本机收藏先落盘：多平台曲目没有星标接口，也必须能进「我的喜爱」。
    writeLocalFav(s, next);
    s.starred = next;
    paintFav();
    if (btn) btn.disabled = false;
    $('#musicTip').textContent = next ? '已收藏到「我的喜爱」' : '已取消收藏';
    // LX 曲目再同步一次服务端星标；失败不回滚本地，离线也能保留。
    if (s.provider !== 'musicbox') {
      subApi(next ? 'star' : 'unstar', { id: s.id }).catch(function () { /* 本地已生效 */ });
    }
  }

  function setNowExpanded(open) {
    var host = $('#musicNow');
    if (!host || !window.matchMedia('(max-width: 800px)').matches) return;
    host.classList.toggle('expanded', !!open);
    document.body.classList.toggle('now-open', !!open);
    if (open) paintNow();
  }

  function initMusicPlayer() {
    AUDIO = $('#nowAudio');
    if (!AUDIO) return;
    AUDIO.volume = MUSIC_VOL / 100;
    try { S.music.sourcePref = localStorage.getItem('wy-music-src') || 'auto'; } catch (e) { /* ignore */ }
    if (!SOURCE_LABELS[S.music.sourcePref]) S.music.sourcePref = 'auto';
    var vol = $('#nowVol');
    if (vol) vol.value = String(MUSIC_VOL);
    AUDIO.addEventListener('timeupdate', updateProgress);
    AUDIO.addEventListener('loadedmetadata', updateProgress);
    AUDIO.addEventListener('durationchange', updateProgress);
    AUDIO.addEventListener('play', paintTransport);
    AUDIO.addEventListener('pause', paintTransport);
    AUDIO.addEventListener('ended', function () { if (S.music.songs.length) playSong((S.music.index + 1) % S.music.songs.length); });
    AUDIO.addEventListener('error', function () {
      var src = this.getAttribute('src');
      if (!src) return;
      var s = currentSong();
      if (s && !S.music.fallbackTried) {
        S.music.fallbackTried = true;
        switchPlaybackSource(s);
        return;
      }
      $('#musicTip').innerHTML = '<span class="err">这首暂时没有可用音源，换一首或换个平台试试</span>';
      paintTransport();
    });

    var play = $('#nowPlay');
    if (play) play.onclick = function () {
      if (!AUDIO.getAttribute('src')) return;
      if (AUDIO.paused) AUDIO.play().catch(function () { paintTransport(); });
      else AUDIO.pause();
    };
    var next = $('#nowNext');
    if (next) next.onclick = function () { if (S.music.songs.length) playSong((S.music.index + 1) % S.music.songs.length); };
    var prev = $('#nowPrev');
    if (prev) prev.onclick = function () { if (S.music.songs.length) playSong((S.music.index - 1 + S.music.songs.length) % S.music.songs.length); };
    var seek = $('#nowSeek');
    if (seek) seek.oninput = function () {
      var d = Number(AUDIO.duration);
      if (isFinite(d) && d > 0) AUDIO.currentTime = d * Number(this.value) / 1000;
    };
    var volume = $('#nowVol');
    if (volume) volume.oninput = function () {
      MUSIC_VOL = Number(this.value);
      AUDIO.volume = MUSIC_VOL / 100;
      localStorage.setItem('wy-vol', String(MUSIC_VOL));
    };
    var fav = $('#nowFav');
    if (fav) fav.onclick = toggleFav;
    var sourceBtn = $('#nowSource');
    var sourcePop = $('#nowSrcPop');
    if (sourceBtn && sourcePop) {
      sourceBtn.onclick = function (e) {
        e.stopPropagation();
        sourcePop.hidden = !sourcePop.hidden;
        sourceBtn.setAttribute('aria-expanded', sourcePop.hidden ? 'false' : 'true');
        $('#musicNow').classList.toggle('src-open', !sourcePop.hidden);
      };
      sourcePop.onclick = function (e) {
        var b = e.target.closest('[data-src]');
        if (!b) return;
        var s = currentSong();
        if (!s) { $('#musicTip').textContent = '先播放一首歌再换源'; return; }
        sourcePop.hidden = true;
        sourceBtn.setAttribute('aria-expanded', 'false');
        $('#musicNow').classList.remove('src-open');
        switchPlaybackSource(s, b.getAttribute('data-src'), true);
      };
      document.addEventListener('click', function (e) {
        if (sourcePop.hidden) return;
        if (sourcePop.contains(e.target) || sourceBtn.contains(e.target)) return;
        sourcePop.hidden = true;
        sourceBtn.setAttribute('aria-expanded', 'false');
        $('#musicNow').classList.remove('src-open');
      });
    }
    var lyricBtn = $('#nowLyric');
    if (lyricBtn) lyricBtn.onclick = function () {
      if (window.matchMedia('(max-width: 800px)').matches && !$('#musicNow').classList.contains('expanded')) setNowExpanded(true);
      toggleLyrics();
    };
    var lrcClose = $('#nowLrcClose');
    if (lrcClose) lrcClose.onclick = function () { toggleLyrics(false); };
    var queue = $('#nowQueue');
    if (queue) queue.onclick = function (e) {
      var row = e.target.closest('[data-qi]');
      if (row) playSong(Number(row.dataset.qi));
    };
    var art = $('#nowArt');
    if (art) {
      art.onclick = function () { setNowExpanded(!$('#musicNow').classList.contains('expanded')); };
      art.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); art.click(); }
      });
    }
    var expand = $('#nowExpand');
    if (expand) expand.onclick = function () { setNowExpanded(true); };
    var close = $('#nowClose');
    if (close) close.onclick = function () { setNowExpanded(false); };
    paintNow();
  }

  /* ---------------- MV 放映室 ---------------- */
  function mvCard(s, i) {
    var cover = s.cover ? '<img src="' + esc(proxyImg(s.cover)) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '<span class="mv-note">MV</span>';
    var full = !!s.full;
    return '<button class="mv-card" type="button" data-mi="' + i + '">' +
      '<span class="mv-cover">' + cover +
      '<i class="mv-badge ' + (full ? 'full' : 'preview') + '">' + (full ? '完整' : '试看') + '</i>' +
      '<i class="mv-play">' + ICONS.play + '</i>' +
      '<span class="mv-dur">' + esc(fmtDur(s.duration)) + '</span></span>' +
      '<b title="' + esc(s.title) + '">' + esc(s.title) + '</b>' +
      '<small>' + esc([s.artist, s.source || s.genre].filter(Boolean).join(' · ')) + '</small></button>';
  }

  function renderMv() {
    var host = $('#mvBody');
    if (!host) return;
    var songs = S.mv.songs || [];
    if (S.mv.loading) {
      host.innerHTML = '<div class="mv-skeleton">' + [1, 2, 3, 4, 5, 6, 7, 8].map(function () {
        return '<div class="mv-card"><span class="mv-cover sk"></span><b class="sk"></b><small class="sk"></small></div>';
      }).join('') + '</div>';
      return;
    }
    if (!songs.length) {
      host.innerHTML = '<div class="board-empty mv-empty"><b>还没有 MV</b><span>换个歌手或点上面的分类试试</span></div>';
      return;
    }
    host.innerHTML = '<div class="mv-grid-in">' + songs.map(mvCard).join('') + '</div>';
    host.onclick = function (e) {
      var card = e.target.closest('.mv-card');
      if (!card || card.dataset.mi === undefined) return;
      openMv(Number(card.dataset.mi));
    };
  }

  function loadMvFeed(force) {
    if (!force && S.mv.songs.length) { renderMv(); return; }
    if (S.mv.loading) return;
    S.mv.loading = true;
    renderMv();
    api('/api/v1/music/mv/feed', { limit: 24 }, 30000).then(function (d) {
      S.mv.songs = (d && d.songs) || [];
      S.mv.q = '';
      S.mv.loading = false;
      renderMv();
    }).catch(function (e) {
      S.mv.loading = false;
      S.mv.songs = [];
      renderMv();
      var host = $('#mvBody');
      if (host) host.innerHTML = '<div class="board-empty mv-empty"><b>MV 源没连上</b><span class="err">' + esc(e.message) + '</span>' +
        '<div style="margin-top:14px"><button class="btn" id="mvRetry" type="button">重试</button></div></div>';
      var b = $('#mvRetry');
      if (b) b.onclick = function () { loadMvFeed(true); };
    });
  }

  function searchMv(q) {
    q = String(q || '').trim();
    if (!q) { loadMvFeed(true); return; }
    S.mv.q = q;
    S.mv.loading = true;
    renderMv();
    api('/api/v1/music/mv/search', { q: q, limit: 30 }, 30000).then(function (d) {
      S.mv.songs = (d && d.songs) || [];
      S.mv.loading = false;
      renderMv();
      var host = $('#mvBody');
      if (!S.mv.songs.length && host) {
        host.innerHTML = '<div class="board-empty mv-empty"><b>没找到「' + esc(q) + '」的 MV</b><span>换歌手英文名或更短的关键词试试</span></div>';
      }
    }).catch(function (e) {
      S.mv.loading = false;
      S.mv.songs = [];
      renderMv();
      var host = $('#mvBody');
      if (host) host.innerHTML = '<div class="board-empty mv-empty"><b>MV 搜索失败</b><span class="err">' + esc(e.message) + '</span></div>';
    });
  }

  function setMvStatus(text) {
    var el = $('#mvStatus');
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
  }

  function openMv(i) {
    var s = (S.mv.songs || [])[i];
    if (!s) return;
    var seq = ++S.mv.seq;
    S.mv.active = s.id || '';
    $('#mvTitle').textContent = s.title || 'MV';
    $('#mvSub').textContent = [s.artist, s.source].filter(Boolean).join(' · ') || '正在准备 MV';
    var foot = $('#mvFootNote');
    if (foot) foot.textContent = s.full ? ('完整 MV · 来自' + (s.source || '源站')) : '官方试看 · 版权归原平台';
    var video = $('#mvVideo');
    if (!video) return;
    video.pause();
    video.removeAttribute('src');
    video.removeAttribute('poster');
    if (s.cover) video.poster = proxyImg(s.cover);
    video.load();
    var link = $('#mvLink');
    if (link) {
      if (s.pageUrl) { link.href = s.pageUrl; link.classList.remove('hidden'); }
      else { link.href = '#'; link.classList.add('hidden'); }
    }
    var modal = $('#mvModal');
    if (modal && typeof modal.showModal === 'function' && !modal.open) modal.showModal();
    else if (modal && !modal.open) modal.setAttribute('open', '');
    document.body.classList.add('mv-open');
    setMvStatus(s.full ? '正在获取完整播放地址…' : '正在加载官方试看…');

    var start = function (url, extra) {
      if (seq !== S.mv.seq) return;
      if (!url) { setMvStatus('这条 MV 没有返回可播放地址'); return; }
      setMvStatus('');
      if (extra) $('#mvSub').textContent = [s.artist, s.source, extra].filter(Boolean).join(' · ');
      video.src = withModuleToken(proxyMedia(url));
      video.load();
      var play = video.play();
      if (play && play.catch) play.catch(function () { /* 浏览器拦截自动播放时保留原生 controls */ });
    };

    if (s.mode === 'play' && s.id) {
      api('/api/v1/music/mv/play', { id: s.id }, 20000).then(function (r) {
        if (seq !== S.mv.seq) return;
        if (!r || !r.url) throw new Error('源站没有返回播放地址');
        start(r.url, r.quality || '');
        if (r.pageUrl && link) link.href = r.pageUrl;
      }).catch(function (e) {
        if (seq !== S.mv.seq) return;
        setMvStatus('完整播放地址获取失败：' + (e && e.message ? e.message : '源站暂时不可用'));
      });
    } else if (s.stream) {
      start(s.stream, '试看');
    } else {
      setMvStatus('这条 MV 没有可播放地址');
    }
  }

  function cleanupMv() {
    S.mv.seq += 1;
    var video = $('#mvVideo');
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.removeAttribute('poster');
      video.load();
    }
    setMvStatus('');
    document.body.classList.remove('mv-open');
    S.mv.active = '';
  }

  function closeMv() {
    var modal = $('#mvModal');
    if (!modal) return;
    if (modal.open && typeof modal.close === 'function') modal.close();
    else cleanupMv();
  }

  /* ---------------- 我的 ---------------- */
  function renderMine() {
    var shelfN = recentList().length;
    var favN = loadLocalFavs().length;
    var shelfEl = $('#mineShelfN');
    if (shelfEl) shelfEl.textContent = shelfN + ' 本';
    var favEl = $('#mineFavN');
    if (favEl) favEl.textContent = favN + ' 首';
    var state = $('#mineState');
    if (state) state.textContent = '阅读 ' + shelfN + ' 本 · 音乐收藏 ' + favN + ' 首 · 服务运行中';
  }

  function pingMine() {
    var el = $('#minePing');
    if (el) el.textContent = '检测中';
    api('/api/v1/ping', {}, 8000).then(function () {
      if (el) el.textContent = '正常';
      var state = $('#mineState');
      if (state) state.textContent = '阅读 ' + recentList().length + ' 本 · 音乐收藏 ' + loadLocalFavs().length + ' 首 · 服务运行中';
    }).catch(function () {
      if (el) el.textContent = '异常';
      var state = $('#mineState');
      if (state) state.textContent = '服务暂时不可达，请检查端口或令牌';
    });
  }

  /* ---------------- 交互接线 ---------------- */
  function switchTab(tab) {
    if (['read', 'music', 'mv', 'mine'].indexOf(tab) < 0) tab = 'read';
    S.tab = tab;
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
    $$('#tabs button, #bottomNav button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === tab); });
    $('#view-read').classList.toggle('hidden', tab !== 'read');
    $('#view-music').classList.toggle('hidden', tab !== 'music');
    $('#view-mv').classList.toggle('hidden', tab !== 'mv');
    $('#view-mine').classList.toggle('hidden', tab !== 'mine');
    if (tab === 'music' && !S.music.ready) { S.music.ready = true; musicPing(); }
    if (tab === 'mv' && !S.mv.songs.length && !S.mv.loading) loadMvFeed();
    if (tab === 'mine') {
      renderMine();
      if (!S.mine.pinged) { S.mine.pinged = true; pingMine(); }
    }
  }

  $('#tabs').onclick = function (e) {
    var b = e.target.closest('button[data-tab]');
    if (b) switchTab(b.dataset.tab);
  };
  $('#bottomNav').onclick = function (e) {
    var b = e.target.closest('button[data-tab]');
    if (b) switchTab(b.dataset.tab);
  };
  // 已经打开 /app/ 时，从管理台或外链再跳到 #music 只改 hash，不会重载页面
  window.addEventListener('hashchange', function () {
    switchTab((location.hash || '').replace('#', '') || 'read');
  });
  $('#readSeg').onclick = function (e) {
    var b = e.target.closest('button[data-mode]');
    if (b) setReadMode(b.dataset.mode);
  };
  $('#readGo').onclick = function () { setReadMode('search', { render: false }); searchRead(); };
  var shelfBtn = $('#readShelfBtn');
  if (shelfBtn) shelfBtn.onclick = function () { dsBridge() ? openDsShelf() : openShelfPanel(); };
  $('#readQ').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { setReadMode('search', { render: false }); searchRead(); }
  });
  $('#musicSeg').onclick = function (e) {
    var b = e.target.closest('button[data-mode]');
    if (b) setMusicMode(b.dataset.mode);
  };
  $('#musicGo').onclick = function () {
    var q = $('#musicQ').value.trim();
    if (q) searchMusic(q); else { setMusicMode('search'); $('#musicQ').focus(); }
  };
  $('#musicQ').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      var q = $('#musicQ').value.trim();
      if (q) searchMusic(q);
    }
  });

  $('#mvGo').onclick = function () {
    var q = $('#mvQ').value.trim();
    if (q) searchMv(q); else loadMvFeed(true);
  };
  $('#mvQ').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      var q = $('#mvQ').value.trim();
      if (q) searchMv(q);
    }
  });
  $('#mvChips').onclick = function (e) {
    var chip = e.target.closest('[data-mvq]');
    if (!chip) return;
    $$('#mvChips .chip').forEach(function (c) { c.classList.toggle('on', c === chip); });
    $('#mvQ').value = chip.dataset.mvq || '';
    searchMv(chip.dataset.mvq || '');
  };
  $('#mvClose').onclick = closeMv;
  $('#mvModal').addEventListener('close', cleanupMv);
  $('#mvModal').addEventListener('click', function (e) { if (e.target === this) closeMv(); });

  $('#mineShelf').onclick = function () { dsBridge() ? openDsShelf() : openShelfPanel(); };
  $('#mineFav').onclick = function () {
    S.music.pendingLove = true;
    switchTab('music');
    if (S.music.boards.length) renderBoard();
    else if (S.music.ready) loadBoards();
  };
  $('#mineAdmin').onclick = function () {
    var url = '/admin/' + (TOKEN ? '?token=' + encodeURIComponent(TOKEN) : '');
    window.open(url, '_blank', 'noopener');
  };
  $('#mineRefresh').onclick = function () {
    S.mine.pinged = true;
    renderMine();
    pingMine();
    if (S.music.ready) { S.music.boards = []; loadBoards(); }
  };

  $('#rdBack').onclick = function () {
    closeToc();
    saveReadPos();
    $('#reader').classList.add('hidden');
    var audio = $('#rdBody audio'); if (audio) audio.pause();
  };
  $('#rdTocBtn').onclick = openToc;
  $('#rdTocClose').onclick = closeToc;
  $('#rdTocMask').addEventListener('click', function (e) { if (e.target === this) closeToc(); });
  $('#rdPrev').onclick = function () { if (S.read.chapter > 0) openChapter(S.read.chapter - 1); };
  $('#rdNext').onclick = function () {
    var n = (S.read.detail && S.read.detail.chapters || []).length;
    if (n && S.read.chapter + 1 < n) openChapter(S.read.chapter + 1);
  };
  var font = Number(localStorage.getItem('wy-font') || 19);
  function applyFont() { $('#rdBody').style.fontSize = font + 'px'; localStorage.setItem('wy-font', String(font)); }
  $('#rdBig').onclick = function () { font = Math.min(28, font + 1); applyFont(); };
  $('#rdSmall').onclick = function () { font = Math.max(14, font - 1); applyFont(); };
  $('#rdWarm').onclick = function () { $('#reader').classList.toggle('warm'); localStorage.setItem('wy-warm', $('#reader').classList.contains('warm') ? '1' : '0'); };
  if (localStorage.getItem('wy-warm') === '1') $('#reader').classList.add('warm');
  applyFont();

  var saveTimer = null;
  $('#rdScroll').addEventListener('scroll', function () {
    updateReadProgress();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveReadPos, 260);
  }, { passive: true });
  // 手机上左右轻点翻章；选中文字/点音频控件时不抢手势
  $('#rdScroll').addEventListener('click', function (e) {
    if (S.read.readingType !== 'text') return;
    if (e.target.closest('audio, button, a')) return;
    if (String(window.getSelection && window.getSelection().toString() || '').trim()) return;
    var r = this.getBoundingClientRect();
    var x = e.clientX - r.left;
    if (x > r.width * 0.72) $('#rdNext').click();
    else if (x < r.width * 0.28) $('#rdPrev').click();
  });

  // 发现页滚到接近底部自动取下一页；也保留「加载更多」按钮给键盘/无滚动场景。
  $('#readBody').addEventListener('scroll', maybeDiscoverMore, { passive: true });
  var musicBody = $('.music-body');
  if (musicBody) musicBody.addEventListener('scroll', maybeMusicMore, { passive: true });

  initMusicPlayer();

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var now = $('#musicNow');
      if (now && now.classList.contains('expanded')) { setNowExpanded(false); return; }
      var toc = $('#rdTocMask');
      if (toc && !toc.classList.contains('hidden')) { closeToc(); return; }
      $('#rdBack').click();
      return;
    }
    if ($('#reader').classList.contains('hidden')) return;
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === 'ArrowLeft') $('#rdPrev').click();
    if (e.key === 'ArrowRight') $('#rdNext').click();
  });

  // 模块源是子服务起来后才注册的（聚多多 30s，LX 60s），首屏拿到的列表会缺它们：
  // 头两分钟补两次，之后不再打扰
  setTimeout(loadSources, 25_000);
  setTimeout(loadSources, 70_000);

  setReadMode('discover', { render: false });
  setMusicMode('board', false);
  loadShelf();
  loadDiscover();
  loadSources().then(function () {
    switchTab((location.hash || '').replace('#', '') || 'read');
    // 深链：/app/?source=<源id> 直接把该源当 Web 源打开；?q= 搜索；?open=源|条目 开详情
    var src0 = params.get('source');
    if (src0) {
      var hit = S.sources.filter(function (s) { return s.id === src0; })[0];
      if (hit && ['novel', 'comic', 'audio', 'rss'].indexOf(hit.mediaType) >= 0) {
        S.read.source = src0;
        setReadMode('discover', { render: false });
        renderSources('read', S.sources.filter(function (s) { return ['novel', 'comic', 'audio', 'rss'].indexOf(s.mediaType) >= 0; }));
        browseSource({ source: src0, page: 1 });
      }
    }
    var q0 = params.get('q');
    if (q0) { $('#readQ').value = q0; setReadMode('search', { render: false }); searchRead(); }
    applyDeepLink();
  });
})();
