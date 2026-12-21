  /* ---------------- 交互接线 ---------------- */
  function switchTab(tab) {
    if (['music', 'mv', 'mine'].indexOf(tab) < 0) tab = 'music';
    S.tab = tab;
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
    $$('#tabs button, #bottomNav button').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === tab); });
    $('#view-music').classList.toggle('hidden', tab !== 'music');
    $('#view-mv').classList.toggle('hidden', tab !== 'mv');
    $('#view-mine').classList.toggle('hidden', tab !== 'mine');
    // 顶部「音乐已连接」是全局状态，不是音乐页专属。直接打开 #mv / #mine 时
    // 也必须探一次后端，否则页面内容已经出来，状态却一直停在「未连接」。
    if (!S.music.ready) { S.music.ready = true; musicPing(); }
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
    switchTab((location.hash || '').replace('#', '') || 'music');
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
  var mvMoreBtn = $('#mvMoreBtn');
  if (mvMoreBtn) mvMoreBtn.onclick = loadMoreMv;
  var mvPage = $('.mv-page');
  if (mvPage) mvPage.addEventListener('scroll', maybeMvMore, { passive: true });
  var mvMoreSentinel = $('#mvMore');
  if (mvMoreSentinel && 'IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      if (entries.some(function (en) { return en.isIntersecting; })) maybeMvMore(true);
    }, { rootMargin: '360px 0px' }).observe(mvMoreSentinel);
  }
  $('#mvClose').onclick = closeMv;
  $('#mvModal').addEventListener('close', cleanupMv);
  $('#mvModal').addEventListener('click', function (e) { if (e.target === this) closeMv(); });

  $('#mineFav').onclick = function () {
    switchTab('music');
    openMyFavorites();
  };
  $('#mineAdmin').onclick = function () {
    var url = '/admin/' + (TOKEN ? '?token=' + encodeURIComponent(TOKEN) : '');
    window.open(url, '_blank', 'noopener');
  };
  $('#mineRefresh').onclick = function () {
    S.mine.pinged = true;
    S.mine.statsAt = 0;
    S.mine.statsRetries = 0;
    renderMine();
    pingMine();
    loadMineStats(true);
    if (S.music.ready) { S.music.boards = []; loadBoards(); }
  };

  var mineRecentList = $('#mineRecentList');
  if (mineRecentList) mineRecentList.onclick = function (e) {
    if (e.target.closest('#mineGoMusic')) { switchTab('music'); return; }
    var row = e.target.closest('[data-mine-recent]');
    if (!row) return;
    var list = loadRecentPlays();
    if (!list.length) return;
    S.music.songs = list;
    S.music.index = -1;
    switchTab('music');
    playSong(Number(row.dataset.mineRecent));
  };
  var mineRecentMore = $('#mineRecentMore');
  if (mineRecentMore) mineRecentMore.onclick = function () {
    var list = loadRecentPlays();
    if (!list.length) return;
    switchTab('music');
    openHomeList('最近播放', list, '本机记录');
  };

  var musicBody = $('.music-body');
  if (musicBody) musicBody.addEventListener('scroll', maybeMusicMore, { passive: true });

  initMusicPlayer();

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var now = $('#musicNow');
    if (now && now.classList.contains('expanded')) { setNowExpanded(false); return; }
    var pop = $('#nowSrcPop');
    if (pop && !pop.hidden) { pop.hidden = true; return; }
  });

  setMusicMode('home', false);
  switchTab((location.hash || '').replace('#', '') || 'music');
  var q0 = params.get('q');
  if (q0) {
    switchTab('music');
    searchMusic(q0);
  }
})();
