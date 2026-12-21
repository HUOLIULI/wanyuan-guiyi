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
    $('#musicTip').textContent = '正在连接在线曲库…';
    subApi('ping').then(function () {
      $('#musicTip').textContent = '在线曲库 · ' + SUB.user;
      pill('音乐已连接', 'ok');
      if (S.music.mode === 'home') loadMusicHome();
      else if (S.music.mode === 'board') { loadBoards(); loadRecommend(); }
      else if (!S.music.songs.length) $('#musicList').innerHTML = '<div class="empty"><b>搜一首歌</b><span>输入歌名或歌手，回车开始</span></div>';
    }).catch(function (e) {
      pill('音乐未连接', 'bad');
      var fail = '<div class="board-empty"><b>在线曲库未连接</b><span class="err">' + esc(e.message) + '</span>' +
        '<div style="margin-top:14px"><button class="btn sm" id="musicRetry" type="button">重试连接</button></div></div>';
      if (S.music.mode === 'board') $('#musicBoard').innerHTML = fail;
      else if (S.music.mode === 'home') $('#musicHome').innerHTML = fail;
      else $('#musicList').innerHTML = fail;
      var retry = $('#musicRetry');
      if (retry) retry.onclick = function () { musicPing(); };
      api('/api/v1/music/status', {}, 8000).then(function (st) {
        if (st && st.online) $('#musicTip').textContent = '在线曲库未连接 · 多平台搜索与播放仍可用';
        else $('#musicTip').innerHTML = '<span class="err">音乐服务未就绪：' + esc(e.message) + '</span>';
      }).catch(function () {
        $('#musicTip').innerHTML = '<span class="err">音乐服务未就绪：' + esc(e.message) + '</span>';
      });
    });
  }

  function setMusicMode(mode, render) {
    mode = mode === 'search' ? 'search' : mode === 'board' ? 'board' : 'home';
    S.music.mode = mode;
    if (mode !== 'home' || render !== false) S.music.homeView = 'main';
    $$('#musicSeg button').forEach(function (b) { b.classList.toggle('on', b.dataset.mode === mode); });
    var showList = mode === 'search' || (mode === 'home' && S.music.homeView === 'detail');
    var home = $('#musicHome');
    if (home) home.classList.toggle('hidden', mode !== 'home' || showList);
    $('#musicBoard').classList.toggle('hidden', mode !== 'board');
    $('#musicList').classList.toggle('hidden', !showList);
    var search = $('#musicSearch');
    if (search) search.classList.toggle('hidden', mode !== 'search');
    $('#musicQ').placeholder = '搜歌名 / 歌手，支持试听';
    if (mode === 'search') setTimeout(function () { $('#musicQ').focus(); }, 30);
    if (render === false) return;
    if (mode === 'home' && S.music.homeView === 'main') loadMusicHome();
    if (mode === 'board') loadBoards();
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
    // 上游偶尔把「暂无 / 未知」当 sourceName 下发；这种占位值不能出现在标签和副标题里。
    var BAD = /^(暂无|未知|未知来源|unknown|null|undefined|-)$/i;
    var cands = [s && s.fallback && s.fallback.sourceName, s && s.sourceName];
    for (var i = 0; i < cands.length; i++) {
      var n = String(cands[i] || '').trim();
      if (n && !BAD.test(n)) return n;
    }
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
    var BAD = /^(暂无|未知|未知专辑|unknown|null|undefined|-)$/i;
    var vals = [s.artist, s.album].map(function (x) { return String(x || '').trim(); }).filter(function (x) { return x && !BAD.test(x); });
    return vals.join(' · ') || '未知歌手';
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
          '<b>' + esc(r.name) + '</b><small>' + esc([r.creator, sourceOf(r)].filter(Boolean).join(' · ')) + '</small></button>';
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


