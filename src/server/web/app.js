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
      discover: null, discoverAt: 0, readingType: '', pages: 0, restoring: 0
    },
    music: { queue: [], index: -1, songs: [], mode: 'board', boards: [], boardId: '', boardName: '', query: '', ready: false }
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
    // 手机上没有空间摆 170 个横向 chip：给一个原生下拉，选中即切源。
    // 桌面仍用 chip 条，两套控件共用同一个 S[tab].source。
    var pick = document.getElementById(tab + 'Pick');
    if (!pick) {
      pick = document.createElement('select');
      pick.id = tab + 'Pick';
      pick.className = 'srcpick';
      pick.setAttribute('aria-label', '选择阅读源');
      host.parentNode.insertBefore(pick, host);
      pick.addEventListener('change', function () {
        S[tab].source = pick.value;
        renderSources(tab, list);
        if (tab === 'read') showReadHome();
      });
    }
    pick.innerHTML = rows.map(function (s) {
      return '<option value="' + esc(s.id) + '">' + esc(s.name || s.id) + (s.mediaType ? ' · ' + sourceLabel(s.mediaType) : '') + '</option>';
    }).join('');
    pick.value = S[tab].source || '';
    pick.hidden = !list.length;
    host.innerHTML = rows.map(function (s) {
      return '<div class="src' + (S[tab].source === s.id ? ' on' : '') + '" data-id="' + esc(s.id) + '" title="' + esc(s.id) + '">' +
        '<b>' + esc(s.name || s.id) + '</b><small>' + sourceLabel(s.mediaType) + '</small></div>';
    }).join('') || '<div class="empty" style="padding:22px 8px"><span>没有可用源</span></div>';
    host.onclick = function (e) {
      var row = e.target.closest('.src');
      if (!row) return;
      S[tab].source = row.dataset.id;
      renderSources(tab, list);
      if (tab === 'read') showReadHome();
    };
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

  function loadDiscover(force) {
    if (!force && S.read.discover && Date.now() - S.read.discoverAt < 10 * 60_000) {
      renderDiscover(S.read.discover);
      return;
    }
    $('#readBody').innerHTML = discoverSkeleton();
    api('/api/v1/discover', { limit: 12, refresh: force ? '1' : undefined }, 30000)
      .then(function (d) {
        S.read.discover = d || {};
        S.read.discoverAt = Date.now();
        renderDiscover(S.read.discover);
      })
      .catch(function (e) {
        $('#readBody').innerHTML = viewEmpty('书架暂时没拼出来',
          '<span class="err">' + esc(e.message) + '</span><br>可以先用搜索，书源还在线。', 'read',
          '<button class="btn primary" id="discoverSearch">去搜索</button>');
        var b = $('#discoverSearch');
        if (b) b.onclick = function () { setReadMode('search', { render: false }); $('#readQ').focus(); };
      });
  }

  function discoverBook(it, kind, i) {
    var label = kind === 'comic' ? '漫画' : kind === 'audio' ? '听书' : '小说';
    var cover = it.cover || '';
    var sub = [it.author || '', it.lastChapter || it.remarks || ''].filter(Boolean).join(' · ');
    return '<div class="book" data-kind="' + esc(kind) + '" data-i="' + i + '">' +
      '<div class="bcover bk-kind" data-kind="' + label + '">' + coverImg(cover, label.charAt(0)) + '</div>' +
      '<b>' + esc(it.title) + '</b><span>' + esc(sub) + '</span></div>';
  }

  function renderDiscover(d) {
    d = d || {};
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
    var metaText = (stats.ok ? stats.ok + ' 个源在线 · ' : '') + (stats.items ? stats.items + ' 本可读' : '');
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
      '<button class="btn sm" id="discoverSearch">直接搜索</button></div></div>';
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
  }

  function searchRead() {
    var q = $('#readQ').value.trim();
    if (!q) return showReadHome();
    showReadSearching(q);
    api('/api/v1/search', { wd: q, source: S.read.source || undefined, limit: 36 }, 7000)
      .then(function (d) {
        S.read.items = d.items || [];
        S.read.mode = 'search';
        if (!S.read.items.length) return readEmpty(q);
        $('#readBody').innerHTML = readItemsHtml(S.read.items, S.read.source);
        bindReadCards(S.read.items);
      })
      .catch(function (e) { $('#readBody').innerHTML = viewEmpty('搜索失败', '<span class="err">' + esc(e.message) + '</span>'); });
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
      S.read.mode = 'search';
      if (!items.length) return readEmpty(q, '这几个源也没有，换个关键词，或点上面的书源下拉换一个源', true);
      $('#readBody').innerHTML = readItemsHtml(items, S.read.source);
      bindReadCards(items);
    });
  }

  function showReadHome() {
    S.read.mode = 'search';
    S.read.detail = null;
    var src = S.sources.filter(function (s) { return s.id === S.read.source; })[0];
    $('#readBody').innerHTML = viewEmpty(src ? (src.name + ' · 输入关键词开始') : '先选一个书源', '搜索之后点开就能读；小说出正文，漫画出图，听书直接播。', 'read');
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
        body.innerHTML =
          '<div class="detail"><div class="poster">' + coverImg(d.cover, '书') + '</div>' +
          '<div><h2>' + esc(d.title || item.title) + '</h2>' +
          '<div class="sub">' + esc([d.author, d.kind, d.status].filter(Boolean).join(' · ')) + '</div>' +
          '<p class="intro">' + esc(d.intro || '暂无简介') + '</p>' +
          '<div class="chips"><span class="chip on">' + (chapters.length ? chapters.length + ' 章' : '暂无目录') + '</span>' +
          '<button class="chip" id="rdStart">' + (chapters.length ? '从第一章开始' : '直接打开') + '</button></div>' +
          (chapters.length ? '<div class="episodes" id="rdChs">' + chapters.map(function (c, i) {
            return '<button class="ep" data-i="' + i + '">' + esc(c.title || ('第 ' + (i + 1) + ' 章')) + '</button>';
          }).join('') + '</div>' : '') +
          '</div></div>';
        $('#rdStart').onclick = function () { openChapter(0); };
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

  function openToc() {
    var mask = $('#rdTocMask');
    var list = $('#rdTocList');
    if (!mask || !list) return;
    var chapters = (S.read.detail && S.read.detail.chapters) || [];
    var n = $('#rdTocN');
    if (n) n.textContent = chapters.length ? chapters.length + ' 章' : '暂无目录';
    if (!chapters.length) {
      list.innerHTML = '<div class="rd-toc-empty">这条源没有目录，直接用底部按钮翻页。</div>';
    } else {
      list.innerHTML = chapters.map(function (c, i) {
        return '<button class="rd-toc-item' + (i === S.read.chapter ? ' on' : '') + '" type="button" data-i="' + i + '">' +
          '<i>' + (i + 1) + '</i><span>' + esc(c.title || ('第 ' + (i + 1) + ' 章')) + '</span></button>';
      }).join('');
      list.onclick = function (e) {
        var b = e.target.closest('.rd-toc-item');
        if (!b) return;
        closeToc();
        openChapter(Number(b.dataset.i));
      };
    }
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
    $('#musicTip').textContent = '正在连 LX 同步服务…';
    subApi('ping').then(function () {
      $('#musicTip').textContent = 'LX 同步服务 · ' + SUB.user;
      if (S.music.mode === 'board') loadBoards();
      else if (!S.music.songs.length) $('#musicList').innerHTML = '<div class="empty"><b>搜一首歌</b><span>输入歌名或歌手，回车开始</span></div>';
    }).catch(function (e) {
      $('#musicBoard').innerHTML = '<div class="board-empty"><b>LX 服务未就绪</b><span class="err">' + esc(e.message) + '</span></div>';
      api('/api/v1/music/status', {}, 8000).then(function (st) {
        if (st && st.online) $('#musicTip').textContent = 'LX 未就绪 · 多平台搜索与播放仍可用';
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

  function loadBoards() {
    if (S.music.boards.length) { renderBoard(); return; }
    $('#musicBoard').innerHTML = '<div class="board-empty"><b>正在取榜单…</b><span>从 LX 同步服务读取公开榜单</span></div>';
    subApi('getPlaylists').then(function (res) {
      var raw = (res.playlists && res.playlists.playlist) || [];
      if (!Array.isArray(raw)) raw = raw ? [raw] : [];
      var mine = raw.filter(function (p) { return String(p.id || '') === 'love'; });
      var boards = raw.filter(function (p) { return String(p.id || '').indexOf('lb_') === 0; });
      S.music.boards = mine.concat(boards);
      if (!boards.length) {
        $('#musicBoard').innerHTML = '<div class="board-empty"><b>榜单还没开</b><span>LX 的公开榜单开关没打开，仍可直接搜歌。</span>' +
          '<div style="margin-top:14px"><button class="btn primary" id="boardToSearch">去搜索</button></div></div>';
        var b = $('#boardToSearch');
        if (b) b.onclick = function () { setMusicMode('search'); $('#musicQ').focus(); };
        return;
      }
      renderBoard();
    }).catch(function (e) {
      $('#musicBoard').innerHTML = '<div class="board-empty"><b>榜单读取失败</b><span class="err">' + esc(e.message) + '</span>' +
        '<div style="margin-top:14px"><button class="btn" id="boardRetry">重试</button></div></div>';
      var b = $('#boardRetry');
      if (b) b.onclick = function () { S.music.boards = []; loadBoards(); };
    });
  }

  function renderBoard() {
    var boards = S.music.boards;
    if (!boards.length) return;
    var hot = boards.filter(function (b) { return /热歌榜/.test(boardLabel(b.name)); })[0] || boards[0];
    var active = boards.some(function (b) { return b.id === S.music.boardId; }) ? S.music.boardId : hot.id;
    var activeBoard = boards.filter(function (b) { return b.id === active; })[0] || hot;
    var today = new Date();
    var date = today.getFullYear() + '.' + String(today.getMonth() + 1).padStart(2, '0') + '.' + String(today.getDate()).padStart(2, '0');
    $('#musicBoard').innerHTML =
      '<div class="board-head"><div class="board-head-main"><span class="eyebrow">LX CHARTS / DAILY</span><h1>音乐榜单</h1>' +
      '<p id="boardSub">' + esc(boardDisplay(activeBoard)) + ' · 实时热歌</p></div>' +
      '<div class="board-head-side"><div class="board-date">' + date + ' · ' + boards.length + ' 个歌单</div>' +
      '<button class="btn sm primary" id="boardPlayAll" type="button">' + ICONS.play + '<span>播放全部</span></button></div></div>' +
      '<div class="board-tabs" id="boardTabs">' + boards.map(function (b) {
        return '<button class="board-tab' + (b.id === active ? ' on' : '') + '" data-bid="' + esc(b.id) + '">' + esc(boardDisplay(b)) + '</button>';
      }).join('') + '</div><div id="boardBody"></div>';
    $('#boardTabs').onclick = function (e) {
      var b = e.target.closest('.board-tab');
      if (b) loadBoard(b.dataset.bid);
    };
    $('#musicBoard').onclick = function (e) {
      var row = e.target.closest('[data-i]');
      if (row && row.dataset.i !== '') playSong(Number(row.dataset.i));
    };
    var pa = $('#boardPlayAll');
    if (pa) pa.onclick = function () { if (S.music.songs.length) playSong(0); };
    loadBoard(active);
  }

  function loadBoard(id) {
    var board = S.music.boards.filter(function (b) { return b.id === id; })[0];
    if (!board) return;
    S.music.boardId = id;
    S.music.boardName = boardDisplay(board);
    $$('#boardTabs .board-tab').forEach(function (b) { b.classList.toggle('on', b.dataset.bid === id); });
    var sub = $('#boardSub');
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
      S.music.songs = entries;
      S.music.index = -1;
      S.music.boardName = boardDisplay({ ...board, name: p.name || board.name });
      if (sub) sub.textContent = S.music.boardName + ' · 共 ' + entries.length + ' 首';
      $('#musicTip').textContent = 'LX 同步服务 · ' + S.music.boardName + ' ' + entries.length + ' 首';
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
    var top = songs.slice(0, 3);
    var slots = [
      { n: 1, cls: 'p1', i: 0, s: top[0] },
      { n: 2, cls: 'p2', i: 1, s: top[1] },
      { n: 3, cls: 'p3', i: 2, s: top[2] }
    ].filter(function (x) { return x.s; });
    // 领奖台视觉顺序：2 / 1 / 3，中间最高
    var order = slots.slice().sort(function (a, b) { return (a.cls === 'p1' ? 1 : a.cls === 'p2' ? 0 : 2) - (b.cls === 'p1' ? 1 : b.cls === 'p2' ? 0 : 2); });
    var podium = '<div class="podium">' + order.map(function (x) {
      var s = x.s;
      return '<div class="podium-item ' + x.cls + '" data-i="' + x.i + '">' +
        '<div class="pcover">' + songCoverMarkup(songCover(s), '音') + '</div>' +
        '<div class="prank">0' + x.n + '</div><b title="' + esc(s.title || s.name) + '">' + esc(s.title || s.name) + '</b><span>' + esc(s.artist || '') + '</span></div>';
    }).join('') + '</div>';
    var rest = songs.slice(3, 53);
    var list = '<div class="board-list">' + rest.map(function (s, k) {
      return trackRow(s, k + 3, true);
    }).join('') + '</div>';
    host.innerHTML = podium + list;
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

  function searchMusic(q) {
    if (!q) return;
    S.music.query = q;
    setMusicMode('search', false);
    $('#musicList').innerHTML = '<div class="empty"><b>搜索中…</b><span>正在向 LX + 多平台曲库取结果</span></div>';
    var lx = subApi('search3', { query: q, songCount: 60, artistCount: 0, albumCount: 0 })
      .then(function (res) { return (res.searchResult3 && res.searchResult3.song) || []; })
      .catch(function () { return []; });
    var box = api('/api/v1/music/search', { q: q, limit: 30, sources: 'kuwo,qq,migu,kugou,netease' }, 16000)
      .then(function (res) { return (res && res.songs) || []; })
      .catch(function () { return []; });
    Promise.all([lx, box]).then(function (both) {
      var raw = (both[0] || []).concat(both[1] || []);
      var songs = uniqueTracks(raw);
      S.music.songs = songs;
      S.music.index = -1;
      if (!songs.length) {
        $('#musicList').innerHTML = '<div class="empty"><b>没搜到</b><span>换个歌名/歌手，或换一首原唱</span></div>';
        return;
      }
      var lxCount = (both[0] || []).length;
      var boxCount = (both[1] || []).length;
      $('#musicTip').textContent = 'LX ' + lxCount + ' 首 · 多平台 ' + boxCount + ' 首 · 合并后 ' + songs.length + ' 首';
      $('#musicList').innerHTML = '<div class="search-head"><div><span class="eyebrow">SEARCH RESULT / MULTI-SOURCE</span>' +
        '<b>“' + esc(q) + '”</b><span>找到 ' + songs.length + ' 首，同曲版本已合并</span></div>' +
        '<button class="btn sm primary" id="searchPlayAll" type="button">' + ICONS.play + '<span>播放全部</span></button></div>' +
        songs.map(function (s, i) { return trackRow(s, i, false); }).join('');
      $('#musicList').onclick = function (e) {
        var row = e.target.closest('.song');
        if (row) playSong(Number(row.dataset.i));
      };
      var pa = $('#searchPlayAll');
      if (pa) pa.onclick = function () { playSong(0); };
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
    paintTransport();
    paintQueue();
    updateProgress();
  }

  /** 当前平台直链失效时，用同曲名/歌手找另一平台的可播版本。
   *  先走 Go 多平台聚合（酷我/QQ/咪咕），再退回 LX 的 kw_ 搜索。 */
  function switchPlaybackSource(s) {
    var title = s.title || s.name || '';
    var q = [title, s.artist].filter(Boolean).join(' ').trim();
    if (!q) { $('#musicTip').innerHTML = '<span class="err">这首暂时没有可用音源</span>'; return; }
    $('#musicTip').textContent = '当前音源不可用，正在自动换源…';
    api('/api/v1/music/resolve', {
      name: title,
      artist: s.artist || '',
      prefer: 'kuwo,qq,migu,kugou,netease',
      limit: 10
    }, 22000).then(function (alt) {
      if (!alt || !alt.streamPath) throw new Error('no box source');
      var a = AUDIO || $('#nowAudio');
      s.fallback = alt;
      a.src = withModuleToken(alt.streamPath);
      a.load();
      $('#nowQuality').textContent = [qualityOf(s), sourceOf(s)].filter(Boolean).join(' · ') + ' · 自动换源';
      $('#musicTip').textContent = '已自动切换到' + (alt.sourceName || '多平台') + '音源';
      var p = a.play();
      if (p && p.catch) p.catch(function () { paintTransport(); });
    }).catch(function () {
      // 多平台没解析到，再退回 LX 里更稳的 kw_ 出口。
      return subApi('search3', { query: q, songCount: 20, artistCount: 0, albumCount: 0 })
        .then(function (res) {
          var list = (res.searchResult3 && res.searchResult3.song) || [];
          var alt = list.filter(function (x) { return x && x.id && x.id !== s.id; }).sort(function (a, b) {
            var rank = function (x) { return /^kw_/i.test(x.id) ? 0 : (/^mg_/i.test(x.id) ? 1 : 2); };
            return rank(a) - rank(b);
          })[0];
          if (!alt) throw new Error('no alternative source');
          var a = AUDIO || $('#nowAudio');
          delete s.fallback;
          a.src = subUrl('stream', { id: alt.id, maxBitrate: 320 });
          a.load();
          $('#nowQuality').textContent = [qualityOf(alt), sourceOf(alt)].filter(Boolean).join(' · ') + ' · 自动换源';
          $('#musicTip').textContent = '已自动切换到' + (sourceOf(alt) || '备用') + '音源';
          var p = a.play();
          if (p && p.catch) p.catch(function () { paintTransport(); });
        });
    }).catch(function () {
      $('#musicTip').innerHTML = '<span class="err">这首暂时没有可用音源，换一首或换个平台试试</span>';
      paintTransport();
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
      switchPlaybackSource(s);
      return;
    }
    a.src = src;
    a.load();
    paintNow();
    var p = a.play();
    if (p && p.catch) p.catch(function () { paintTransport(); });
  }

  function paintFav() {
    var btn = $('#nowFav');
    if (!btn) return;
    var s = currentSong();
    var on = !!(s && s.starred);
    btn.disabled = !s || s.provider === 'musicbox';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    var label = btn.querySelector('span');
    if (label) label.textContent = on ? '已收藏' : '收藏';
    else btn.textContent = on ? '已收藏' : '收藏';
  }

  function toggleFav() {
    var s = currentSong();
    if (!s || !s.id) return;
    if (s.provider === 'musicbox') {
      $('#musicTip').textContent = '多平台曲目暂不支持收藏；在 LX 曲目里收藏会同步到「我的喜爱」';
      return;
    }
    var next = !s.starred;
    var btn = $('#nowFav');
    if (btn) btn.disabled = true;
    subApi(next ? 'star' : 'unstar', { id: s.id })
      .then(function () {
        s.starred = next;
        paintFav();
        $('#musicTip').textContent = next ? '已收藏到「我的喜爱」' : '已取消收藏';
      })
      .catch(function (e) {
        if (btn) btn.disabled = false;
        $('#musicTip').innerHTML = '<span class="err">收藏失败：' + esc(e.message) + '</span>';
      });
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

  /* ---------------- 交互接线 ---------------- */
  function switchTab(tab) {
    if (['read', 'music'].indexOf(tab) < 0) tab = 'read';
    S.tab = tab;
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
    $$('#tabs button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === tab); });
    $('#view-read').classList.toggle('hidden', tab !== 'read');
    $('#view-music').classList.toggle('hidden', tab !== 'music');
    if (tab === 'music' && !S.music.ready) { S.music.ready = true; musicPing(); }
  }

  $('#tabs').onclick = function (e) {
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
    // 深链：/app/?q=剑来 直接出结果，/app/?open=<源id>|<条目id> 直接开详情
    var q0 = params.get('q');
    if (q0) { $('#readQ').value = q0; setReadMode('search', { render: false }); searchRead(); }
    applyDeepLink();
  });
})();
