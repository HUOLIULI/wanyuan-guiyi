  /* ---------------- 音乐首页：每日推荐 / 新碟 / 歌手 / 风格 / 最近播放 ---------------- */
  var HOME_TTL = 5 * 60_000;

  function musicHomeSkeleton() {
    return '<div class="home-hero"><div><span class="eyebrow">DISCOVER / DAILY</span><h1>今天听什么</h1>' +
      '<p>正在按在线曲库整理每日推荐…</p></div></div>' +
      '<div class="home-sec"><div class="home-skeleton"></div><div class="home-skeleton"></div><div class="home-skeleton"></div></div>';
  }

  function loadMusicHome(force) {
    if (S.music.homeLoading) return;
    if (!force && S.music.homeAt && Date.now() - S.music.homeAt < HOME_TTL && S.music.daily.length) {
      renderMusicHome();
      return;
    }
    S.music.homeLoading = true;
    var host = $('#musicHome');
    if (host && S.music.homeView === 'main') host.innerHTML = musicHomeSkeleton();
    var dailyP = subApi('getRecommendedSongs', { size: 14 }).then(function (res) {
      return ((res.recommendedSongs && res.recommendedSongs.song) || []).map(normalizeLx);
    }).catch(function () { return []; });
    var albumP = subApi('getAlbumList2', { type: 'newest', size: 14, offset: 0 }).then(function (res) {
      return ((res.albumList2 && res.albumList2.album) || []);
    }).catch(function () { return []; });
    var artistP = subApi('getArtists').then(function (res) {
      var idx = (res.artists && res.artists.index) || [];
      var out = [];
      idx.forEach(function (group) {
        (group.artist || []).forEach(function (a) { out.push(a); });
      });
      return out;
    }).catch(function () { return []; });
    var genreP = subApi('getGenres').then(function (res) {
      return ((res.genres && res.genres.genre) || []);
    }).catch(function () { return []; });
    var recP = api('/api/v1/music/recommend', { limit: 12, refresh: force ? '1' : undefined }, 20000)
      .then(function (d) { return (d && d.playlists) || []; }).catch(function () { return []; });
    Promise.all([dailyP, albumP, artistP, genreP, recP]).then(function (all) {
      S.music.daily = uniqueTracks(all[0] || []);
      S.music.newest = all[1] || [];
      var artists = (all[2] || []).slice();
      // 新装的曲库还没有本地歌手目录时，从新碟歌手补一组入口，避免首页「热门歌手」整块空白。
      if (artists.length < 8) {
        var seenArtist = {};
        artists.forEach(function (a) {
          seenArtist[String(a.name || '').toLowerCase()] = 1;
        });
        S.music.newest.forEach(function (a) {
          var name = String(a.artist || '').trim();
          if (!name || name === 'LX Music' || seenArtist[name.toLowerCase()]) return;
          seenArtist[name.toLowerCase()] = 1;
          artists.push({
            id: a.artistId || ('artist_' + encodeURIComponent(name)),
            name: name,
            songCount: Number(a.songCount) || 0,
            artistImageUrl: a.coverArt ? subUrl('getCoverArt', { id: a.coverArt }) : ''
          });
        });
      }
      S.music.artists = artists.slice(0, 18);
      S.music.genres = (all[3] || []).slice(0, 14);
      S.music.recs = all[4] || [];
      S.music.recsAt = Date.now();
      S.music.homeAt = Date.now();
      S.music.homeLoading = false;
      renderMusicHome();
    }).catch(function (e) {
      S.music.homeLoading = false;
      if (host) host.innerHTML = '<div class="board-empty"><b>首页没取到</b><span class="err">' + esc(e.message) + '</span>' +
        '<div style="margin-top:14px"><button class="btn sm" id="homeRetry">重试</button></div></div>';
      var b = $('#homeRetry');
      if (b) b.onclick = function () { loadMusicHome(true); };
    });
  }

  function homeSection(title, sub, body, extra) {
    if (!body) return '';
    return '<section class="home-sec"><div class="home-sec-head"><div><span class="eyebrow">' + esc(extra || 'WANYUAN MUSIC') + '</span>' +
      '<b>' + esc(title) + '</b><span>' + esc(sub || '') + '</span></div></div>' + body + '</section>';
  }

  function renderMusicHome() {
    if (S.music.homeView === 'detail') { renderHomeList(); return; }
    var host = $('#musicHome');
    if (!host) return;
    var daily = S.music.daily || [];
    var albums = S.music.newest || [];
    var artists = S.music.artists || [];
    var genres = S.music.genres || [];
    var recs = S.music.recs || [];
    var recent = loadRecentPlays();
    var favs = loadLocalFavs();

    var dailyRows = daily.slice(0, 10).map(function (s, i) { return trackRow(s, i, false); }).join('');
    var dailyHtml = dailyRows
      ? '<div class="songlist home-songlist">' + dailyRows + '</div>'
      : '<div class="home-empty">在线曲库还没给出每日推荐，稍后点「换一批」。</div>';

    var recHtml = recs.length ? '<div class="home-rail">' + recs.map(function (r, i) {
      var cover = r.cover ? '<img src="' + esc(proxyImg(r.cover)) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '<span class="home-note">' + esc((r.name || '歌').slice(0, 1)) + '</span>';
      return '<button class="home-card" type="button" data-home-rec="' + i + '">' +
        '<span class="home-cover">' + cover + '<i class="home-play">' + ICONS.play + '</i></span>' +
        '<b>' + esc(r.name) + '</b><small>' + esc([r.creator, sourceOf(r)].filter(Boolean).join(' · ')) + '</small></button>';
    }).join('') + '</div>' : '';

    var albumHtml = albums.length ? '<div class="home-rail">' + albums.map(function (a, i) {
      var cover = a.coverArt || a.id;
      var url = cover ? (/^https?:\/\//i.test(cover) ? cover : subUrl('getCoverArt', { id: cover })) : '';
      return '<button class="home-card" type="button" data-home-album="' + i + '">' +
        '<span class="home-cover album">' + songCoverMarkup(url, '碟') + '</span>' +
        '<b>' + esc(a.name || a.title || '未命名专辑') + '</b><small>' + esc(a.artist || '未知歌手') + '</small></button>';
    }).join('') + '</div>' : '';

    var artistHtml = artists.length ? '<div class="home-rail home-artists">' + artists.map(function (a, i) {
      var img = a.artistImageUrl || '';
      var url = img ? (/^https?:\/\//i.test(img) ? img : subUrl('getCoverArt', { id: img })) : '';
      var face = url ? '<img src="' + esc(proxyImg(url)) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '<span>' + esc((a.name || '?').slice(0, 1)) + '</span>';
      return '<button class="home-artist" type="button" data-home-artist="' + i + '"><span class="home-face">' + face + '</span>' +
        '<b>' + esc(a.name) + '</b><small>' + esc((a.songCount || 0) + ' 首') + '</small></button>';
    }).join('') + '</div>' : '';

    var genreHtml = genres.length ? '<div class="home-chips">' + genres.map(function (g, i) {
      return '<button class="chip" type="button" data-home-genre="' + i + '">' + esc(g.value || g.name || '风格') + '</button>';
    }).join('') + '</div>' : '';

    var recentRows = recent.length ? '<div class="songlist home-songlist">' + recent.map(function (s, i) {
      return '<div class="song" data-home-recent="' + i + '">' +
        '<div class="n">' + String(i + 1).padStart(2, '0') + '</div>' +
        '<div class="scover">' + songCoverMarkup(songCover(s), '音') + '</div>' +
        '<div class="i"><b title="' + esc(s.title || s.name) + '">' + esc(s.title || s.name) + '</b><span>' + esc(trackMeta(s)) + '</span></div>' +
        '<div class="td"><span class="dur">' + fmtDur(s.duration) + '</span></div></div>';
    }).join('') + '</div>' : '';

    var quick = '<div class="home-quick">' +
      '<button type="button" class="home-quick-card" id="homeFavQuick"><span>♥</span><b>我的收藏</b><small>' + favs.length + ' 首</small></button>' +
      '<button type="button" class="home-quick-card" id="homeRecentQuick"><span>↻</span><b>最近播放</b><small>' + recent.length + ' 首</small></button>' +
      '<button type="button" class="home-quick-card" id="homeSearchQuick"><span>⌕</span><b>搜索歌曲</b><small>曲库 + 多平台</small></button>' +
      '</div>';

    host.innerHTML = '<div class="home-hero"><div><span class="eyebrow">DISCOVER / DAILY</span><h1>今天听什么</h1>' +
      '<p>每日推荐 ' + daily.length + ' 首 · 新碟 ' + albums.length + ' 张 · 歌手 ' + artists.length + ' 位 · 风格 ' + genres.length + ' 类</p></div>' +
      '<button class="btn sm" id="homeRefresh" type="button">换一批</button></div>' +
      quick +
      homeSection('每日推荐', '按你的曲库与收藏生成', dailyHtml, 'DAILY MIX') +
      homeSection('精选歌单', '来自在线曲库与多平台', recHtml, 'PLAYLISTS') +
      homeSection('新碟速递', '最近上架专辑', albumHtml, 'NEW RELEASES') +
      homeSection('曲库歌手', '按曲库内歌曲数排序', artistHtml, 'ARTISTS') +
      homeSection('按风格听', '点一个风格直接听', genreHtml, 'GENRES') +
      (recentRows ? homeSection('最近播放', '本机记录 · 最多 12 首', recentRows, 'RECENT') : '');

    host.onclick = function (e) {
      var refresh = e.target.closest('#homeRefresh');
      if (refresh) { loadMusicHome(true); return; }
      if (e.target.closest('#homeFavQuick')) { openMyFavorites(); return; }
      if (e.target.closest('#homeSearchQuick')) { setMusicMode('search'); return; }
      if (e.target.closest('#homeRecentQuick')) { openHomeList('最近播放', loadRecentPlays(), '本机记录'); return; }
      var rec = e.target.closest('[data-home-rec]');
      if (rec) { var r = recs[Number(rec.dataset.homeRec)]; if (r) loadRecPlaylist(r); return; }
      var alb = e.target.closest('[data-home-album]');
      if (alb) { openHomeAlbum(albums[Number(alb.dataset.homeAlbum)]); return; }
      var art = e.target.closest('[data-home-artist]');
      if (art) { openHomeArtist(artists[Number(art.dataset.homeArtist)]); return; }
      var gen = e.target.closest('[data-home-genre]');
      if (gen) { openHomeGenre(genres[Number(gen.dataset.homeGenre)]); return; }
      var rp = e.target.closest('[data-home-recent]');
      if (rp) {
        var list = loadRecentPlays();
        S.music.songs = list;
        S.music.index = -1;
        playSong(Number(rp.dataset.homeRecent));
        return;
      }
      var row = e.target.closest('[data-i]');
      if (row) {
        S.music.songs = daily;
        S.music.index = -1;
        playSong(Number(row.dataset.i));
      }
    };
  }

  function openHomeList(title, songs, sub) {
    var list = uniqueTracks(songs || []);
    S.music.homeView = 'detail';
    S.music.homeTitle = title || '歌单';
    S.music.homeSub = sub || '';
    S.music.homeSongs = list;
    S.music.songs = list;
    S.music.index = -1;
    setMusicMode('home', false);
    renderHomeList();
    var body = $('.music-body');
    if (body) body.scrollTop = 0;
  }

  function renderHomeList() {
    var host = $('#musicList');
    if (!host) return;
    var songs = S.music.homeSongs || [];
    var head = '<div class="search-head"><div><span class="eyebrow">COLLECTION / ' + esc(S.music.homeSub || 'WANYUAN') + '</span>' +
      '<b>' + esc(S.music.homeTitle || '歌单') + '</b><span>' + songs.length + ' 首 · 点击即播</span></div>' +
      '<div class="home-list-acts"><button class="btn sm" id="homeBack" type="button">返回推荐</button>' +
      (songs.length ? '<button class="btn sm primary" id="homePlayAll" type="button">' + ICONS.play + '<span>播放全部</span></button>' : '') + '</div></div>';
    host.innerHTML = head + (songs.length
      ? '<div class="songlist">' + songs.map(function (s, i) { return trackRow(s, i, false); }).join('') + '</div>'
      : '<div class="board-empty"><b>这里是空的</b><span>换一张专辑或换一个风格看看</span></div>');
    host.onclick = function (e) {
      if (e.target.closest('#homeBack')) { closeHomeList(); return; }
      if (e.target.closest('#homePlayAll')) { if (songs.length) playSong(0); return; }
      var row = e.target.closest('.song');
      if (row) playSong(Number(row.dataset.i));
    };
  }

  function closeHomeList() {
    S.music.homeView = 'main';
    setMusicMode('home', false);
    renderMusicHome();
  }

  function openHomeAlbum(album) {
    if (!album || !album.id) return;
    $('#musicTip').textContent = '正在打开专辑…';
    subApi('getAlbum', { id: album.id }).then(function (res) {
      var a = res.album || {};
      var songs = (a.song || []).map(normalizeLx);
      openHomeList(a.name || album.name || '专辑', songs, a.artist || album.artist || '专辑');
      $('#musicTip').textContent = '专辑 · ' + (a.name || album.name || '') + ' · ' + songs.length + ' 首';
    }).catch(function (e) {
      $('#musicTip').innerHTML = '<span class="err">专辑打开失败：' + esc(e.message || '接口不可用') + '</span>';
    });
  }

  function openHomeArtist(artist) {
    if (!artist || !artist.id) return;
    $('#musicTip').textContent = '正在打开歌手…';
    subApi('getArtist', { id: artist.id }).then(function (res) {
      var a = res.artist || {};
      var albums = (a.album || []).slice(0, 4);
      var hot = (a.song || []).map(normalizeLx);
      if (!albums.length) {
        openHomeList(a.name || artist.name || '歌手', hot, '歌手');
        return;
      }
      return Promise.all(albums.map(function (al) {
        return subApi('getAlbum', { id: al.id }).then(function (r) {
          return ((r.album && r.album.song) || []).map(normalizeLx);
        }).catch(function () { return []; });
      })).then(function (lists) {
        var songs = hot.slice();
        lists.forEach(function (list) { songs = songs.concat(list); });
        openHomeList(a.name || artist.name || '歌手', songs, '歌手 · ' + albums.length + ' 张专辑');
        $('#musicTip').textContent = '歌手 · ' + (a.name || artist.name || '') + ' · ' + songs.length + ' 首';
      });
    }).catch(function (e) {
      $('#musicTip').innerHTML = '<span class="err">歌手打开失败：' + esc(e.message || '接口不可用') + '</span>';
    });
  }

  function openHomeGenre(genre) {
    var name = genre && (genre.value || genre.name);
    if (!name) return;
    $('#musicTip').textContent = '正在取「' + name + '」…';
    subApi('getSongsByGenre', { genre: name, count: 60 }).then(function (res) {
      var songs = ((res.songsByGenre && res.songsByGenre.song) || []).map(normalizeLx);
      openHomeList(name, songs, '风格');
      $('#musicTip').textContent = '风格 · ' + name + ' · ' + songs.length + ' 首';
    }).catch(function (e) {
      $('#musicTip').innerHTML = '<span class="err">风格取歌失败：' + esc(e.message || '接口不可用') + '</span>';
    });
  }

  function openMyFavorites() {
    switchTab('music');
    var list = loadLocalFavs();
    openHomeList('我的收藏', list, '本机收藏');
    if (!list.length) $('#musicTip').textContent = '本机收藏 · 还没有收藏歌曲';
  }

  function loadRecentPlays() {
    try {
      var list = JSON.parse(localStorage.getItem('wy-music-recent') || '[]');
      return Array.isArray(list) ? list.filter(function (x) { return x && x.id; }).slice(0, 12) : [];
    } catch (e) { return []; }
  }

  function rememberPlay(s) {
    if (!s || !s.id) return;
    var list = loadRecentPlays().filter(function (x) { return favKey(x) !== favKey(s); });
    var copy = {};
    Object.keys(s).forEach(function (k) { if (k !== 'fallback') copy[k] = s[k]; });
    copy.at = Date.now();
    list.unshift(copy);
    try { localStorage.setItem('wy-music-recent', JSON.stringify(list.slice(0, 12))); } catch (e) { /* 无痕模式忽略 */ }
  }

  function loadRecPlaylist(rec) {
    if (!rec) return;
    setMusicMode('board', false);
    S.music.recActive = rec.source + '|' + rec.id;
    S.music.recName = rec.name || '精选歌单';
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
      $('#musicTip').textContent = '精选歌单 · ' + S.music.recName + ' ' + songs.length + ' 首';
      renderBoardBody();
    }).catch(function (e) {
      if (host) host.innerHTML = '<div class="board-empty"><b>歌单没打开</b><span class="err">' + esc(e.message) + '</span></div>';
    });
  }

