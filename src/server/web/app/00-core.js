/**
 * 万源音乐 / MV 前端：音乐（LX 的 Subsonic 出口 + 多平台兜底）/ MV（多平台视频）。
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
    tab: 'music',
    music: {
      queue: [], index: -1, songs: [], mode: 'home', boards: [], boardId: '', boardName: '', query: '', ready: false,
      boardPage: 1, boardPageSize: 30, searchAll: [], searchQ: '',
      searchBoxPage: 1, searchBoxHasMore: false, searchMoreLoading: false,
      recs: [], recsAt: 0, recLoading: false, recActive: '', recName: '',
      sourcePref: 'auto', lyric: null, lyricOn: false, lyricKey: '', lyricAt: 0, localFavs: [],
      group: '', pendingLove: false,
      homeAt: 0, homeLoading: false, daily: [], newest: [], artists: [], genres: [],
      homeView: 'main', homeTitle: '', homeSongs: [], homeBackMode: 'home'
    },
    mv: {
      songs: [], q: '', loading: false, active: '', seq: 0,
      page: 0, hasMore: true, loadingMore: false, seen: {}
    },
    mine: { pinged: false, statsAt: 0, statsLoading: false, statsRetries: 0 }
  };

  /** 上游曲库偶尔把 R&B 之类返回成 R&#38;B / R&amp;B，展示前先解一层实体，再统一转义。 */
  function decodeEntities(v) {
    var s = String(v == null ? '' : v);
    for (var pass = 0; pass < 2; pass += 1) {
      s = s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, function (m, code) {
        if (code.charAt(0) === '#') {
          var hex = code.charAt(1).toLowerCase() === 'x';
          var n = parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
          return isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : m;
        }
        return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[code.toLowerCase()] || m;
      });
    }
    return s;
  }

  function esc(v) {
    return decodeEntities(v).replace(/[&<>"']/g, function (c) {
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

  /** 音乐搜索/榜单滚到底自动追加；阅读页删掉后仍由音乐列表使用。 */
  function maybeMusicMore() {
    if (S.music.mode !== 'search' || S.music.searchMoreLoading || !S.music.searchBoxHasMore) return;
    var body = $('.music-body');
    if (!body) return;
    if (body.scrollHeight - body.scrollTop - body.clientHeight > 320) return;
    loadMoreMusicSearch();
  }

