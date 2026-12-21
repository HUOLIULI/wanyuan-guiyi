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

  function renderMvMeta(errText) {
    var el = $('#mvMeta');
    if (!el) return;
    if (errText) { el.textContent = errText; return; }
    var n = (S.mv.songs || []).length;
    if (S.mv.loading && !n) {
      el.textContent = S.mv.q ? '正在搜索「' + S.mv.q + '」…' : '正在连接 MV 源…';
    } else if (n) {
      el.textContent = '已加载 ' + n + ' 支 · ' + (S.mv.hasMore ? '滚动自动加载' : '已到底') +
        (S.mv.q ? ' · 搜索「' + S.mv.q + '」' : ' · 推荐');
    } else if (S.mv.q) {
      el.textContent = '搜索「' + S.mv.q + '」暂无结果';
    } else {
      el.textContent = '暂无 MV';
    }
  }

  function renderMv() {
    var host = $('#mvBody');
    if (!host) return;
    renderMvMeta();
    var songs = S.mv.songs || [];
    var more = $('#mvMore');
    if (more) more.classList.toggle('hidden', S.mv.loading || !songs.length || !S.mv.hasMore);
    var moreBtn = $('#mvMoreBtn');
    if (moreBtn && !S.mv.loadingMore) { moreBtn.disabled = false; moreBtn.textContent = '加载更多 MV'; }
    if (S.mv.loading && !songs.length) {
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
    if (S.mv.loadingMore) {
      var btn = $('#mvMoreBtn');
      if (btn) { btn.disabled = true; btn.textContent = '正在加载…'; }
    }
    host.onclick = function (e) {
      var card = e.target.closest('.mv-card');
      if (!card || card.dataset.mi === undefined) return;
      openMv(Number(card.dataset.mi));
    };
  }

  function appendMvSongs(list) {
    var added = 0;
    (list || []).forEach(function (s) {
      if (!s) return;
      var key = String(s.id || '') || (String(s.title || '') + '|' + String(s.artist || ''));
      if (S.mv.seen[key]) return;
      S.mv.seen[key] = 1;
      S.mv.songs.push(s);
      added += 1;
    });
    return added;
  }

  function mvQueryForPage(page) {
    if (S.mv.q) return { path: '/api/v1/music/mv/search', query: { q: S.mv.q, limit: 30, page: page }, timeout: 30000 };
    return { path: '/api/v1/music/mv/feed', query: { limit: 24, page: page }, timeout: 30000 };
  }

  function loadMvFeed(force) {
    if (force) {
      S.mv.songs = [];
      S.mv.seen = {};
      S.mv.page = 0;
      S.mv.hasMore = true;
      S.mv.q = '';
      $$('#mvChips .chip').forEach(function (c) { c.classList.toggle('on', c.dataset.mvq === ''); });
    } else if (S.mv.songs.length) { renderMv(); return; }
    if (S.mv.loading) return;
    S.mv.loading = true;
    renderMv();
    var req = mvQueryForPage(1);
    api(req.path, req.query, req.timeout).then(function (d) {
      S.mv.songs = [];
      S.mv.seen = {};
      appendMvSongs((d && d.songs) || []);
      S.mv.page = Number(d && d.page) || 1;
      S.mv.hasMore = Boolean(d && d.hasMore);
      S.mv.loading = false;
      renderMv();
    }).catch(function (e) {
      S.mv.loading = false;
      S.mv.songs = [];
      S.mv.hasMore = false;
      renderMv();
      renderMvMeta('MV 源没连上');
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
    $$('#mvChips .chip').forEach(function (c) { c.classList.toggle('on', c.dataset.mvq === q); });
    S.mv.songs = [];
    S.mv.seen = {};
    S.mv.page = 0;
    S.mv.hasMore = true;
    S.mv.loading = true;
    renderMv();
    var req = mvQueryForPage(1);
    api(req.path, req.query, req.timeout).then(function (d) {
      appendMvSongs((d && d.songs) || []);
      S.mv.page = Number(d && d.page) || 1;
      S.mv.hasMore = Boolean(d && d.hasMore);
      S.mv.loading = false;
      renderMv();
      var host = $('#mvBody');
      if (!S.mv.songs.length && host) {
        host.innerHTML = '<div class="board-empty mv-empty"><b>没找到「' + esc(q) + '」的 MV</b><span>换歌手英文名或更短的关键词试试</span></div>';
      }
    }).catch(function (e) {
      S.mv.loading = false;
      S.mv.songs = [];
      S.mv.hasMore = false;
      renderMv();
      renderMvMeta('MV 搜索失败');
      var host = $('#mvBody');
      if (host) host.innerHTML = '<div class="board-empty mv-empty"><b>MV 搜索失败</b><span class="err">' + esc(e.message) + '</span></div>';
    });
  }

  /** 滚动到底自动取下一页；按钮保留给键盘和短列表。 */
  function loadMoreMv() {
    if (S.mv.loading || S.mv.loadingMore || !S.mv.hasMore) return;
    S.mv.loadingMore = true;
    var btn = $('#mvMoreBtn');
    if (btn) { btn.disabled = true; btn.textContent = '正在加载…'; }
    var page = (Number(S.mv.page) || 1) + 1;
    var req = mvQueryForPage(page);
    api(req.path, req.query, req.timeout).then(function (d) {
      var added = appendMvSongs((d && d.songs) || []);
      S.mv.page = Number(d && d.page) || page;
      S.mv.hasMore = Boolean(d && d.hasMore) && added > 0;
      S.mv.loadingMore = false;
      renderMv();
      if (!added) $('#mvMore').classList.add('hidden');
    }).catch(function (e) {
      S.mv.loadingMore = false;
      var b = $('#mvMoreBtn');
      if (b) { b.disabled = false; b.textContent = '加载失败，重试'; }
      renderMvMeta('下一页加载失败');
      var note = $('#mvFootNote');
      if (note) note.innerHTML = '<span class="err">加载下一页失败：' + esc(e.message || '网络错误') + '</span>';
    });
  }

  function maybeMvMore(force) {
    if (S.tab !== 'mv' || S.mv.loading || S.mv.loadingMore || !S.mv.hasMore) return;
    var page = $('.mv-page');
    if (!page) return;
    if (!force && page.scrollHeight - page.scrollTop - page.clientHeight > 420) return;
    loadMoreMv();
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

