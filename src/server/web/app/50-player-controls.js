  function closeSourcePop() {
    var pop = $('#nowSrcPop');
    if (pop && !pop.hidden) pop.hidden = true;
    var sb = $('#nowSource');
    if (sb) sb.setAttribute('aria-expanded', 'false');
    var now = $('#musicNow');
    if (now) now.classList.remove('src-open');
  }

  /** 换源弹层按播放器形态定位：全屏时放在控制栏上方，mini 时放在播放器上方，
   *  避免压住「词 / 收藏 / 关闭」按钮，点歌词却误触到音源。 */
  function placeSourcePop() {
    var now = $('#musicNow');
    var btn = $('#nowSource');
    var pop = $('#nowSrcPop');
    if (!now || !btn || !pop || pop.hidden) return;
    // 桌面播放器是右侧常驻卡，继续用 CSS 的 bottom:62px，不要按手机形态上移。
    if (!window.matchMedia('(max-width: 800px)').matches) {
      pop.style.top = '';
      pop.style.bottom = '';
      return;
    }
    var nr = now.getBoundingClientRect();
    var br = btn.getBoundingClientRect();
    var ph = pop.offsetHeight || 140;
    var top = br.top - ph - 10;
    if (now.classList.contains('expanded')) {
      top = Math.max(nr.top + 12, top);
    } else {
      // mini 播放器不把弹层压在自己身上，直接浮在它上方。
      top = Math.min(top, nr.top - ph - 8);
      top = Math.max(8, top);
    }
    pop.style.top = Math.round(top - nr.top) + 'px';
    pop.style.bottom = 'auto';
  }

  function toggleLyrics(open) {
    var host = $('#nowLrc');
    var btn = $('#nowLyric');
    if (!host) return;
    var next = open === undefined ? host.hidden : !!open;
    if (next) closeSourcePop();
    host.hidden = !next;
    S.music.lyricOn = next;
    var now = $('#musicNow');
    if (now) now.classList.toggle('lyric-open', next);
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
    rememberPlay(s);
    delete s.fallback;
    $$('#musicList .song').forEach(function (x, k) { x.classList.toggle('on', k === i); });
    $$('#musicHome .song').forEach(function (x, k) { x.classList.toggle('on', k === i); });
    $$('#musicBoard .brow, #musicBoard .podium-item').forEach(function (x) {
      if (x.dataset.i !== undefined) x.classList.toggle('on', Number(x.dataset.i) === i);
    });
    var a = AUDIO || $('#nowAudio');
    if (!a) return;
    var src = streamOf(s);
    if (!src) {
      paintNow();
      // 歌词面板没开也预取：用户点「词」时直接有内容，不用先等 3–10 秒。
      loadLyrics();
      switchPlaybackSource(s);
      return;
    }
    a.src = src;
    a.load();
    paintNow();
    // 切歌/自动下一首都重新按新歌预取；面板没开也填好缓存，
    // 避免打开歌词时先看到「暂无歌词」再等请求。
    loadLyrics();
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
    if (open) closeSourcePop();
    // 收起全屏时必须同时收起歌词；否则 mini 播放器会被歌词面板撑高，压住页面。
    if (!open) {
      var lrc = $('#nowLrc');
      if (lrc && !lrc.hidden) toggleLyrics(false);
    }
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
        if (!sourcePop.hidden) requestAnimationFrame(placeSourcePop);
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

