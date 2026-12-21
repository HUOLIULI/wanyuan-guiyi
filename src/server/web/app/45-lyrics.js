  function parseLyricText(text) {
    var raw = String(text || '').replace(/\r/g, '').trim();
    if (!raw) return [];
    var out = [];
    raw.split('\n').forEach(function (line) {
      if (/^\s*\[[a-z]+:/i.test(line)) return;
      var re = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
      var m;
      var stamps = [];
      var after = [];
      var before = '';
      var prev = 0;
      while ((m = re.exec(line))) {
        if (stamps.length) after[stamps.length - 1] = line.slice(prev, m.index);
        else before = line.slice(0, m.index);
        var frac = m[3] ? Number(('0.' + m[3]).slice(0, 4)) : 0;
        stamps.push(Number(m[1]) * 60 + Number(m[2]) + frac);
        prev = re.lastIndex;
      }
      if (!stamps.length) {
        var plain = line.replace(/^\s+|\s+$/g, '');
        if (plain) out.push({ t: out.length * 4, text: plain });
        return;
      }
      after[stamps.length - 1] = line.slice(prev);
      var body = (before + after.join('')).replace(/\s+/g, ' ').trim();
      if (!body) return;
      // 逐字时间戳（QQ 常见：`[00:01]晴[00:02]天...`）只保留整行一次，
      // 多个行首时间戳才代表同一句歌词重复出现。
      var innerText = after.slice(0, -1).some(function (s) { return !!String(s).trim(); });
      var starts = innerText ? [stamps[0]] : stamps.slice();
      if (!innerText && !String(after[after.length - 1]).trim() && starts.length > 1) starts.pop();
      starts.forEach(function (t) { out.push({ t: t, text: body }); });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out.filter(function (x, i, arr) {
      return i === 0 || x.t !== arr[i - 1].t || x.text !== arr[i - 1].text;
    });
  }
  function lyricEmpty(msg, retry) {
    var body = $('#nowLrcBody');
    if (!body) return;
    body.innerHTML = '<div class="now-lyric-empty">' + esc(msg || '暂无歌词') +
      (retry ? '<button type="button" class="btn sm" id="lrcRetry">重试</button>' : '') + '</div>';
    var b = $('#lrcRetry');
    if (b) b.onclick = function () {
      // 手动重试要清掉 10 分钟缓存键，否则刚失败会直接复用空结果。
      S.music.lyricKey = '';
      S.music.lyricAt = 0;
      loadLyrics();
    };
  }

  function paintLyricHighlight(forceTime) {
    var data = S.music.lyric;
    if (!data || !data.lines || !data.lines.length) return;
    var a = AUDIO || $('#nowAudio');
    var t = Number(forceTime);
    if (!isFinite(t)) t = Number(a && a.currentTime) || 0;
    var idx = -1;
    for (var i = 0; i < data.lines.length; i++) {
      if (data.lines[i].t <= t + 0.12) idx = i;
      else break;
    }
    if (idx === data.at) return;
    data.at = idx;
    var rows = $$('#nowLrcBody p');
    rows.forEach(function (p, k) { p.classList.toggle('on', k === idx); });
    var on = rows[idx];
    var body = $('#nowLrcBody');
    if (on && body && S.music.lyricOn) {
      var top = on.offsetTop - body.clientHeight / 2 + on.offsetHeight / 2;
      body.scrollTop = Math.max(0, top);
    }
  }

  function renderLyrics(lines) {
    var body = $('#nowLrcBody');
    if (!body) return;
    S.music.lyric = { lines: lines || [], at: -2 };
    if (!lines || !lines.length) { lyricEmpty('纯音乐 / 暂无歌词'); return; }
    body.innerHTML = lines.map(function (x, i) {
      return '<p data-i="' + i + '">' + esc(x.text) + '</p>';
    }).join('');
    paintLyricHighlight(0);
  }

  function loadLyrics() {
    var s = currentSong();
    if (!s || !s.id) { lyricEmpty('先播放一首歌'); return; }
    var key = favKey(s);
    var body = $('#nowLrcBody');
    if (S.music.lyricKey === key && S.music.lyric && Date.now() - S.music.lyricAt < 600000) {
      renderLyrics(S.music.lyric.lines || []);
      return;
    }
    S.music.lyricKey = key;
    S.music.lyricAt = Date.now();
    if (body) body.innerHTML = '<div class="now-lyric-empty">正在加载歌词…</div>';
    var title = s.title || s.name || '';
    var done = function (text) {
      if (favKey(currentSong()) !== key) return false;
      var raw = String(text || '').trim();
      // 上游偶尔把「纯音乐，请欣赏」当歌词返回；去掉时间轴后整段只是提示语，不要渲染。
      var plain = raw.replace(/\[[^\]]*\]/g, '').trim();
      if (/^(纯音乐|instrumental|lyrics?\s+not\s+found|no\s+lyrics)/i.test(plain)) return false;
      var lines = parseLyricText(raw);
      if (!lines.length) return false;
      renderLyrics(lines);
      return true;
    };
    // 多渠道歌词兜底：当前平台 → LRCLIB → 同名曲目换平台。
    // 以前这里只换一次平台，musicbox 返回空字符串时就直接显示「暂无歌词」，
    // 所以会出现「能播但歌词经常没有」。
    var fallbackLyrics = function () {
      var params = {
        name: title,
        artist: s.artist || '',
        album: s.album || '',
        duration: s.duration || ''
      };
      if (s.provider === 'musicbox') {
        params.id = boxRawId(s);
        params.source = s.source || s.platform || '';
        params.extra = s.extra ? (typeof s.extra === 'string' ? s.extra : JSON.stringify(s.extra)) : '';
      }
      return api('/api/v1/music/lyrics/any', params, 28000).then(function (res) {
        if (!done(res && res.lrc)) throw new Error('歌词内容为空');
        return res;
      });
    };
    if (s.provider === 'musicbox') {
      api('/api/v1/music/lyrics', {
        // 搜索结果里的 id 是 box_<平台>_<原始ID>，musicbox 的 /lyric 只认原始 ID；
        // 把前缀整串发过去，上游查不到歌，前端就表现为「歌词不显示」。
        id: boxRawId(s),
        source: s.source || s.platform || '',
        name: title,
        artist: s.artist || '',
        album: s.album || '',
        extra: s.extra ? (typeof s.extra === 'string' ? s.extra : JSON.stringify(s.extra)) : ''
      }, 12000).then(function (res) {
        if (done(res && res.lrc)) return null;
        return fallbackLyrics();
      }).catch(function () {
        return fallbackLyrics();
      }).catch(function () {
        lyricEmpty('暂无歌词（已试当前平台 / LRCLIB / 多平台）', true);
      });
      return;
    }
    subApi('getLyrics', { artist: s.artist || '', title: title }).then(function (res) {
      var l = res.lyrics || {};
      var text = l.value || l.lyrics || l.text || '';
      // Subsonic 在曲库没收录时会回一段英文提示，不是歌词；当成空结果去多平台补。
      if (!text || /lyrics?\s+not\s+found|not\s+found\s+in\s+library|no\s+lyrics/i.test(text)) return fallbackLyrics();
      if (!done(text)) return fallbackLyrics();
      return null;
    }).catch(function () {
      // LX 没收录时用多平台 / LRCLIB 补，比直接空着有用。
      return fallbackLyrics();
    }).catch(function () { lyricEmpty('暂无歌词', true); });
  }

