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

