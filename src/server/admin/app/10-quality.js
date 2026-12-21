
  // 四类：能搜到 / 首页正常但搜不通（源还能用，别删）/ 首页都空（站点挂了）/ 没搜索能力
  var SEARCH_VERDICT = {
    works: { text: '能搜到', cls: 'ok' },
    searchOnly: { text: '搜不通', cls: 'warn' },
    down: { text: '搜不动', cls: 'warn' },
    none: { text: '搜不通', cls: 'warn' },
    unsupported: { text: '没搜索', cls: 'muted' }
  };

  function probeSearchFor(e, btn){
    busy(btn, true);
    toast('实测搜索中：换三个词各搜一遍…');
    api('/api/v1/sources/' + encodeURIComponent(e.id) + '/probe-search', { method: 'POST', body: {} })
      .then(function(r){
        log('搜索实测 ' + e.name, r);
        var v = SEARCH_VERDICT[r.verdict] || { text: r.verdict };
        toast(e.name + '：' + (v.text || '') + ' · ' + (r.note || ''), r.verdict !== 'works');
        if (state.quality[e.id]) {
          state.quality[e.id].searchProbe = r.verdict;
          state.quality[e.id].searchNote = r.note;
        }
        renderSources();
      })
      .catch(fail)
      .finally(function(){ busy(btn, false); });
  }
  function statusCell(e){
    var h = state.health[e.id];
    if (!e.enabled) return el('span', { class: 'badge muted', text: '已停用' });
    if (!h) return el('span', { class: 'badge muted', text: '未加载' });
    return h.available ? el('span', { class: 'badge ok', text: '可用' }) : el('span', { class: 'badge bad', text: '熔断' });
  }

  // 体检徽标：能连上不等于好用。翻页、搜索、正文三项直接对应壳子里的
  // 「点第二页还是第一页」「搜不到」「点进去空白」，放在列表上一眼能扫。
  function qualityCell(e){
    var q = state.quality[e.id];
    if (!q) return el('span', { class: 'muted', text: '未体检' });
    var out = [];
    if (!q.ok) { out.push(el('span', { class: 'bad', text: '连不上' })); return el('div', { class: 'q' }, out); }
    // 健康分只是展示/排序，不参与 T4 闸门；放在最前面，扫列表时先看整体水平
    if (typeof q.score === 'number') {
      out.push(el('span', {
        class: q.score >= 85 ? 'ok' : (q.score >= 60 ? 'warn' : 'bad'),
        text: q.score + ' 分',
        title: '体检健康分：首屏/搜索/翻页/详情/正文/播放按权重折算，仅用于排序和找短板'
      }));
    }
    var paging = q.paging;
    // 翻页分三种，处置完全不同：
    //   param：第二页请求的地址和第一页一模一样——页码根本没拼进去，这是我们能修的
    //   dup  ：地址变了但内容一样——站点不认页码，修不动
    //   empty：第二页是空的——站点就一页，不算坏
    if (paging === 'ok') out.push(el('span', { class: 'ok', text: '翻页 ok' }));
    else if (paging === 'param') out.push(el('span', { class: 'warn', text: '页码没生效', title: '第二页请求的地址和第一页一样，模板里页码没拼进去，这个能修' }));
    else if (paging === 'dup') out.push(el('span', { class: 'bad', text: '翻页重复', title: '地址变了但内容还是第一页，站点不认页码。这一栏历史上会抖动，重检一次更准' }));
    else if (paging === 'single') out.push(el('span', { class: 'muted', text: '单页', title: '第二页没有内容，站点就这么一页' }));
    else if (paging === 'empty') out.push(el('span', { class: 'warn', text: '分类空', title: '分类第一页请求成功，但一条都没解析出来' }));
    else if (paging === 'nofetch') out.push(el('span', { class: 'warn', text: '分类取不到', title: '分类页请求超时或报错，站点忙，过会儿再看' }));
    else if (paging === 'noclass') out.push(el('span', { class: 'muted', text: '无分类', title: '这个源本身不带分类页，不算毛病' }));
    // 0 条不一定坏：实测同一批源连续请求几次后，站点会回一张空页（反爬/限流）。
    // 标成「搜不到?」并做成可以点的——点一下当场换三个词实搜，
    // 报告会告诉你「这站真没这本书」还是「它把我挡了」，两种处置正相反
    if (q.searchProbe) {
      var pv = SEARCH_VERDICT[q.searchProbe];
      out.push(el('span', { class: pv.cls, text: pv.text, title: q.searchNote || '' }));
    } else if (q.search === 0) {
      out.push(el('button', {
        class: 'mini q-probe',
        text: '搜不到?',
        title: (q.searchNote || '可能是站点限流，也可能确实没这本书') + '（点一下实测）',
        onclick: function(ev){ probeSearchFor(e, ev.currentTarget); }
      }));
    }
    else if (q.search > 0) out.push(el('span', { class: 'ok', text: '搜到 ' + q.search }));
    // 播放验证单独一栏：有播放地址不等于真能出流，尤其是 m3u8/直链。
    if (q.playStatus === 'playable' || q.play === 1 || q.playOk > 0) {
      out.push(el('span', { class: 'ok', text: '播放 ok', title: q.playHost ? ('已取到媒体字节 · ' + q.playHost) : '已取到媒体字节' }));
    } else if (q.play === 0 && q.playStatus === 'needs-parse') {
      out.push(el('span', { class: 'warn', text: '播放需解析', title: q.playError || '拿到的是播放页，交给壳子/JX 解析，Node 侧未验到直链' }));
    } else if (q.play === 0 && q.playStatus === 'needs-client') {
      out.push(el('span', { class: 'warn', text: '需客户端', title: q.playError || '磁力/ed2k 链接，需要支持 BT 或对应协议的客户端' }));
    } else if (q.play === 0) {
      out.push(el('span', { class: 'bad', text: '播放失败', title: q.playError || ('播放探活：' + (q.playStatus || '失败')) }));
    } else if (q.ok && (e.mediaType === 'video' || e.mediaType === 'audio')) {
      out.push(el('span', { class: 'muted', text: '播放未验', title: '还没跑播放深检；点「播放深检」验证 m3u8/直链首段' }));
    }
    // 能力边界先判：@webjs: 的正文只能在 App 的 WebView 里跑，标红只会制造「修不完的红」
    if (q.unsupported === 'webjs') out.push(el('span', { class: 'muted', text: '需 WebView', title: q.bodyNote || '正文规则是 @webjs:，Node 侧跑不了，换源比修源划算' }));
    else if (q.body === 0) out.push(el('span', { class: 'bad', text: '正文空' }));
    else if (q.body > 0) out.push(el('span', { class: 'muted', text: q.bodyKind === 'pics' ? q.body + ' 图' : q.body + ' 字' }));
    // 「无章节」分两种：站上本来就没目录（修不动，别反复报红），和规则没解析出来（能修）
    else if (q.chapters === -1) out.push(el('span', { class: 'warn', text: '详情失败', title: '列表有东西，但详情页取不到（超时/被挡/规则报错），不是没目录' }));
    else if (q.chapters === 0 && q.tocWhy === 'site') out.push(el('span', { class: 'muted', text: '站无目录', title: '详情页和目录页都没有章节链接，站点只给了简介或首章，换源比修源划算' }));
    else if (q.chapters === 0) out.push(el('span', { class: 'bad', text: '无章节', title: '详情页里有章节链接但目录解析为空，可进修复队列' }));
    else if (q.chapters > 0) out.push(el('span', { class: 'muted', text: e.mediaType === 'video' ? q.chapters + ' 集' : (e.mediaType === 'audio' ? '音频未验' : '正文未测') }));
    if (q.cover === 0) out.push(el('span', { class: 'muted', text: '无封面' }));
    // 首屏一条都没出：这是最直白的「打不开」，别再让它显示成已体检
    if (Array.isArray(q.fail) && q.fail.includes('home')) out.push(el('span', { class: 'bad', text: '首屏空', title: '首页既没分类也没条目，源等于打不开' }));
    if (q.error) out.push(el('span', { class: 'warn', text: '报错', title: String(q.error).slice(0, 120) }));
    if (e.paging) out.push(el('span', { class: 'tag', text: '翻页 ' + e.paging }));
    if (!out.length) out.push(el('span', { class: 'muted', text: '已体检' }));
    return el('div', { class: 'q' }, out);
  }

  function matchQuality(e){
    var mode = state.qfilter;
    if (!mode) return true;
    var q = state.quality[e.id];
    if (mode === 'untested') return !q;
    if (!q) return false;
    // 「单页 / 无分类」是正常的，别塞进异常筛选里
    if (mode === 'bad') return !q.ok || q.paging === 'dup' || q.paging === 'empty' || q.paging === 'nofetch' || q.search === 0 || q.body === 0;
    if (mode === 'paging') return q.paging === 'dup' || q.paging === 'empty' || q.paging === 'nofetch' || q.paging === 'param';
    if (mode === 'search') return q.search === 0;
    if (mode === 'body') return q.body === 0;
    if (mode === 'playfail') return q.play === 0 && q.playStatus !== 'needs-parse' && q.playStatus !== 'needs-client' && q.playStatus !== 'unprobed';
    if (mode === 'playok') return q.play === 1 || q.playOk > 0;
    // 「有详情没目录」只算能修的（rule）；站上本来就没目录的不该混进来
    if (mode === 'toc') return q.chapters === 0 && q.tocWhy !== 'site';
    if (mode === 'cover') return q.cover === 0;
    return true;
  }
