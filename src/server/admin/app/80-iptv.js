  // ---------------- IPTV 直播 ----------------
  var tvState = { sources: [], channels: [], stats: null, polling: false, q: '', shown: 80, onlyOk: false, showHidden: false, editing: '', selected: {}, viewKeys: [], batchBusy: false, orderBusy: false, drag: null, hls: null, playerKey: '', epg: null, epgInit: false };

  function fmtKbps(v){
    if (v === null || v === undefined || !isFinite(v)) return '-';
    return v >= 1000 ? (Math.round(v / 100) / 10) + ' Mbps' : v + ' kbps';
  }
  function fmtMs(v){ return (v === null || v === undefined || !isFinite(v)) ? '-' : Math.round(v) + 'ms'; }
  // 刷新记录：默认收起，点开才看最近三次；手机上不占常驻高度
  function refreshHistory(s){
    var h = (s && s.history) || [];
    if (!h.length) return null;
    var rows = h.map(function(e){
      var text;
      if (e.result === 'failed') text = '失败：' + (e.error || '未知错误');
      else if (e.result === 'unchanged') text = '无变化（已确认）';
      else if (e.programmes) text = '更新：' + (e.channels || 0) + ' 个台 / ' + e.programmes + ' 条节目';
      else text = '更新：' + (e.lines || e.channels || 0) + ' 条线路';
      return el('div', { class: 'muted', style: 'font-size:12px;line-height:1.55', text: fmtTime(e.at) + ' · ' + text });
    });
    return el('details', { style: 'margin-top:4px' }, [
      el('summary', { class: 'muted', style: 'font-size:12px;cursor:pointer', text: '最近 ' + h.length + ' 次刷新' }),
      el('div', { style: 'padding:4px 0 0 10px' }, rows)
    ]);
  }
  function tvHealthMeta(h){
    h = h || {};
    var reason = h.reason || '';
    if (reason === 'refresh_failed') return { cls: 'bad', text: '拉取失败', note: '上游拉取失败，频道表可能已过期' };
    if (reason === 'all_lines_failed') return { cls: 'bad', text: '全失效', note: '已测线路全部不通' };
    if (reason === 'partial_availability') return { cls: 'warn', text: '部分可用', note: '可用线路 ' + (h.ratio || 0) + '%' };
    if (reason === 'mostly_available') return { cls: 'ok', text: '健康', note: '可用线路 ' + (h.ratio || 0) + '%' };
    if (reason === 'manual_disabled') return { cls: 'muted', text: '已停用', note: '手动停用，不参与输出' };
    if (reason === 'unprobeable') return { cls: 'muted', text: '需 mpv', note: '只有 ffmpeg 协议线路，HTTP 测不了' };
    if (reason === 'no_lines') return { cls: 'muted', text: '无频道', note: '上游没有解析出频道' };
    if (reason === 'insufficient_samples') return { cls: 'muted', text: '样本不足', note: '已测线路太少，暂不下结论' };
    return { cls: 'muted', text: '未测速', note: '还没有测速样本' };
  }

  function loadTv(){
    ensureIptvExtras();
    loadTvProxy();
    loadTvDedupe();
    api('/api/v1/iptv').then(function(d){
      tvState.stats = d;
      tvState.sources = d.sources || [];
      renderTvSources();
      renderTvLinks();
      loadEpg(true);
      return loadTvChannels();
    }).catch(fail);
  }

  function loadTvChannels(keepMore){
    if (!keepMore) tvState.shown = 80;
    var q = '/api/v1/iptv/channels?limit=2000'
      + (tvState.q ? '&q=' + encodeURIComponent(tvState.q) : '')
      + (tvState.onlyOk ? '&only=ok' : '')
      + (tvState.showHidden ? '&hidden=1' : '');
    return api(q).then(function(d){
      tvState.channels = d.items || [];
      tvState.total = d.total || 0;
      // 换筛选/重载后旧 key 可能已经不在表里，避免批量误伤看不见的频道
      tvState.selected = {};
      renderTvChannels();
      renderTvCount();
    });
  }

  function renderTvCount(){
    var st = tvState.stats || {};
    var c = $('#tvCount');
    if (!c) return;
    var probed = st.probed || 0;
    var alive = st.aliveLines || 0;
    var lines = st.lines || 0;
    // 分母写总线路数、括号里写已测：两条线并排时（「467 条线路」和「可用 68/435」）
    // 分母对不上，看着像数据错了。ffmpeg 协议那几条本来就不参与测速。
    var txt = (st.sourceCount || 0) + ' 个上游 · ' + (st.channels || 0) + ' 个频道 · '
      + lines + ' 条线路 · 可用 ' + alive + ' 条';
    if (st.hiddenChannels) txt += ' · 已隐藏 ' + st.hiddenChannels + ' 个';
    if (st.mergedChannels) txt += ' · 已合并 ' + st.mergedChannels + ' 个';
    if (probed) {
      txt += '（已测 ' + probed + '，' + Math.round((alive / probed) * 100) + '%）';
      if (probed < lines) txt += '，另有 ' + (lines - probed) + ' 条未测/需 mpv';
    }
    c.textContent = txt;
    // 手机上这行本来就要折，时间戳放上去会折成两行；宽屏才补
    if (st.lastProbeAt) c.append(el('span', { class: 'only-wide', text: ' · 最后测速 ' + fmtTime(st.lastProbeAt) }));
  }

  function renderTvSources(){
    var body = $('#tvBody');
    if (!body) return;
    body.replaceChildren();
    var list = tvState.sources;
    var empty = $('#tvEmpty');
    var wrap = $('#tvSrcWrap');
    if (empty) empty.hidden = !!list.length;
    if (wrap) wrap.hidden = !list.length;
    if (!list.length){
      body.append(el('tr', {}, [el('td', { colspan: '5', class: 'muted', text: '还没有 IPTV 源。点「添加源」，贴一个 m3u 或 txt 的直链（例如频道表仓库的 raw 地址）。' })]));
      return;
    }
    list.forEach(function(s, idx){
      var sw = el('input', { type: 'checkbox' });
      sw.checked = !!s.enabled;
      sw.addEventListener('change', function(){
        api('/api/v1/iptv/sources/' + encodeURIComponent(s.id), { method: 'POST', body: { enabled: sw.checked } })
          .then(function(){ toast(sw.checked ? '已启用' : '已停用'); loadTv(); })
          .catch(function(e){ sw.checked = !sw.checked; fail(e); });
      });
      var speed = s.bestKbps ? fmtKbps(s.bestKbps) : (s.probed ? '无可用' : '未测');
      var refresh = el('button', { class: 'btn mini', text: '重拉', onclick: function(){
        busy(refresh, true);
        api('/api/v1/iptv/sources/' + encodeURIComponent(s.id), { method: 'POST', body: { action: 'refresh' } })
          .then(function(r){
            toast(r && r.notModified ? '上游没变化，已确认（不重解析）' : '已重拉：' + ((r && r.channels) || 0) + ' 个频道');
            loadTv();
          })
          .catch(fail).finally(function(){ busy(refresh, false); });
      }});
      var probe = el('button', { class: 'btn mini', text: '测速', onclick: function(){
        busy(probe, true);
        api('/api/v1/iptv/probe', { method: 'POST', body: { ids: [s.id], force: true, background: true } })
          .then(function(){ toast('开始测速'); pollTvProbe(); })
          .catch(fail).finally(function(){ busy(probe, false); });
      }});
      var del = el('button', { class: 'btn mini icon danger', text: '×', title: '删掉这个上游', onclick: function(){
        if (!confirm('删除 IPTV 源「' + s.name + '」？频道表会立即消失。')) return;
        api('/api/v1/iptv/sources/' + encodeURIComponent(s.id), { method: 'DELETE' })
          .then(function(){ toast('已删除'); loadTv(); }).catch(fail);
      }});
      var nameCell = el('td', { class: 'l-name' }, [
        el('div', { text: s.name }),
        el('code', { class: 'muted', text: s.url }),
        el('div', { class: 'sub', text: '上次确认 ' + fmtTime(s.lastSync)
          + (s.backoff ? ' · 连败 ' + (s.failCount || 1) + ' 次，' + fmtTime(s.nextRetryAt) + ' 后再试' : '')
          + (s.error ? ' · ' + s.error : '') })
      ]);
      var log = refreshHistory(s);
      if (log) nameCell.append(log);
      body.append(el('tr', {}, [
        nameCell,
        el('td', { class: 'l-eng', text: s.channels + ' 频道' }),
        el('td', { class: 'l-type muted', text: s.lines + ' 线路' }),
        el('td', { class: 'l-status' }, [
          (function(){
            var hm = tvHealthMeta(s.health);
            return el('span', { class: 'badge ' + hm.cls, text: hm.text, title: hm.note });
          })(),
          el('div', { class: 'q' }, [
            el('span', { class: s.alive ? 'ok' : 'muted', text: '可用 ' + (s.alive || 0) + '/' + (s.probed || 0) }),
            el('span', { class: s.bestKbps ? 'ok' : 'muted', text: speed })
          ])
        ]),
        // 开关和按钮放一起：只有几个上游，不需要单独一列，手机上也能一行点完
        el('td', { class: 'l-act' }, [
          el('div', { class: 'row' }, [el('label', { class: 'sw' }, [sw, el('i')]), refresh, probe, del])
        ])
      ]));
    });
  }

  // ---------------- EPG 节目单 ----------------
  function fmtEpgClock(ms){
    if (!ms) return '--:--';
    var d = new Date(ms);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }

  function loadEpg(noReload){
    return api('/api/v1/iptv/epg').then(function(d){
      tvState.epg = d || null;
      renderEpgSources();
      if (!noReload && tvState.channels.length) loadTvChannels(true);
    }).catch(function(e){
      var st = $('#epgState');
      if (st) st.textContent = '节目单状态读取失败：' + (e && e.message ? e.message : e);
    });
  }

  function renderEpgSources(){
    var box = $('#epgList');
    var cnt = $('#epgCount');
    var state = $('#epgState');
    if (!box) return;
    var d = tvState.epg || {};
    var list = d.sources || [];
    if (cnt) cnt.textContent = list.length
      ? (d.enabled || 0) + ' 个启用 · ' + (d.programmes || 0) + ' 条节目' + (d.stale ? ' · ' + d.stale + ' 个过期' : '')
      : '未接入';
    // 第一次进页面：没源或有过期源就展开，正常有源时收起，别把频道表挤下去
    var panel = $('#epgPanel');
    if (panel && panel.tagName === 'DETAILS' && !tvState.epgInit){
      panel.open = !list.length || (d.stale || 0) > 0;
      tvState.epgInit = true;
    }
    box.replaceChildren();
    if (!list.length){
      box.append(el('p', { class: 'muted', style: 'margin:8px 0 0', text: '还没有节目单源。贴一个 XMLTV 地址，导入后会自动按台名匹配频道。' }));
      if (state) state.textContent = '';
      return;
    }
    list.forEach(function(s, idx){
      var sw = el('input', { type: 'checkbox' });
      sw.checked = !!s.enabled;
      sw.addEventListener('change', function(){
        api('/api/v1/iptv/epg/' + encodeURIComponent(s.id), { method: 'POST', body: { enabled: sw.checked } })
          .then(function(){ toast(sw.checked ? '已启用节目单' : '已停用节目单'); loadEpg(); })
          .catch(function(e){ sw.checked = !sw.checked; fail(e); });
      });
      var refresh = el('button', { class: 'btn mini', text: '刷新', title: '重新下载并解析这个 XMLTV', onclick: function(){
        busy(refresh, true);
        if (state) state.textContent = '正在下载并解析节目单，9MB 的源通常要几秒…';
        api('/api/v1/iptv/epg/' + encodeURIComponent(s.id), { method: 'POST', body: { action: 'refresh' } })
          .then(function(r){
            toast(r && r.notModified
              ? '节目单没变化，已确认（不重解析）'
              : '已刷新：' + ((r && r.channels) || 0) + ' 个台 / ' + ((r && r.programmes) || 0) + ' 条节目');
            if (state) state.textContent = '';
            return loadEpg();
          })
          .catch(function(e){
            if (state) state.textContent = '刷新失败：' + (e && e.message ? e.message : e);
            fail(e);
          })
          .finally(function(){ busy(refresh, false); });
      }});
      var del = el('button', { class: 'btn mini icon danger', text: '×', title: '删除这个节目单源', onclick: function(){
        if (!confirm('删除节目单源「' + s.name + '」？频道上的正在播/下一档会立即消失。')) return;
        api('/api/v1/iptv/epg/' + encodeURIComponent(s.id), { method: 'DELETE' })
          .then(function(){ toast('已删除节目单源'); loadEpg(); })
          .catch(fail);
      }});
      var stale = !!s.stale && !!s.updatedAt;
      var badgeCls = s.error ? 'bad' : (stale ? 'warn' : (s.channels ? 'ok' : 'muted'));
      var badgeText = s.error ? '异常' : (stale ? '过期' : (s.channels ? '已入库' : '未刷新'));
      var ageText = !s.checkedAt ? ' · 未确认' : ((s.ageHours || 0) < 1 ? ' · 刚刚确认' : ' · ' + s.ageHours + ' 小时前确认');
      function move(text, title, off){
        return el('button', {
          class: 'btn mini ghost',
          text: text,
          title: title,
          disabled: off ? 'disabled' : null
        }, []);
      }
      var up = move('↑', '上移：排在前面的源优先，同一频道不再跨源拼接', idx === 0);
      var down = move('↓', '下移：让后面的源优先', idx === (list.length - 1));
      up.addEventListener('click', function(){
        if (up.disabled) return;
        api('/api/v1/iptv/epg/' + encodeURIComponent(s.id), { method: 'POST', body: { action: 'up' } })
          .then(function(){ toast('已上移「' + (s.name || s.url) + '」'); return loadEpg(); })
          .catch(fail);
      });
      down.addEventListener('click', function(){
        if (down.disabled) return;
        api('/api/v1/iptv/epg/' + encodeURIComponent(s.id), { method: 'POST', body: { action: 'down' } })
          .then(function(){ toast('已下移「' + (s.name || s.url) + '」'); return loadEpg(); })
          .catch(fail);
      });
      var epgMain = el('div', { class: 'epg-source-main' }, [
        el('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, [
          el('b', { text: s.name || s.url }),
          el('span', { class: 'badge ' + badgeCls, text: badgeText, title: stale ? '超过 48 小时没刷新，节目时间可能已经不准' : '' })
        ]),
        el('code', { class: 'muted', text: s.url }),
        el('div', { class: 'muted', text: (s.channels || 0) + ' 个台 · ' + (s.programmes || 0) + ' 条节目'
          + ageText
          + (s.backoff ? ' · 连败 ' + (s.failCount || 1) + ' 次，' + fmtTime(s.nextRetryAt) + ' 后再试' : '')
          + (s.error ? ' · ' + s.error : '') })
      ]);
      var epgLog = refreshHistory(s);
      if (epgLog) epgMain.append(epgLog);
      box.append(el('div', { class: 'epg-source-row' }, [
        epgMain,
        el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap;align-items:center' }, [
          el('label', { class: 'sw', title: s.enabled ? '停用节目单' : '启用节目单' }, [sw, el('i')]),
          up, down, refresh, del
        ])
      ]));
    });
  }

  function tvCatchup(c, p){
    api('/api/v1/iptv/channels/catchup', { method: 'POST', body: { key: c.key, start: p.start, end: p.stop } })
      .then(function(d){
        if (!d || !d.url) throw new Error('后端没有返回回看地址');
        tvPreview(c, { url: d.url, title: '回看 · ' + c.name + ' · ' + (p.title || '未命名节目') });
      })
      .catch(function(e){
        // 这里不是「播放失败」，是源没给出可构造的模板/超出天数；把后端原话给用户
        toast(e && e.message ? e.message : '回看地址不可用', true);
      });
  }

  function tvGuide(c){
    var mask = $('#epgMask');
    if (!mask) return;
    var title = $('#epgTitle');
    var meta = $('#epgMeta');
    var body = $('#epgGuideBody');
    if (title) title.textContent = '节目单 · ' + c.name;
    if (meta) meta.textContent = '加载中…';
    if (body) body.replaceChildren();
    mask.hidden = false;
    var q = '/api/v1/iptv/epg/guide?name=' + encodeURIComponent(c.name || '')
      + (c.epgId ? '&epgId=' + encodeURIComponent(c.epgId) : '')
      + (!c.epgId && c.tvgId ? '&tvgId=' + encodeURIComponent(c.tvgId) : '');
    api(q).then(function(d){
      if (meta) {
        meta.textContent = d.channelId
          ? ('匹配到 ' + (d.channelName || d.channelId)
            + (d.sourceName ? ' · 来源 ' + d.sourceName : '')
            + ' · 共 ' + (d.total || 0) + ' 条节目')
          : '没有匹配到节目单。可填 EPG 频道 ID 手工绑定，或让 M3U 带上 tvg-id。';
      }
      if (!body) return;
      if (!d.programmes || !d.programmes.length){
        body.append(el('p', { class: 'muted', text: '这个频道暂时没有节目数据。' }));
        return;
      }
      var now = Date.now();
      d.programmes.forEach(function(p){
        var on = p.start <= now && p.stop > now;
        var canCatchup = c.catchup && c.catchup.playable && p.start <= now;
        var tail = [];
        if (on) tail.push(el('span', { class: 'badge ok', text: '正在播' }));
        if (canCatchup) tail.push(el('button', {
          class: 'btn mini ghost epg-catchup',
          type: 'button',
          text: on ? '从头看' : '回看',
          title: '按源里的回看模板打开这档节目',
          onclick: function(){ tvCatchup(c, p); }
        }));
        body.append(el('div', { class: 'epg-item' + (on ? ' on' : '') }, [
          el('time', { text: fmtEpgClock(p.start) }),
          el('div', { class: 'epg-item-main' }, [
            el('b', { text: p.title || '未命名节目' }),
            p.desc ? el('span', { class: 'muted', text: p.desc }) : null
          ])
        ].concat(tail)));
      });
      // 节目单从昨天开始缓存：一打开就停在第一条会让人以为没有当前节目，直接滚到正在播
      var current = body.querySelector('.epg-item.on');
      if (current && current.scrollIntoView) current.scrollIntoView({ block: 'center' });
    }).catch(function(e){
      if (meta) meta.textContent = '读取节目单失败：' + (e && e.message ? e.message : e);
      fail(e);
    });
  }

  function tvCloseGuide(){
    var mask = $('#epgMask');
    if (mask) mask.hidden = true;
  }

  function tvOverride(c, patch, okText){
    return api('/api/v1/iptv/channels', { method: 'POST', body: Object.assign({ key: c.key }, patch) })
      .then(function(){
        tvState.editing = '';
        toast(okText);
        return loadTvChannels(true);
      });
  }

  function tvSelectedKeys(){
    return Object.keys(tvState.selected || {}).filter(function(k){ return tvState.selected[k]; });
  }

  function renderTvBatchBar(viewKeys){
    var keys = viewKeys || tvState.viewKeys || [];
    var picked = tvSelectedKeys().filter(function(k){ return keys.indexOf(k) >= 0; });
    var count = picked.length;
    var hint = $('#tvSelCount');
    if (hint) hint.textContent = count ? ('已选 ' + count + ' / 本页 ' + keys.length) : ('未选频道 · 本页 ' + keys.length);
    var all = $('#tvSelectAll');
    if (all) {
      all.disabled = !keys.length || tvState.batchBusy;
      all.checked = Boolean(keys.length) && count === keys.length;
      all.indeterminate = count > 0 && count < keys.length;
    }
    ['btnTvBatchHide', 'btnTvBatchShow', 'btnTvBatchGroup', 'btnTvBatchTop', 'btnTvBatchUntop', 'btnTvBatchReset', 'btnTvBatchClear'].forEach(function(id){
      var b = $('#' + id);
      if (b) b.disabled = !count || tvState.batchBusy || tvState.orderBusy;
    });
    var auto = $('#btnTvAutoOrder');
    if (auto) auto.disabled = tvState.orderBusy || !(tvState.channels || []).some(function(c){ return c.manual; });
  }

  function tvBatch(patch, okText){
    var keys = tvSelectedKeys();
    if (!keys.length) { toast('先勾选频道', true); return; }
    if (tvState.batchBusy) return;
    tvState.batchBusy = true;
    renderTvBatchBar();
    var body = Object.assign({ keys: keys }, patch);
    return api('/api/v1/iptv/channels', { method: 'POST', body: body })
      .then(function(r){
        var n = Number(r.cleared !== undefined ? r.cleared : (r.updated || keys.length));
        tvState.selected = {};
        tvState.editing = '';
        toast(okText.replace('{n}', n));
        return loadTvChannels(true);
      })
      .catch(fail)
      .finally(function(){
        tvState.batchBusy = false;
        renderTvBatchBar();
      });
  }

  /** 置顶和手动拖拽序是两套语义：置顶固定在最前，普通频道只能在自己那一段里拖。 */
  function tvPinned(c){ return Boolean(c && c.order) && !c.manual; }

  function tvProxyUrl(url){
    return '/proxy?url=' + encodeURIComponent(url) + (TOKEN ? '&token=' + encodeURIComponent(TOKEN) : '');
  }

  function tvPlayerState(text, show){
    var box = $('#tvPlayerState');
    if (!box) return;
    box.textContent = text || '';
    box.hidden = !show;
  }

  function tvClosePlayer(){
    if (tvState.hls) {
      try { tvState.hls.destroy(); } catch (err) {}
      tvState.hls = null;
    }
    var v = $('#tvPlayerVideo');
    if (v) {
      try { v.pause(); } catch (err) {}
      v.onerror = null;
      v.removeAttribute('src');
      try { v.load(); } catch (err) {}
    }
    var mask = $('#tvPlayerMask');
    if (mask) mask.hidden = true;
    tvState.playerKey = '';
  }

  /** 预览按速度找第一条浏览器能解的线路；ffmpeg 协议跳过，不装假播放器。
   *  override.url 用于回看：地址由后端按源模板构造，不再挑线路。 */
  function tvPreview(c, override){
    var best = null;
    if (override && override.url){
      best = { url: override.url, kind: '' };
    } else {
      if (!c || !c.fastest) { toast('这个频道没有可播放线路', true); return; }
      var usable = (c.all || []).filter(function(l){
        return l && l.url && l.kind !== 'ffmpeg' && !/\.(?:flv|rtmp|rtsp|mms|p2p|ts)(?:\?|$)/i.test(l.url);
      });
      best = usable[0];
      if (!best) {
        toast(c.all && c.all.length ? '这个频道只有 ffmpeg 协议线路，浏览器预览不支持' : '这个频道没有可播放线路', true);
        return;
      }
    }
    var mask = $('#tvPlayerMask');
    var video = $('#tvPlayerVideo');
    var title = $('#tvPlayerTitle');
    var hint = $('#tvPlayerHint');
    if (!mask || !video) return;
    tvClosePlayer();
    mask.hidden = false;
    tvState.playerKey = c.key;
    if (title) title.textContent = override && override.title ? override.title : '频道预览 · ' + c.name;
    if (hint) {
      hint.textContent = (best.kbps ? fmtKbps(best.kbps) + ' · ' + fmtMs(best.ttfb) + ' · ' : '') + best.url;
    }
    tvPlayerState('正在连接线路…', true);
    // 「直连」频道的浏览器预览同样不套 /proxy（否则本机回环等地址会被 SSRF 拦截）；回看地址仍走代理。
    var proxy = (!override && c.proxyMode === 'direct') ? best.url : tvProxyUrl(best.url);
    video.muted = true;
    video.onerror = function(){
      if (tvState.playerKey === c.key) tvPlayerState('播放失败：浏览器无法解码这条线路', true);
    };
    if (window.Hls && window.Hls.isSupported()) {
      var hls = new window.Hls({ enableWorker: true, lowLatencyMode: true, backBufferLength: 30 });
      tvState.hls = hls;
      hls.on(window.Hls.Events.MANIFEST_PARSED, function(){
        if (tvState.playerKey !== c.key) return;
        tvPlayerState('', false);
        var p = video.play();
        if (p && p.catch) p.catch(function(){ tvPlayerState('已连接，点播放按钮开始', true); });
      });
      hls.on(window.Hls.Events.ERROR, function(ev, data){
        if (!data || !data.fatal || tvState.playerKey !== c.key) return;
        tvPlayerState('播放失败：' + (data.details || '线路不可用'), true);
      });
      hls.loadSource(proxy);
      hls.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = proxy;
      var p2 = video.play();
      if (p2 && p2.catch) p2.catch(function(){ tvPlayerState('已连接，点播放按钮开始', true); });
    } else {
      tvPlayerState('当前浏览器不支持 HLS 播放', true);
    }
  }

  function tvMove(key, beforeKey, name){
    if (tvState.orderBusy) return;
    tvState.orderBusy = true;
    renderTvBatchBar();
    return api('/api/v1/iptv/channels/order', { method: 'POST', body: { key: key, beforeKey: beforeKey || '' } })
      .then(function(r){
        if (r && r.moved) toast('已移动「' + (name || r.name || '频道') + '」');
        return loadTvChannels(true);
      })
      .catch(fail)
      .finally(function(){
        tvState.orderBusy = false;
        renderTvBatchBar();
      });
  }

  function tvAutoOrder(){
    if (tvState.orderBusy) return;
    if (!(tvState.channels || []).some(function(c){ return c.manual; })) return;
    if (!confirm('清除所有拖拽顺序，回到测速排序？改名、分组、置顶、隐藏都会保留。')) return;
    tvState.orderBusy = true;
    renderTvBatchBar();
    api('/api/v1/iptv/channels/order', { method: 'POST', body: { action: 'auto' } })
      .then(function(r){
        toast('已清除 ' + (r.cleared || 0) + ' 个手动排序');
        return loadTvChannels(true);
      })
      .catch(fail)
      .finally(function(){
        tvState.orderBusy = false;
        renderTvBatchBar();
      });
  }

  function tvClearDropMarks(){
    Array.prototype.forEach.call(document.querySelectorAll('#chBody tr.drop-before, #chBody tr.drop-after'), function(tr){
      tr.classList.remove('drop-before', 'drop-after');
    });
  }

  /** 指针拖拽同时覆盖鼠标和触屏；不用 HTML5 drag，手机上不会触发。 */
  function tvDragStart(ev, c){
    if (ev.button !== undefined && ev.button !== 0) return;
    if (tvState.orderBusy) return;
    if (tvPinned(c)) { toast('置顶频道不参与拖拽，先取消置顶', true); return; }
    var grip = ev.currentTarget;
    var row = grip.closest('tr');
    if (!row) return;
    var startX = ev.clientX;
    var startY = ev.clientY;
    var drag = { key: c.key, name: c.name, moved: false, targetKey: '', after: false };
    tvState.drag = drag;

    function onMove(e){
      if (tvState.drag !== drag) return;
      if (!drag.moved && Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY) < 8) return;
      if (!drag.moved) {
        drag.moved = true;
        row.classList.add('dragging');
        document.body.classList.add('tv-dragging');
        try { grip.setPointerCapture(e.pointerId); } catch (err) {}
      }
      if (e.cancelable) e.preventDefault();
      tvClearDropMarks();
      var hit = document.elementFromPoint(e.clientX, e.clientY);
      var target = hit && hit.closest ? hit.closest('#chBody tr[data-key]') : null;
      if (!target || target === row) { drag.targetKey = ''; return; }
      var rect = target.getBoundingClientRect();
      drag.after = e.clientY > rect.top + rect.height / 2;
      drag.targetKey = target.getAttribute('data-key') || '';
      target.classList.add(drag.after ? 'drop-after' : 'drop-before');
    }

    function cleanup(){
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      row.classList.remove('dragging');
      document.body.classList.remove('tv-dragging');
      tvClearDropMarks();
      if (tvState.drag === drag) tvState.drag = null;
    }

    function onUp(){
      var d = { key: drag.key, name: drag.name, moved: drag.moved, targetKey: drag.targetKey, after: drag.after };
      cleanup();
      if (!d.moved || !d.targetKey) return;
      var beforeKey = d.targetKey;
      if (beforeKey === d.key) return;
      if (d.after) {
        var idx = tvState.viewKeys.indexOf(d.targetKey);
        beforeKey = idx >= 0 ? (tvState.viewKeys[idx + 1] || '') : '';
      }
      // 往下拖过自己时，目标元素可能算出来的“下一个”就是自己；
      // 跳过自己，取再下一个，否则会被后端当成无变化。
      if (beforeKey === d.key) {
        var self = tvState.viewKeys.indexOf(d.key);
        beforeKey = self >= 0 ? (tvState.viewKeys[self + 1] || '') : '';
      }
      tvMove(d.key, beforeKey, d.name);
    }

    function onCancel(){ cleanup(); }

    document.addEventListener('pointermove', onMove, { passive: false });
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  }

  /** 键盘兜底：聚焦拖拽柄后按 ↑/↓ 移动一位，触屏不方便拖时也能用。 */
  function tvMoveRelative(c, dir){
    var keys = tvState.viewKeys || [];
    var i = keys.indexOf(c.key);
    if (i < 0) return;
    if (dir < 0 && i === 0) return;
    if (dir > 0 && i >= keys.length - 1) return;
    var beforeKey = dir < 0 ? keys[i - 1] : (keys[i + 2] || '');
    tvMove(c.key, beforeKey, c.name);
  }

  function renderTvChannels(){
    var body = $('#chBody');
    if (!body) return;
    body.replaceChildren();
    var shown = tvState.shown || 80;
    var list = tvState.channels.slice(0, shown);
    tvState.viewKeys = list.map(function(c){ return c.key; });
    var cnt = $('#chCount');
    if (cnt) cnt.textContent = tvState.channels.length
      ? '显示 ' + list.length + ' / ' + tvState.channels.length + ' 个频道'
      : '';
    var more = $('#btnChMore');
    if (more) more.style.display = tvState.channels.length > shown ? '' : 'none';
    if (!list.length){
      body.append(el('tr', {}, [el('td', { colspan: '7', class: 'muted', text: tvState.q ? '没搜到频道，换个词试试。' : '还没有频道。先添加一个 IPTV 源。' })]));
      renderTvBatchBar([]);
      return;
    }
    list.forEach(function(c){
      var isEditing = tvState.editing === c.key;
      var best = c.all && c.all[0];
      var mark;
      if (!best) mark = el('span', { class: 'muted', text: '未测' });
      else if (best.skipped) mark = el('span', { class: 'badge', text: 'ffmpeg', title: best.note || '需要 mpv 内核' });
      else if (best.ok === false) mark = el('span', { class: 'badge bad', text: '不通' });
      else if (best.ok === null || best.ok === undefined) mark = el('span', { class: 'muted', text: '未测' });
      else if (c.bestKbps) mark = el('span', { class: 'q' }, [
        el('span', { class: 'ok', text: fmtKbps(c.bestKbps) }),
        el('span', { class: 'muted', text: fmtMs(c.bestTtfb) })
      ]);
      else mark = el('span', { class: 'q' }, [
        el('span', { class: 'ok', text: '通' }),
        el('span', { class: 'muted', text: fmtMs(c.bestTtfb) })
      ]);

      var nameCell;
      if (isEditing){
        var nameIn = el('input', { class: 'inp', value: c.name, maxlength: '80', 'aria-label': '频道名' });
        var groupIn = el('input', { class: 'inp', value: c.group, maxlength: '40', 'aria-label': '分组名' });
        var epgIn = el('input', { class: 'inp', value: c.epgId || '', maxlength: '200', 'aria-label': 'EPG 频道 ID', placeholder: 'EPG 频道 ID（可选）' });
        var proxyIn = el('select', { class: 'inp tv-proxy-sel', 'aria-label': 'HLS 代理模式' }, [
          el('option', { value: '', text: '代理：跟随全局' }),
          el('option', { value: 'direct', text: '代理：直连' }),
          el('option', { value: 'rewrite', text: '代理：仅列表重写' }),
          el('option', { value: 'full', text: '代理：全代理' })
        ]);
        proxyIn.value = c.proxyMode || '';
        nameCell = el('td', { class: 'l-name' }, [
          el('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap' }, [nameIn, groupIn, epgIn, proxyIn]),
          el('div', { class: 'muted', text: '改完保存；清空分组会回到自动分组，点“恢复默认”清掉这条频道的全部人工设置（含代理模式）。EPG ID 留空则按台名自动匹配。' })
        ]);
        var save = el('button', { class: 'btn mini primary', text: '保存', onclick: function(){
          var name = String(nameIn.value || '').trim();
          if (!name) { toast('频道名不能为空', true); nameIn.focus(); return; }
          busy(save, true);
          tvOverride(c, {
            name: name,
            group: String(groupIn.value || '').trim(),
            epgId: String(epgIn.value || '').trim(),
            proxyMode: proxyIn.value
          }, '已保存频道编排')
            .catch(fail).finally(function(){ busy(save, false); });
        }});
        var cancel = el('button', { class: 'btn mini ghost', text: '取消', onclick: function(){ tvState.editing = ''; renderTvChannels(); }});
      } else {
        var badges = [];
        if (c.custom) badges.push(el('span', { class: 'badge', text: '已编排' }));
        if (c.manual) badges.push(el('span', { class: 'badge', text: '手动排序' }));
        else if (c.order) badges.push(el('span', { class: 'badge ok', text: '置顶' }));
        if (c.hidden) badges.push(el('span', { class: 'badge muted', text: '已隐藏' }));
        if (c.catchup) badges.push(el('span', {
          class: 'badge ' + (c.catchup.playable ? 'ok' : 'muted'),
          text: '回看' + (c.catchup.days ? ' ' + c.catchup.days + ' 天' : ''),
          title: c.catchup.playable
            ? '源声明了回看，节目单里可点「回看」'
            : '源声明了回看，但模板用了播放器私有变量；导出 M3U 时原样保留，管理台不猜地址'
        }));
        if (c.proxyMode === 'full') badges.push(el('span', { class: 'badge ok', text: '全代理', title: '该频道导出的 M3U 走列表+分片全代理' }));
        else if (c.proxyMode === 'rewrite') badges.push(el('span', { class: 'badge', text: '列表代理', title: '该频道仅播放列表经本服务改写' }));
        else if (c.proxyMode === 'direct') badges.push(el('span', { class: 'badge muted', text: '直连', title: '该频道强制直连，不做 HLS 改写' }));
        if (c.isMerged) badges.push(el('span', { class: 'badge muted', text: '已合并', title: '线路已归并到保留频道；可在下方「频道名相似去重」里拆分' }));
        nameCell = el('td', { class: 'l-name' }, [
          el('div', { class: 'ch-name' }, [
            // 没台标也留个占位块，否则有台标的行会整体右移，一列名字看着参差不齐
            c.logo ? el('img', { class: 'ch-logo', src: c.logo, alt: '', loading: 'lazy',
              onerror: function(e){ e.target.replaceWith(el('span', { class: 'ch-logo ph' })); } })
              : el('span', { class: 'ch-logo ph' }),
            el('span', { text: c.name })
          ].concat(badges)),
          c.isMerged
            ? el('code', { class: 'muted', text: '已并入「' + (c.mergedName || c.mergedInto || '') + '」' + (c.mergeScore != null ? '（相似度 ' + Math.round(c.mergeScore * 100) + '%）' : '') })
            : el('code', { class: 'muted', text: c.fastest }),
          c.epg ? el('button', { class: 'ch-epg', type: 'button', title: '打开节目单', onclick: function(){ tvGuide(c); } }, [
            el('span', { text: c.epg.now ? ('正在播 · ' + c.epg.now.title) : '节目单' }),
            c.epg.next ? el('span', { class: 'ch-epg-next', text: '下一档 ' + fmtEpgClock(c.epg.next.start) + ' · ' + c.epg.next.title }) : null
          ]) : null
        ]);
      }
      var preview = el('button', { class: 'btn mini ghost ch-preview', text: '预览', title: '在管理台预览最快线路', onclick: function(){
        tvPreview(c);
      }});
      var copy = el('button', { class: 'btn mini ghost ch-copy', text: '复制', title: '复制最快线路地址', onclick: function(){
        copyText(c.fastest, '已复制最快线路');
      }});
      var edit = el('button', { class: 'btn mini', text: '编辑', onclick: function(){
        tvState.editing = c.key;
        renderTvChannels();
      }});
      var pin = el('button', { class: 'btn mini', text: tvPinned(c) ? '取消置顶' : '置顶', onclick: function(){
        tvOverride(c, { order: tvPinned(c) ? 0 : 1 }, tvPinned(c) ? '已取消置顶' : '已置顶').catch(fail);
      }});
      var hide = el('button', { class: 'btn mini', text: c.hidden ? '恢复显示' : '隐藏', onclick: function(){
        tvOverride(c, { hidden: !c.hidden }, c.hidden ? '已恢复显示' : '已隐藏').catch(fail);
      }});
      var reset = c.custom ? el('button', { class: 'btn mini ghost', text: '恢复默认', onclick: function(){
        tvOverride(c, { action: 'reset' }, '已恢复默认').catch(fail);
      }}) : null;

      var actions = [preview, copy];
      if (isEditing) actions.push(save, cancel);
      else {
        actions.push(edit, pin, hide);
        if (reset) actions.push(reset);
      }
      // 已合并的来源行没有独立线路/测速，只保留「拆分」，避免对空频道做编辑/置顶。
      if (c.isMerged && !isEditing) {
        var splitBtn = el('button', { class: 'btn mini primary', text: '拆分合并' });
        splitBtn.addEventListener('click', function(){
          if (!confirm('拆分「' + c.name + '」？它的线路会还原为独立频道。')) return;
          busy(splitBtn, true);
          api('/api/v1/iptv/dedupe/unmerge', { method: 'POST', body: { key: c.key } })
            .then(function(){
              toast('已拆分：' + c.name);
              loadTvChannels(true);
              loadTvDedupe();
            })
            .catch(fail)
            .finally(function(){ busy(splitBtn, false); });
        });
        actions = [splitBtn];
      }
      var grip = null;
      if (!isEditing) {
        grip = el('span', {
          class: 'ch-grip' + (tvPinned(c) ? ' off' : ''),
          text: '⠿',
          tabindex: '0',
          role: 'button',
          'aria-label': '拖动 ' + c.name + ' 排序',
          'aria-disabled': tvPinned(c) ? 'true' : 'false',
          title: tvPinned(c) ? '置顶频道固定在最前；先取消置顶再拖' : '拖动排序；聚焦后按 ↑ / ↓ 移动一位'
        });
        grip.addEventListener('pointerdown', function(ev){ tvDragStart(ev, c); });
        grip.addEventListener('keydown', function(ev){
          if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
          ev.preventDefault();
          if (tvPinned(c)) { toast('置顶频道不参与拖拽，先取消置顶', true); return; }
          tvMoveRelative(c, ev.key === 'ArrowUp' ? -1 : 1);
        });
      }
      var pick = el('input', { type: 'checkbox', 'aria-label': '选择 ' + c.name });
      pick.checked = !!tvState.selected[c.key];
      if (c.isMerged) { pick.disabled = true; pick.title = '已合并频道，请在去重面板拆分'; }
      pick.addEventListener('change', function(){
        if (pick.checked) tvState.selected[c.key] = true;
        else delete tvState.selected[c.key];
        renderTvBatchBar();
      });
      body.append(el('tr', { 'data-key': c.key, class: c.hidden ? 'tv-row hidden-row' : 'tv-row', style: c.hidden ? 'opacity:.55' : '' }, [
        el('td', { class: 'c-grip' }, grip ? [grip] : []),
        el('td', { class: 'c-pick' }, [pick]),
        nameCell,
        // 分组徽章本身就是筛选入口：436 个台里想只看「央视频道」，点一下比翻下拉快
        el('td', { class: 'l-eng' }, [isEditing ? el('span', { class: 'muted', text: '上方编辑' }) : el('span', {
          class: 'tag clickable', text: c.group, title: '只看「' + c.group + '」',
          onclick: function(){
            if (c.group === '未分组') return;
            var q = $('#tvQ');
            if (q) q.value = c.group;
            tvState.q = c.group;
            tvState.shown = 80;
            loadTvChannels();
            toast('只看「' + c.group + '」');
          }
        })]),
        el('td', { class: 'l-type muted', text: c.alive + '/' + c.lines }),
        el('td', { class: 'l-status' }, [mark]),
        el('td', { class: 'l-act' }, [el('div', { class: 'row', style: 'flex-wrap:wrap' }, actions)])
      ]));
    });
    renderTvBatchBar(list.map(function(c){ return c.key; }));
  }

  // ---------------- V38：HLS 代理设置 + 频道模糊去重 ----------------
  // 注意：这些面板是 JS 动态注入的，按工程约定**不新增 id**，全部用 class + 闭包引用，
  // 避免 check-ui 误报「引用了页面上不存在的 id」。
  var tvExtras = {
    built: false,
    proxy: null,
    dedupe: null,
    merges: [],
    sel: {},
    busy: false
  };

  var DD_REASON_TEXT = {
    normalized_exact: '归一后名称完全一致',
    containment: '名称存在包含关系',
    high_confidence_containment: '强包含且增量很短',
    edition_suffix: '含港澳/海外/测试等版本词',
    manual_confirmation_required: '版本差异需人工确认',
    pinyin_initial_match: '拼音首字母相同（仅参考）'
  };

  function ddReasonText(reasons){
    return (reasons || []).map(function(r){ return DD_REASON_TEXT[r] || r; }).join('；');
  }

  function ensureIptvExtras(){
    if (tvExtras.built) return;
    var links = $('#tvLinks');
    var epg = $('#epgPanel');
    if (!links || !epg) return;
    tvExtras.built = true;
    buildTvProxyPanel(links);
    buildTvDedupePanel(epg);
  }

  // ---- HLS 代理配置（挂在「播放地址」页，#tvLinks 每次重绘只清自身） ----
  function buildTvProxyPanel(anchor){
    var modeSel = el('select', { class: 'inp tv-hls-mode' }, [
      el('option', { value: 'direct', text: '直连（不代理）' }),
      el('option', { value: 'rewrite', text: '仅列表重写（默认）' }),
      el('option', { value: 'full', text: '列表+分片全代理' })
    ]);
    var cacheChk = el('input', { type: 'checkbox', class: 'tv-hls-cache' });
    var ttlIn = el('input', { class: 'inp tv-hls-ttl', type: 'number', min: '1', step: '1', value: '15', style: 'width:90px' });
    var saveBtn = el('button', { class: 'btn primary mini tv-hls-save', type: 'button', text: '保存代理设置' });
    var stateLine = el('span', { class: 'muted tv-hls-state', style: 'font-size:12px' });
    var memLine = el('p', { class: 'hint tv-hls-mem', style: 'margin:8px 0 0' });

    var box = el('details', { class: 'panel epg-panel tv-hls-panel', style: 'margin-bottom:14px', open: false }, [
      el('summary', { class: 'epg-sum' }, [
        el('b', { text: 'HLS 兼容代理' }),
        el('span', { class: 'muted sub tv-hls-summary' })
      ]),
      el('p', { class: 'hint', style: 'margin:8px 0', text: '播放列表里的子列表、分片、密钥与初始化段会改写为本服务地址；默认「仅列表重写」，分片仍由播放器直连，不占服务带宽。全代理可解决部分播放器跨域/Referer 问题，但分片会经过本机。' }),
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' }, [
        el('label', { class: 'row chk', style: 'gap:6px' }, [modeSel, el('span', { text: '代理模式' })]),
        el('label', { class: 'row chk', style: 'gap:6px' }, [cacheChk, el('span', { text: '开启分片短 TTL 缓存' })]),
        el('label', { class: 'row chk', style: 'gap:6px' }, [ttlIn, el('span', { text: '缓存秒数' })]),
        saveBtn,
        stateLine
      ]),
      memLine
    ]);
    anchor.parentNode.insertBefore(box, anchor);

    saveBtn.addEventListener('click', function(){
      var ttlSec = Math.max(1, Math.round(Number(ttlIn.value) || 15));
      var body = {
        mode: modeSel.value,
        segmentCache: cacheChk.checked,
        cacheTtlMs: ttlSec * 1000
      };
      busy(saveBtn, true);
      api('/api/v1/iptv/proxy', { method: 'POST', body: body })
        .then(function(cfg){
          fillTvProxy(cfg);
          toast('HLS 代理设置已保存');
        })
        .catch(fail)
        .finally(function(){ busy(saveBtn, false); });
    });

    tvExtras.proxyEls = { modeSel: modeSel, cacheChk: cacheChk, ttlIn: ttlIn, stateLine: stateLine, memLine: memLine };
  }

  function fillTvProxy(cfg){
    if (!cfg || !tvExtras.proxyEls) return;
    tvExtras.proxy = cfg;
    var e = tvExtras.proxyEls;
    e.modeSel.value = cfg.mode || 'rewrite';
    e.cacheChk.checked = cfg.segmentCache === true;
    e.ttlIn.value = Math.round((cfg.cacheTtlMs || 15000) / 1000);
    var modeText = { direct: '直连', rewrite: '仅列表重写', full: '全代理' }[cfg.mode] || cfg.mode;
    e.stateLine.textContent = '当前：' + modeText + (cfg.segmentCache ? ' · 分片缓存开' : ' · 分片缓存关')
      + (cfg.secretSet ? ' · 签名已启用' : ' · 无签名');
    var mb = Math.round((cfg.cacheMaxBytes || 0) / 1024 / 1024);
    e.memLine.textContent = '分片缓存默认关闭；开启后为 LRU 缓存，最多约 ' + mb + 'MB / '
      + (cfg.cacheMaxEntries || 256) + ' 条，TTL ' + Math.round((cfg.cacheTtlMs || 0) / 1000)
      + ' 秒，单分片超过 ' + Math.round((cfg.maxSegmentBytes || 0) / 1024 / 1024)
      + 'MB 不缓存；播放列表上限 ' + Math.round((cfg.maxPlaylistBytes || 0) / 1024 / 1024) + 'MB，超时 '
      + Math.round((cfg.timeoutMs || 0) / 1000) + ' 秒。所有目标仍过内网/SSRF 校验，非 HLS 资源默认拒绝。';
    var sum = document.querySelector('.tv-hls-summary');
    if (sum) sum.textContent = modeText;
  }

  function loadTvProxy(){
    api('/api/v1/iptv/proxy').then(fillTvProxy).catch(function(){ /* 旧后端或未启用时静默 */ });
  }

  // ---- 频道模糊去重（挂在「频道」页 EPG 面板之后） ----
  function buildTvDedupePanel(epg){
    var autoApplyChk = el('input', { type: 'checkbox', class: 'tv-dd-auto' });
    var autoThrIn = el('input', { class: 'inp tv-dd-auto-thr', type: 'number', min: '0.5', max: '0.99', step: '0.01', value: '0.9', style: 'width:76px' });
    var confirmThrIn = el('input', { class: 'inp tv-dd-confirm-thr', type: 'number', min: '0.3', max: '0.95', step: '0.01', value: '0.7', style: 'width:76px' });
    var scanBtn = el('button', { class: 'btn primary mini tv-dd-scan', type: 'button', text: '扫描疑似重复' });
    var autoBtn = el('button', { class: 'btn mini tv-dd-auto-merge', type: 'button', text: '一键合并高置信' });
    var cfgBtn = el('button', { class: 'btn mini ghost tv-dd-cfg', type: 'button', text: '保存阈值' });
    var body = el('div', { class: 'tv-dd-body', style: 'margin-top:10px' });

    var batchBar = el('div', { class: 'row tv-dd-batch', style: 'gap:8px;flex-wrap:wrap;margin:8px 0;display:none' }, [
      el('span', { class: 'muted tv-dd-sel-count', text: '已选 0 对' }),
      el('button', { class: 'btn mini primary tv-dd-batch-merge', type: 'button', text: '批量合并选中' }),
      el('button', { class: 'btn mini ghost tv-dd-batch-ignore', type: 'button', text: '批量忽略选中' })
    ]);

    var box = el('details', { class: 'panel epg-panel tv-dd-panel', style: 'margin:12px 0', open: false }, [
      el('summary', { class: 'epg-sum' }, [
        el('b', { text: '频道名相似去重' }),
        el('span', { class: 'muted sub tv-dd-summary', text: '未扫描' })
      ]),
      el('p', { class: 'hint', style: 'margin:8px 0', text: '只在同一分类（央视/卫视/地方/港澳台/其他）内比对。完全一致或强包含的高置信对可自动合并；0.7~0.9 的模糊对、以及「港澳/测试/备用」等版本差异只进待确认。合并不删线路，随时可拆分。' }),
      el('div', { class: 'row', style: 'gap:10px;flex-wrap:wrap;align-items:center' }, [
        scanBtn, autoBtn,
        el('label', { class: 'row chk', style: 'gap:6px' }, [autoApplyChk, el('span', { text: '刷新后自动合并高置信' })]),
        el('label', { class: 'row chk', style: 'gap:6px' }, [el('span', { class: 'muted', text: '自动阈值' }), autoThrIn]),
        el('label', { class: 'row chk', style: 'gap:6px' }, [el('span', { class: 'muted', text: '待确认阈值' }), confirmThrIn]),
        cfgBtn
      ]),
      batchBar,
      body
    ]);
    epg.after(box);

    scanBtn.addEventListener('click', function(){ runTvDedupeScan(scanBtn); });
    autoBtn.addEventListener('click', function(){
      if (!confirm('把所有「高置信」对合并？模糊/版本差异不会被自动处理。合并后可在下方一键拆分。')) return;
      busy(autoBtn, true);
      api('/api/v1/iptv/dedupe/auto', { method: 'POST', body: {} })
        .then(function(r){
          toast('已合并 ' + (r.merged || []).length + ' 对' + ((r.errors || []).length ? '，' + r.errors.length + ' 条失败' : ''));
          tvExtras.sel = {};
          return Promise.all([loadTvDedupe(), loadTvChannels(true)]);
        })
        .catch(fail)
        .finally(function(){ busy(autoBtn, false); });
    });
    cfgBtn.addEventListener('click', function(){
      var bodyCfg = {
        autoApply: autoApplyChk.checked,
        thresholds: {
          auto: Number(autoThrIn.value),
          confirmMin: Number(confirmThrIn.value)
        }
      };
      busy(cfgBtn, true);
      api('/api/v1/iptv/dedupe/config', { method: 'POST', body: bodyCfg })
        .then(function(cfg){
          fillTvDedupeConfig(cfg);
          toast('去重阈值已保存');
          runTvDedupeScan();
        })
        .catch(fail)
        .finally(function(){ busy(cfgBtn, false); });
    });
    batchBar.querySelector('.tv-dd-batch-merge').addEventListener('click', function(){ batchTvDedupe('merge'); });
    batchBar.querySelector('.tv-dd-batch-ignore').addEventListener('click', function(){ batchTvDedupe('ignore'); });

    tvExtras.ddEls = {
      box: box, body: body, batchBar: batchBar,
      count: batchBar.querySelector('.tv-dd-sel-count'),
      summary: box.querySelector('.tv-dd-summary'),
      autoApply: autoApplyChk, autoThr: autoThrIn, confirmThr: confirmThrIn
    };
  }

  function fillTvDedupeConfig(cfg){
    if (!cfg || !tvExtras.ddEls) return;
    var e = tvExtras.ddEls;
    e.autoApply.checked = cfg.autoApply !== false;
    var t = cfg.thresholds || {};
    if (Number.isFinite(Number(t.auto))) e.autoThr.value = Number(t.auto);
    if (Number.isFinite(Number(t.confirmMin))) e.confirmThr.value = Number(t.confirmMin);
  }

  function loadTvDedupe(){
    if (!tvExtras.built) return Promise.resolve();
    return Promise.all([
      api('/api/v1/iptv/dedupe').catch(function(){ return null; }),
      api('/api/v1/iptv/dedupe/merges').catch(function(){ return null; })
    ]).then(function(rs){
      tvExtras.dedupe = rs[0];
      tvExtras.merges = (rs[1] && rs[1].items) || [];
      if (rs[0]) fillTvDedupeConfig(rs[0]);
      renderTvDedupe();
    });
  }

  function runTvDedupeScan(btn){
    var q = '/api/v1/iptv/dedupe?limit=500';
    if (tvExtras.ddEls) {
      var a = Number(tvExtras.ddEls.autoThr.value);
      var c = Number(tvExtras.ddEls.confirmThr.value);
      if (Number.isFinite(a)) q += '&auto=' + a;
      if (Number.isFinite(c)) q += '&confirmMin=' + c;
    }
    var done = function(){ if (btn) busy(btn, false); };
    if (btn) busy(btn, true);
    api(q).then(function(d){
      tvExtras.dedupe = d;
      tvExtras.sel = {};
      renderTvDedupe();
      toast('扫描完成：高置信 ' + (d.auto || []).length + ' 对，待确认 ' + (d.pending || []).length + ' 对');
    }).catch(fail).finally(done);
  }

  function tvDedupePairRow(p, kind){
    var cat = (tvExtras.dedupe && tvExtras.dedupe.categoryLabels && tvExtras.dedupe.categoryLabels[p.category]) || p.category || '';
    var check = el('input', { type: 'checkbox', class: 'tv-dd-check', 'aria-label': '选择这对频道' });
    check.checked = !!tvExtras.sel[p.pairKey];
    check.addEventListener('change', function(){
      if (check.checked) tvExtras.sel[p.pairKey] = p;
      else delete tvExtras.sel[p.pairKey];
      updateTvDedupeBatch();
    });
    var score = el('span', { class: 'badge ' + (kind === 'auto' ? 'ok' : ''), text: Math.round((p.score || 0) * 100) + '%' });
    var names = el('div', { class: 'tv-dd-names', style: 'font-size:13px;line-height:1.5' }, [
      el('b', { text: (p.a && p.a.name) || p.a && p.a.key || '?' }),
      el('span', { class: 'muted', text: '　⇄　' }),
      el('b', { text: (p.b && p.b.name) || p.b && p.b.key || '?' }),
      el('span', { class: 'muted', text: '　[' + cat + ']' })
    ]);
    var reason = el('div', { class: 'muted', style: 'font-size:12px;margin-top:2px', text: ddReasonText(p.reasons) });
    var mergeBtn = el('button', { class: 'btn mini primary tv-dd-merge-one', type: 'button', text: '合并' });
    var ignoreBtn = el('button', { class: 'btn mini ghost tv-dd-ignore-one', type: 'button', text: '忽略' });
    mergeBtn.addEventListener('click', function(){ mergeTvDedupePairs([p], mergeBtn); });
    ignoreBtn.addEventListener('click', function(){ ignoreTvDedupePairs([p], ignoreBtn); });
    return el('div', {
      class: 'tv-dd-row',
      style: 'display:grid;grid-template-columns:auto 1fr auto;gap:8px;align-items:start;padding:8px 0;border-bottom:1px solid var(--line)'
    }, [
      el('div', { style: 'padding-top:3px' }, [check]),
      el('div', {}, [names, reason]),
      el('div', { class: 'row', style: 'gap:6px;justify-content:flex-end' }, [score, mergeBtn, ignoreBtn])
    ]);
  }

  function tvDedupeSection(title, list, kind){
    if (!list || !list.length) return null;
    return el('div', { style: 'margin-top:12px' }, [
      el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:4px', text: title + '（' + list.length + '）' }),
      el('div', {}, list.map(function(p){ return tvDedupePairRow(p, kind); }))
    ]);
  }

  function renderTvDedupe(){
    var e = tvExtras.ddEls;
    if (!e) return;
    var d = tvExtras.dedupe;
    var body = e.body;
    body.replaceChildren();
    updateTvDedupeBatch();
    if (!d) {
      body.append(el('p', { class: 'hint', text: '还没扫描。点「扫描疑似重复」，只在同一分类内比对。' }));
      if (e.summary) e.summary.textContent = '未扫描';
      return;
    }
    var counts = d.categoryCounts || {};
    var catText = Object.keys(counts).map(function(k){
      var label = (d.categoryLabels && d.categoryLabels[k]) || k;
      return label + ' ' + counts[k];
    }).join(' · ');
    if (e.summary) {
      e.summary.textContent = '扫描 ' + (d.scanned || 0) + ' 个频道 · 高置信 ' + (d.auto || []).length
        + ' · 待确认 ' + (d.pending || []).length + ' · 已忽略 ' + (d.ignoredCount || 0);
    }
    body.append(el('p', { class: 'hint', style: 'margin:0 0 6px', text: catText + (d.truncated ? '；结果达到上限 500 对，可按分类筛选后缩小范围' : '') }));

    var autoSec = tvDedupeSection('高置信：可自动合并（仍建议核对）', d.auto, 'auto');
    var pendSec = tvDedupeSection('待确认：模糊或版本差异，需人工裁决', d.pending, 'pending');
    if (autoSec) body.append(autoSec);
    if (pendSec) body.append(pendSec);
    if (!autoSec && !pendSec) {
      body.append(el('p', { class: 'hint', text: '没有达到确认线的重复对。已忽略的对不会再出现。' }));
    }

    // 已合并记录与拆分
    var merges = tvExtras.merges || [];
    var mergeBox = el('div', { style: 'margin-top:14px' }, [
      el('div', { class: 'muted', style: 'font-size:12px;margin-bottom:4px', text: '已合并频道（' + merges.length + '，可拆分还原线路）' })
    ]);
    if (!merges.length) {
      mergeBox.append(el('p', { class: 'hint', style: 'margin:0', text: '暂无合并记录。合并不会删除原始线路，只把被合并台的线路归并到保留方。' }));
    } else {
      merges.forEach(function(r){
        var splitBtn = el('button', { class: 'btn mini ghost tv-dd-unmerge', type: 'button', text: '拆分' });
        splitBtn.addEventListener('click', function(){
          if (!confirm('拆分「' + (r.name || r.key) + '」？它的线路会从保留方还原为独立频道。')) return;
          splitBtn.disabled = true;
          api('/api/v1/iptv/dedupe/unmerge', { method: 'POST', body: { key: r.key } })
            .then(function(){
              toast('已拆分：' + (r.name || r.key));
              return Promise.all([loadTvDedupe(), loadTvChannels(true)]);
            })
            .catch(function(err){ fail(err); splitBtn.disabled = false; });
        });
        mergeBox.append(el('div', {
          class: 'row',
          style: 'gap:8px;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--line)'
        }, [
          el('div', { style: 'font-size:13px' }, [
            el('b', { text: r.name || r.key }),
            el('span', { class: 'muted', text: ' 并入 ' + (r.targetName || r.into) }),
            r.reason ? el('span', { class: 'muted', style: 'font-size:12px', text: '（' + r.reason + (r.score != null ? ' ' + Math.round(r.score * 100) + '%' : '') + '）' }) : null
          ]),
          splitBtn
        ]));
      });
    }
    body.append(mergeBox);
  }

  function updateTvDedupeBatch(){
    var e = tvExtras.ddEls;
    if (!e) return;
    var n = Object.keys(tvExtras.sel).length;
    e.batchBar.style.display = n ? 'flex' : 'none';
    e.count.textContent = '已选 ' + n + ' 对';
  }

  function tvDedupePairsPayload(pairs){
    return (pairs || []).map(function(p){
      return {
        a: (p.a && p.a.key) || p.a,
        b: (p.b && p.b.key) || p.b,
        score: p.score
      };
    });
  }

  function mergeTvDedupePairs(pairs, btn){
    if (!pairs || !pairs.length) return Promise.resolve();
    if (btn) busy(btn, true);
    return api('/api/v1/iptv/dedupe/merge', {
      method: 'POST',
      body: { pairs: tvDedupePairsPayload(pairs) }
    }).then(function(r){
      toast('已合并 ' + (r.merged || []).length + ' 对' + ((r.errors || []).length ? '，' + r.errors.length + ' 条失败' : ''));
      pairs.forEach(function(p){ delete tvExtras.sel[p.pairKey]; });
      return Promise.all([loadTvDedupe(), loadTvChannels(true)]);
    }).catch(fail).finally(function(){ if (btn) busy(btn, false); });
  }

  function ignoreTvDedupePairs(pairs, btn){
    if (!pairs || !pairs.length) return Promise.resolve();
    if (btn) busy(btn, true);
    return api('/api/v1/iptv/dedupe/ignore', {
      method: 'POST',
      body: { pairs: tvDedupePairsPayload(pairs) }
    }).then(function(r){
      toast('已忽略 ' + (r.ignored || []).length + ' 对');
      pairs.forEach(function(p){ delete tvExtras.sel[p.pairKey]; });
      return loadTvDedupe();
    }).catch(fail).finally(function(){ if (btn) busy(btn, false); });
  }

  function batchTvDedupe(action){
    var pairs = Object.keys(tvExtras.sel).map(function(k){ return tvExtras.sel[k]; }).filter(Boolean);
    if (!pairs.length) return toast('先勾选要处理的频道对', true);
    if (action === 'merge') mergeTvDedupePairs(pairs);
    else ignoreTvDedupePairs(pairs);
  }

  function renderTvLinks(){
    var box = $('#tvLinks');
    if (!box) return;
    var order = ($('#tvOrder') && $('#tvOrder').value) || 'speed';
    var suffix = order === 'name' ? '?order=name' : '';
    var rows = [
      ['全部频道 · txt', '/tv/all.txt' + suffix, 'DIYP / TVBox'],
      ['全部频道 · m3u', '/tv/all.m3u' + suffix, 'Kodi / PotPlayer / 手机播放器'],
      ['仅可用线路 · txt', '/tv/all.txt?only=ok', '只留测速通过的，壳子里不翻死台'],
      ['电视源包 · DSPlayer', '/tv/plugin.json', '源管理 → 电视源，装了就绕开手动源覆盖']
    ];
    tvState.sources.forEach(function(s){
      rows.push([s.name + ' · txt', '/tv/' + encodeURIComponent(s.id) + '.txt', s.channels + ' 频道']);
    });
    box.replaceChildren();
    rows.forEach(function(r){
      var full = absUrl(r[1]);
      var btn = copyBtn(full, '复制');
      box.append(el('div', { class: 'grid2', style: 'grid-template-columns:1fr auto;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line)' }, [
        el('div', {}, [
          el('div', { text: r[0] }),
          el('code', { class: 'muted', text: full }),
          el('span', { class: 'muted', text: '　' + r[2] })
        ]),
        btn
      ]));
    });
  }

  function pollTvProbe(){
    if (tvState.polling) return;
    tvState.polling = true;
    var tick = function(){
      api('/api/v1/iptv/probe/status').then(function(s){
        var st = $('#tvState');
        var btn = $('#btnTvProbe');
        if (st) st.textContent = s.running
          ? '测速中 ' + s.done + '/' + s.total + ' · 可用 ' + s.ok + ' · 失败 ' + s.failed
          : (s.total ? '上次测速：' + s.ok + '/' + s.total + ' 可用' : '');
        if (btn) {
          btn.disabled = !!s.running;
          if (s.running) btn.textContent = '测速 ' + s.done + '/' + s.total;
          else if (btn.textContent.indexOf('测速 ') === 0) btn.textContent = '全部测速';
        }
        if (s.running) { setTimeout(tick, 1200); return; }
        tvState.polling = false;
        if (s.total) { toast('测速完成：' + s.ok + '/' + s.total + ' 可用'); loadTv(); }
      }).catch(function(){ tvState.polling = false; });
    };
    tick();
  }

  (function bindTv(){
    var q = $('#tvQ');
    if (q) {
      var qTimer;
      q.addEventListener('input', function(){
        clearTimeout(qTimer);
        qTimer = setTimeout(function(){ tvState.q = q.value.trim(); loadTvChannels(); }, 260);
      });
    }
    var order = $('#tvOrder');
    if (order) order.addEventListener('change', renderTvLinks);

    var onlyOk = $('#tvOnlyOk');
    if (onlyOk) onlyOk.addEventListener('change', function(){
      tvState.onlyOk = onlyOk.checked;
      loadTvChannels();
    });
    var showHidden = $('#tvShowHidden');
    if (showHidden) showHidden.addEventListener('change', function(){
      tvState.showHidden = showHidden.checked;
      tvState.editing = '';
      loadTvChannels();
    });
    var more = $('#btnChMore');
    if (more) more.addEventListener('click', function(){
      tvState.shown = (tvState.shown || 80) + 80;
      renderTvChannels();
    });

    var selectAll = $('#tvSelectAll');
    if (selectAll) selectAll.addEventListener('change', function(){
      if (selectAll.checked) (tvState.viewKeys || []).forEach(function(k){ tvState.selected[k] = true; });
      else tvState.selected = {};
      renderTvChannels();
    });

    function bindBatch(id, patch, text){
      var b = $('#' + id);
      if (b) b.addEventListener('click', function(){ tvBatch(patch, text); });
    }
    bindBatch('btnTvBatchHide', { hidden: true }, '已隐藏 {n} 个频道');
    bindBatch('btnTvBatchShow', { hidden: false }, '已恢复显示 {n} 个频道');
    bindBatch('btnTvBatchTop', { action: 'top' }, '已置顶 {n} 个频道');
    bindBatch('btnTvBatchUntop', { action: 'untop' }, '已取消置顶 {n} 个频道');
    var batchGroup = $('#btnTvBatchGroup');
    if (batchGroup) batchGroup.addEventListener('click', function(){
      var keys = tvSelectedKeys();
      if (!keys.length) return toast('先勾选频道', true);
      var groups = {};
      keys.forEach(function(k){
        var c = tvState.channels.find(function(x){ return x.key === k; });
        if (c && c.group) groups[c.group] = true;
      });
      var names = Object.keys(groups);
      var def = names.length === 1 ? names[0] : '';
      var g = prompt('把已选 ' + keys.length + ' 个频道改到哪个分组？\n留空 = 回到自动分组', def);
      if (g === null) return;
      tvBatch({ group: String(g).trim() }, '已改分组 {n} 个频道');
    });
    var batchReset = $('#btnTvBatchReset');
    if (batchReset) batchReset.addEventListener('click', function(){
      var keys = tvSelectedKeys();
      if (!keys.length) return toast('先勾选频道', true);
      if (!confirm('恢复这 ' + keys.length + ' 个频道的默认展示？改名、分组、置顶、隐藏都会被清掉。')) return;
      tvBatch({ action: 'reset' }, '已恢复默认 {n} 个频道');
    });
    var batchClear = $('#btnTvBatchClear');
    if (batchClear) batchClear.addEventListener('click', function(){
      tvState.selected = {};
      renderTvChannels();
    });
    var autoOrder = $('#btnTvAutoOrder');
    if (autoOrder) autoOrder.addEventListener('click', tvAutoOrder);

    var epgAdd = $('#btnEpgAdd');
    if (epgAdd) epgAdd.addEventListener('click', function(){
      var u = $('#epgUrl');
      var n = $('#epgName');
      var url = String((u && u.value) || '').trim();
      if (!url) { toast('先贴一个 XMLTV 地址', true); if (u) u.focus(); return; }
      busy(epgAdd, true);
      var st = $('#epgState');
      if (st) st.textContent = '正在下载并解析节目单，9MB 的源通常要几秒…';
      api('/api/v1/iptv/epg', { method: 'POST', body: { url: url, name: String((n && n.value) || '').trim() } })
        .then(function(r){
          if (u) u.value = '';
          if (n) n.value = '';
          if (st) st.textContent = '';
          toast('已导入：' + (r.channels || 0) + ' 个台 / ' + (r.programmes || 0) + ' 条节目');
          return loadEpg();
        })
        .catch(function(e){ if (st) st.textContent = '导入失败：' + (e && e.message ? e.message : e); fail(e); })
        .finally(function(){ busy(epgAdd, false); });
    });
    var epgSample = $('#epgSample');
    if (epgSample) epgSample.addEventListener('click', function(){
      var u = $('#epgUrl');
      var n = $('#epgName');
      if (u) u.value = 'https://epg.pw/xmltv/epg_CN.xml';
      if (n) n.value = 'epg.pw 中国';
      if (u) u.focus();
      toast('已填入公开示例，点「导入节目单」才会下载');
    });
    var epgClose = $('#epgClose');
    if (epgClose) epgClose.addEventListener('click', tvCloseGuide);
    var epgMask = $('#epgMask');
    if (epgMask) epgMask.addEventListener('click', function(ev){ if (ev.target === epgMask) tvCloseGuide(); });
    document.addEventListener('keydown', function(ev){
      if (ev.key === 'Escape' && epgMask && !epgMask.hidden) tvCloseGuide();
    });

    var playerClose = $('#tvPlayerClose');
    if (playerClose) playerClose.addEventListener('click', tvClosePlayer);
    var playerMask = $('#tvPlayerMask');
    if (playerMask) playerMask.addEventListener('click', function(ev){
      if (ev.target === playerMask) tvClosePlayer();
    });
    document.addEventListener('keydown', function(ev){
      if (ev.key === 'Escape' && playerMask && !playerMask.hidden) tvClosePlayer();
    });

    // IPTV 三块：上游源 / 频道 / 播放地址。一页堆三个表能拉两屏，
    // 但人一次只想看一件事
    var tvSub = $('#tvSub');
    if (tvSub) {
      tvSub.addEventListener('click', function(ev){
        var b = ev.target.closest('button[data-sub]');
        if (!b) return;
        var k = b.getAttribute('data-sub');
        Array.prototype.forEach.call(tvSub.querySelectorAll('button'), function(x){ x.classList.toggle('on', x === b); });
        ['src', 'ch', 'out'].forEach(function(key){
          var pane = $('#tv-' + key);
          if (pane) pane.classList.toggle('on', key === k);
        });
      });
    }

    // 手机上最自然的动作是点频道名/行直接预览；只把名称单元格作为热区，
    // 行内的预览/编辑/置顶/分组等按钮、勾选框、输入框与节目单入口都不拦截。
    var chBody = $('#chBody');
    if (chBody) {
      chBody.addEventListener('click', function(ev){
        var nameCell = ev.target && ev.target.closest ? ev.target.closest('td.l-name') : null;
        if (!nameCell) return;
        if (ev.target.closest('button,a,input,select,textarea,label')) return;
        var tr = nameCell.closest('tr[data-key]');
        if (!tr) return;
        var key = tr.getAttribute('data-key');
        var c = tvState.channels.find(function(x){ return x.key === key; });
        if (c) tvPreview(c);
      });
    }

    function openTvAdd(force){
      var p = $('#tvAddPanel');
      if (!p) return;
      var open = force === true ? true : force === false ? false : p.style.display === 'none';
      p.style.display = open ? 'block' : 'none';
      if (open) {
        var input = $('#tvUrl');
        if (input) setTimeout(function(){ input.focus(); }, 50);
      }
    }

    var btnAdd = $('#btnTvToggle');
    if (btnAdd) btnAdd.addEventListener('click', function(){ openTvAdd(); });

    var emptyAdd = $('#btnTvEmptyAdd');
    if (emptyAdd) emptyAdd.addEventListener('click', function(){ openTvAdd(true); });

    var emptyReload = $('#btnTvEmptyReload');
    if (emptyReload) emptyReload.addEventListener('click', function(){
      toast('重新读取频道表…');
      loadTv();
    });

    var a = $('#btnTvAdd');
    if (a) a.addEventListener('click', function(){
      var urls = String($('#tvUrl').value || '').split(/\r?\n/).map(function(x){ return x.trim(); }).filter(Boolean);
      if (!urls.length) return toast('先贴一个播放列表地址', true);
      // 同一地址重复添加等于刷新；批量按行依次拉，避免同时打上游。
      var total = urls.length;
      var oneName = total === 1 ? $('#tvName').value.trim() : '';
      var done = 0, addedLines = 0, failed = [];
      busy(a, true); toast(total > 1 ? ('批量拉取 ' + total + ' 个地址…') : '拉取中…');
      function next(){
        if (!urls.length) {
          busy(a, false);
          if (failed.length) {
            $('#tvUrl').value = failed.join('\n');
            toast('已入库 ' + done + ' 个 / 失败 ' + failed.length + ' 个，失败地址已保留', true);
          } else {
            $('#tvUrl').value = '';
            $('#tvName').value = '';
            $('#tvAddPanel').style.display = 'none';
            toast(total > 1 ? ('已入库 ' + done + ' 个源 / ' + addedLines + ' 条线路') : ('已入库：' + addedLines + ' 条线路'));
          }
          log('IPTV 入库', { count: done, lines: addedLines, failed: failed });
          loadTv();
          return;
        }
        var url = urls.shift();
        api('/api/v1/iptv/sources', { method: 'POST', body: { url: url, name: oneName } })
          .then(function(r){ done += 1; addedLines += Number(r.lines || 0); log('IPTV 入库', r); })
          .catch(function(err){ failed.push(url); fail(err); })
          .finally(next);
      }
      next();
    });

    var p = $('#btnTvProbe');
    if (p) p.addEventListener('click', function(){
      busy(p, true);
      api('/api/v1/iptv/probe', { method: 'POST', body: { force: false, background: true } })
        .then(function(r){ toast('开始测速：' + (r.total || 0) + ' 条线路'); pollTvProbe(); })
        .catch(fail).finally(function(){ busy(p, false); });
    });

    var rf = $('#btnTvRefresh');
    if (rf) rf.addEventListener('click', function(){
      busy(rf, true); toast('重拉全部上游…');
      api('/api/v1/iptv/refresh', { method: 'POST', body: {} })
        .then(function(r){ log('IPTV 全部重拉', r); toast('重拉完成'); loadTv(); })
        .catch(fail).finally(function(){ busy(rf, false); });
    });
  })();

