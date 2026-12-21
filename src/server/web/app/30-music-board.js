  function localBoard() {
    return { id: 'local-love', name: '我的喜爱', local: true };
  }

  function loadBoards() {
    if (S.music.boards.length) { renderBoard(); return; }
    $('#musicBoard').innerHTML = '<div class="board-empty"><b>正在取榜单…</b><span>从在线曲库读取公开榜单</span></div>';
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
        $('#musicTip').textContent = '在线曲库未连接 · 本机收藏可用';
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
      $('#musicTip').textContent = '在线曲库 · ' + S.music.boardName + ' ' + entries.length + ' 首';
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

