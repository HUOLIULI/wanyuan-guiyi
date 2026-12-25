  // ── 外部接口（嗷呜 / CatVod 配置） ───────────────────────────────
  // 这里不启动进程，也不导入假源：一份配置里有几十个 csp 站点，
  // 先把它当“接口”看清楚——格式、站点数、直播数、spider 是 JS 还是 dex。
  var epState = { items: [], stats: null, audit: null, loading: false };

  var EP_ROLE_CLASS = { 主接口: 'main', 凯速: 'speed', 防失联: 'home' };
  var EP_FORMAT = { 'png-config': 'PNG 配置', 'json-config': 'JSON 配置', homepage: '发布页', 'png-image': '图片' };

  function epFormat(x){
    if (!x.checkedAt) return '未检测';
    return EP_FORMAT[x.format] || x.format || '未知';
  }

  function epCompat(x){
    if (!x.checkedAt) return { cls: '', text: '未检测', title: '点右侧「检测」拉一次配置' };
    if (x.compatible) return { cls: 'ok', text: '可执行', title: x.spiderReason || 'spider 是 JS，可交给猫源宿主' };
    if (x.format === 'homepage') return { cls: 'off', text: '发布页', title: '只用于找入口，不是播放接口' };
    if (x.runtime === 'android-dex') return { cls: 'warn', text: '需 Dex', title: (x.spiderReason || 'spider 是 Android dex，Node 宿主不能执行') + '；可点「导出」给 TVBox / 影视仓运行' };
    return { cls: 'warn', text: '不兼容', title: x.spiderReason || x.error || '未识别的配置' };
  }

  function renderEndpoints(){
    var box = $('#gwList');
    if (!box) return;
    var st = epState.stats || {};
    var count = $('#gwCount');
    if (count) {
      count.textContent = (st.total || 0) + ' 个接口 · 已测 ' + (st.checked || 0)
        + ' · 可执行 ' + (st.compatible || 0)
        + (st.exportable ? ' · 可导出 ' + st.exportable : '')
        + (st.sites ? ' · 站点 ' + st.sites : '');
    }
    if (!epState.items.length) {
      box.innerHTML = '<div class="hint">没有外部接口</div>';
      return;
    }
    box.innerHTML = epState.items.map(function(x){
      var c = epCompat(x);
      var role = String(x.role || '');
      var roleCls = EP_ROLE_CLASS[role] || '';
      var meta = [];
      if (x.checkedAt) {
        meta.push(epFormat(x));
        meta.push((x.siteCount || 0) + ' 站点');
        if (x.liveCount) meta.push((x.liveCount || 0) + ' 直播');
        if (x.spiderKind) meta.push('spider: ' + x.spiderKind);
        if (x.ms) meta.push(x.ms + 'ms');
      } else {
        meta.push('还没检测');
      }
      return '<div class="gwrow" data-id="' + escHtml(x.id) + '">'
        + '<div class="gwlead"><span class="gwrole ' + roleCls + '">' + escHtml(role || '接口') + '</span>'
        + '<div class="gwname"><b>' + escHtml(x.name) + '</b><span class="gwurl" title="' + escHtml(x.url) + '">' + escHtml(x.url) + '</span></div></div>'
        + '<div class="gwmeta">' + meta.map(function(m){ return '<span>' + escHtml(m) + '</span>'; }).join('') + '</div>'
        + '<div class="gwstate"><span class="pill ' + c.cls + '" title="' + escHtml(c.title) + '">' + c.text + '</span>'
        + (x.siteCount && x.spider ? '<button class="btn mini ghost" data-act="tvbox" title="导出成 TVBox / 影视仓配置；dex spider 由壳子执行">导出</button>' : '')
        + '<button class="btn mini ghost" data-act="check">检测</button></div>'
        + '</div>';
    }).join('');
    box.querySelectorAll('.gwrow').forEach(function(row){
      var id = row.getAttribute('data-id');
      var b = row.querySelector('button[data-act="check"]');
      if (b) b.addEventListener('click', function(){
        busy(b, true);
        api('/api/v1/endpoints/check', { method: 'POST', body: { id: id } })
          .then(function(){ return loadEndpoints(true); })
          .then(function(){ return loadCompat(); })
          .catch(fail).finally(function(){ busy(b, false); });
      });
      var ex = row.querySelector('button[data-act="tvbox"]');
      if (ex) ex.addEventListener('click', function(){
        busy(ex, true);
        api('/api/v1/endpoints/' + encodeURIComponent(id) + '/tvbox')
          .then(function(r){
            var text = JSON.stringify(r.config, null, 2);
            var url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
            var a = document.createElement('a');
            a.href = url;
            a.download = (r.id || 'endpoint') + '-tvbox.json';
            document.body.append(a);
            a.click();
            a.remove();
            setTimeout(function(){ URL.revokeObjectURL(url); }, 1500);
            toast('已导出 ' + (r.name || id) + '：' + r.siteCount + ' 站点' + (r.liveCount ? ' / ' + r.liveCount + ' 直播' : ''));
          })
          .catch(fail).finally(function(){ busy(ex, false); });
      });
    });
    renderAudit();
  }

  function renderAudit(){
    var box = $('#gwAudit');
    if (!box) return;
    var a = epState.audit;
    if (!a) { box.hidden = true; return; }
    var issues = Array.isArray(a.issues) ? a.issues : [];
    if (!issues.length) {
      box.hidden = false;
      box.innerHTML = '<b>兼容性</b><span class="muted">没发现未兼容的格式</span>';
      return;
    }
    var pending = issues.filter(function(it){ return it.level === 'bad' || it.level === 'warn'; }).length;
    box.hidden = false;
    box.innerHTML = '<details class="gwaudit-fold"><summary class="gwaudit-h"><b>源兼容性</b><span class="muted">'
      + (pending ? pending + ' 类待处理' : '没有待处理项') + ' · 共 ' + issues.length + ' 类</span></summary>'
      + '<div class="gwaudit-list">' + issues.map(function(it){
        var names = (it.items || []).slice(0, 3).map(function(x){ return x.name || x.id; }).filter(Boolean);
        var more = (it.items || []).length > names.length ? ' 等 ' + it.items.length + ' 条' : '';
        return '<div class="gwissue ' + escHtml(it.level || '') + '"><details><summary><span class="dot"></span><b>'
          + escHtml(it.title) + (it.count ? ' · ' + it.count : '') + '</b></summary><div class="gwissue-body">'
          + '<p>' + escHtml(it.detail) + '</p>'
          + (names.length ? '<p class="gwissue-names">' + escHtml(names.join('、') + more) + '</p>' : '')
          + '</div></details></div>';
      }).join('') + '</div></details>';
  }

  function loadEndpoints(quiet){
    if (!quiet) epState.loading = true;
    return api('/api/v1/endpoints').then(function(d){
      epState.items = d.items || [];
      epState.stats = d.stats || {};
      renderEndpoints();
      return d;
    }).catch(function(err){
      var box = $('#gwList');
      if (box) box.innerHTML = '<div class="hint">外部接口加载失败：' + escHtml(err.message || String(err)) + '</div>';
    }).finally(function(){ epState.loading = false; });
  }

  function loadCompat(){
    return api('/api/v1/compat').then(function(d){
      epState.audit = d;
      renderAudit();
      return d;
    }).catch(function(){ /* 审计失败不挡接口表 */ });
  }

  (function bindEndpoints(){
    var all = $('#btnGwCheck');
    if (all) all.addEventListener('click', function(){
      busy(all, true);
      api('/api/v1/endpoints/check', { method: 'POST', body: {} })
        .then(function(){ return loadEndpoints(true); })
        .then(function(){ return loadCompat(); })
        .then(function(){ toast('接口已检测'); })
        .catch(fail).finally(function(){ busy(all, false); });
    });
    loadEndpoints();
    loadCompat();
  })();

  // ── V40 #15：音乐开放 API / wanyuan:// Scheme 文档 ─────────────
  (function renderMusicOpenDoc(){
    var view = document.querySelector('#view-api');
    if (!view || view.querySelector('.js-mu-open-doc')) return;

    var token = '';
    try { token = localStorage.getItem('wy.token') || ''; } catch (e) { token = ''; }
    var origin = location.origin || '';
    var apiBase = origin + '/api/v1/music/open';
    var launchBase = origin + '/music/launch';

    function qs(obj) {
      var p = new URLSearchParams();
      Object.keys(obj).forEach(function (k) {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') p.set(k, obj[k]);
      });
      if (token) p.set('token', token);
      var s = p.toString();
      return s ? '?' + s : '';
    }
    function apiUrl(action, params) { return apiBase + '/' + action + qs(params); }
    function launchUrl(action, params) { return launchBase + qs(Object.assign({ action: action }, params)); }
    function schemeUrl(action, params) {
      var p = new URLSearchParams();
      Object.keys(params || {}).forEach(function (k) {
        if (params[k] !== undefined && params[k] !== null && params[k] !== '') p.set(k, params[k]);
      });
      if (token) p.set('token', token);
      var s = p.toString();
      return 'wanyuan://music/' + action + (s ? '?' + s : '');
    }
    function copyBtn(url, label) {
      return '<button type="button" class="btn mini ghost js-mu-copy" data-copy="' +
        escHtml(url) + '">' + escHtml(label || '复制') + '</button>';
    }
    function card(title, desc, url, copyLabel) {
      return '<div class="api-card">' +
        '<div class="api-card-head"><div class="api-card-title"><b>' + escHtml(title) + '</b></div>' +
        copyBtn(url, copyLabel) + '</div>' +
        (desc ? '<p class="hint" style="margin:6px 0 8px;line-height:1.6">' + desc + '</p>' : '') +
        '<div class="api-url"><code>' + escHtml(url) + '</code></div>' +
      '</div>';
    }

    var actions = [
      {
        t: '搜索歌曲 search',
        d: '关键词 <code>q</code>（或 <code>keywords</code>）必填；<code>page</code>、<code>limit</code>、<code>sources</code>（逗号分隔音源）可选。',
        u: apiUrl('search', { q: '晴天', page: 1, limit: 20 })
      },
      {
        t: '取播放直链 play / url',
        d: '两种方式二选一：①<code>source</code>+<code>id</code> 精确取链（可带 <code>extra</code> JSON）；②只给 <code>name</code> 按歌名模糊解析，可带 <code>artist</code>/<code>album</code>/<code>duration</code>。返回 <code>playUrl</code>（本机转发，支持 Range 与令牌）与上游 <code>directUrl</code>。',
        u: apiUrl('play', { source: 'kw', id: '歌曲ID', name: '晴天', artist: '周杰伦' })
      },
      {
        t: '歌词 lyric',
        d: '<code>name</code> 模式会跨音源兜底；<code>source</code>+<code>id</code> 只取指定音源。',
        u: apiUrl('lyric', { name: '晴天', artist: '周杰伦' })
      },
      {
        t: '歌单详情 playlist',
        d: '<code>source</code> 与 <code>id</code> 必填；可带 <code>name</code>/<code>cover</code>/<code>creator</code>/<code>link</code> 作为补全。',
        u: apiUrl('playlist', { source: 'kw', id: '歌单ID' })
      },
      {
        t: '榜单/推荐 rank',
        d: '内置音乐盒没有独立的榜单曲目接口，本动作返回推荐榜单歌单（<code>kind=chart-playlists</code>）；拿到歌单 <code>source</code>+<code>id</code> 后再调 <code>playlist</code> 取曲目。<code>limit</code>、<code>sources</code>、<code>refresh=1</code> 可选。',
        u: apiUrl('rank', { limit: 12 })
      },
      {
        t: '一键生成三种链接 links',
        d: '给同一个动作和参数，一次返回 <code>scheme</code>、<code>launchUrl</code>、<code>apiUrl</code>；<code>action</code> 默认 search。',
        u: apiUrl('links', { action: 'play', name: '晴天', artist: '周杰伦' })
      }
    ];

    var errorRows = [
      ['MUSIC_PARAM_INVALID (400)', '参数缺失/非法，错误信息可直接提示用户'],
      ['MUSIC_NO_COPYRIGHT (403/404)', '无版权、会员付费、下架或音源拒绝播放'],
      ['MUSIC_SOURCE_UNAVAILABLE (502/503)', '音乐盒未运行、上游连接失败或返回结构异常'],
      ['MUSIC_TIMEOUT (504)', '上游超时；可稍后重试或换音源'],
      ['MUSIC_NOT_FOUND (404)', '没有匹配的歌曲/歌单/歌词'],
      ['MUSIC_RATE_LIMITED (429)', '触发限流；响应头 <code>Retry-After</code> 给出建议等待秒数'],
      ['401 / 403', '未带令牌、令牌错误，或当前配置档令牌无权访问（配置档只读策略）']
    ];

    var section = document.createElement('div');
    section.className = 'api-section js-mu-open-doc';
    section.innerHTML =
      '<div class="api-sec-head">' +
        '<div><span class="api-kicker">03 / MUSIC OPEN API</span><h3>音乐开放接口与 Scheme</h3></div>' +
        '<p>给第三方播放器、快捷指令或外部脚本的稳定音乐接口；统一信封 <code>{code,msg,data}</code>，' +
        '默认沿用 <code>server.token</code> 鉴权（未配置令牌的局域网开放部署除外），' +
        '默认每令牌/IP 每分钟 120 次，可用 <code>server.musicOpenRpm</code> 或环境变量 ' +
        '<code>WANYUAN_MUSIC_OPEN_RPM</code> 调整。</p>' +
      '</div>' +
      '<div class="api-cards">' + actions.map(function (a) {
        return card(a.t, a.d, a.u, '复制示例');
      }).join('') + '</div>' +
      '<div class="api-section" style="margin-top:14px">' +
        '<div class="api-sec-head"><div><span class="api-kicker">SCHEME / LAUNCH</span><h3>手机一键唤起</h3></div></div>' +
        '<div class="api-cards">' +
          card('自定义协议 wanyuan://music/&lt;action&gt;',
            '形如 <code>wanyuan://music/play?source=…&amp;id=…&amp;token=…</code>；' +
            '需要手机端注册该 scheme（当前 Web 管理台只能生成链接，<b>未在真机验证系统级唤起</b>，见交付报告边界）。',
            schemeUrl('play', { source: 'kw', id: '歌曲ID', name: '晴天', artist: '周杰伦' }), '复制 Scheme') +
          card('HTTP 唤起页 /music/launch',
            '在手机浏览器或快捷指令中打开，页面会自动尝试跳转 scheme，失败时提供网页音乐入口与原始 API 地址。',
            launchUrl('search', { q: '晴天' }), '复制唤起地址') +
          card('快捷指令 / 第三方播放器导入',
            '把下面的 API 基址作为服务根地址；搜索→取直链的两步调用可由快捷指令串联。' +
            '播放地址自带当前令牌，可直接交给支持 URL 的播放器。',
            apiBase, '复制 API 基址') +
        '</div>' +
        '<p class="api-note">播放直链为万源本机音乐盒转发地址（支持 Range），需保持服务运行；' +
        '若上游返回临时直链，响应字段 <code>directUrl</code> 会同时给出。</p>' +
      '</div>' +
      '<div class="api-section" style="margin-top:14px">' +
        '<div class="api-sec-head"><div><span class="api-kicker">ERROR CODES</span><h3>错误分类</h3></div></div>' +
        '<div class="autolist">' + errorRows.map(function (r) {
          return '<div class="autorow"><div class="automain">' +
            '<div class="automtitle"><code>' + escHtml(r[0]) + '</code></div>' +
            '<div class="automdesc">' + r[1] + '</div>' +
          '</div></div>';
        }).join('') + '</div>' +
      '</div>';

    view.appendChild(section);

    section.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.js-mu-copy') : null;
      if (!btn) return;
      var text = btn.getAttribute('data-copy') || '';
      var done = function () { toast('已复制'); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text, done); });
      } else {
        fallbackCopy(text, done);
      }
    });

    function fallbackCopy(text, done) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); }
      catch (err) { toast('复制失败，请手动选择', true); }
      document.body.removeChild(ta);
    }
  })();
