  /* ---------------- 我的 ---------------- */
  function mineText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function mineRecentRow(s, i) {
    return '<button class="mine-track" type="button" data-mine-recent="' + i + '">' +
      '<span class="mine-track-n">' + String(i + 1).padStart(2, '0') + '</span>' +
      '<span class="mine-track-i"><b>' + esc(s.title || s.name || '未命名歌曲') + '</b>' +
      '<small>' + esc([s.artist, s.album].filter(Boolean).join(' · ') || '未知歌手') + '</small></span>' +
      '<span class="mine-track-d">' + fmtDur(s.duration) + '</span></button>';
  }

  function renderMineRecent(list) {
    var host = $('#mineRecentList');
    if (host) {
      host.innerHTML = list.length
        ? list.slice(0, 4).map(mineRecentRow).join('')
        : '<div class="mine-empty"><span>还没有播放记录</span><button class="btn sm" id="mineGoMusic" type="button">去听歌</button></div>';
    }
    var more = $('#mineRecentMore');
    if (more) {
      more.disabled = !list.length;
      more.textContent = list.length ? '查看全部' : '暂无记录';
    }
  }

  function renderMine() {
    var favN = loadLocalFavs().length;
    var recent = loadRecentPlays();
    mineText('#mineFavN', favN + ' 首');
    mineText('#mineRecentN', String(recent.length));
    mineText('#mineState', '本机收藏与播放记录 · 服务运行中');
    renderMineRecent(recent);
    loadMineStats();
  }

  /** 源池和模块统计只在进入「我的」时取一次，30 秒内不重复请求。 */
  function loadMineStats(force) {
    if (S.mine.statsLoading) return;
    if (!force && S.mine.statsAt && Date.now() - S.mine.statsAt < 15000) return;
    S.mine.statsLoading = true;
    Promise.all([
      api('/api/v1/pool', {}, 12000).catch(function () { return null; }),
      api('/api/v1/modules', {}, 12000).catch(function () { return null; })
    ]).then(function (all) {
      var pool = (all[0] && all[0].stats) || {};
      var usable = pool.trusted != null ? pool.trusted : pool.ok;
      var mods = (all[1] && all[1].summary) || {};
      mineText('#minePoolOk', usable == null ? '—' : String(usable));
      mineText('#minePoolTotal', '全池 ' + (pool.total == null ? '—' : pool.total));
      mineText('#mineModRun', (mods.running == null ? '—' : mods.running) + '/' + (mods.total == null ? '—' : mods.total));
      mineText('#mineModTotal', '共 ' + (mods.total == null ? '—' : mods.total) + ' 个');
      S.mine.statsAt = Date.now();
      if (S.mine.statsRetries < 3) {
        S.mine.statsRetries += 1;
        setTimeout(function () { S.mine.statsAt = 0; loadMineStats(true); }, 5000);
      }
    }).finally(function () {
      S.mine.statsLoading = false;
    });
  }

  function pingMine() {
    var el = $('#minePing');
    if (el) el.textContent = '检测中';
    api('/api/v1/ping', {}, 8000).then(function () {
      if (el) el.textContent = '正常';
      mineText('#mineState', '本机收藏与播放记录 · 服务运行中');
      loadMineStats();
    }).catch(function () {
      if (el) el.textContent = '异常';
      mineText('#mineState', '服务暂时不可达，请检查端口或令牌');
    });
  }
