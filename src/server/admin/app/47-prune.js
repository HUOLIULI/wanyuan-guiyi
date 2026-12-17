  // ---------------- 清理失效源（真探 → 分档 → 归档后删/停） ----------------
  // 和「源体检」的区别：体检出报告留着给你看，这里出的是「删还是停」的决定。
  // 两步：先预检（只算不动），把清单摊开；再确认执行。删除前服务端会归档。
  (function bindPrune(){
    var btn = $('#btnPrune');
    var panel = $('#prunePanel');
    if (!btn || !panel) return;
    var plan = null;

    function boardName(b){
      return { legado: 'Legado', tvbox: 'TVBox', music: '音乐', iptv: 'IPTV' }[b] || b || '其他';
    }
    function list(title, arr, cls){
      if (!arr.length) return '';
      return '<div class="prune-sec"><div class="prune-h ' + cls + '">' + title + ' · ' + arr.length + ' 条</div>' +
        arr.slice(0, 200).map(function(x){
          return '<div class="prune-row" title="' + escHtml(x.error || '') + '">' +
            '<b>' + escHtml(x.name || x.id) + '</b>' +
            '<span>' + escHtml(boardName(x.board)) + ' · ' + escHtml(x.why) + '</span></div>';
        }).join('') + '</div>';
    }

    function paint(d){
      plan = d;
      var total = (d.remove || []).length;
      var dis = (d.disable || []).length;
      var slow = (d.slow || []).length;
      var head = '<div class="prune-top">' +
        '<b>探了 ' + d.total + ' 条</b><span>' +
        (total + dis
          ? ('可删 ' + total + ' 条 · 建议停用 ' + dis + ' 条 · 正常 ' + d.keep + ' 条' +
             (slow ? ' · 超时未计 ' + slow + ' 条' : ''))
          : '全部正常，没有要清的') +
        '</span><em>' + Math.round((d.ms || 0) / 1000) + 's</em></div>' +
        (slow ? '<p class="hint" style="margin:6px 0 0">超时的那 ' + slow + ' 条不算失败：手机网络和上游限流都会超时，' +
          '交给巡检连续 3 轮判。要看是哪几条，去操作输出。</p>' : '');
      var body = list('直接删除（域名/路径已废）', d.remove || [], 'bad') +
        list('只停用（超时 / 能连上没内容）', d.disable || [], 'warn');
      var acts = '';
      if (total || dis) {
        acts = '<div class="prune-acts">' +
          (total ? '<button class="btn danger" id="pruneDel">删除这 ' + total + ' 条</button>' : '') +
          (dis ? '<button class="btn warn" id="pruneOff">停用这 ' + dis + ' 条</button>' : '') +
          '<button class="btn ghost" id="pruneCancel">取消</button></div>' +
          '<p class="hint">删除前会自动归档到 <code>data/backup/</code>，删错了能捞回来。停用只改开关，随时能再开。</p>';
      } else {
        acts = '<div class="prune-acts"><button class="btn ghost" id="pruneCancel">收起</button></div>';
      }
      panel.innerHTML = head + body + acts;
      panel.hidden = false;

      var del = panel.querySelector('#pruneDel'), off = panel.querySelector('#pruneOff'), cancel = panel.querySelector('#pruneCancel');
      if (cancel) cancel.addEventListener('click', function(){ panel.hidden = true; panel.innerHTML = ''; plan = null; });
      if (del) del.addEventListener('click', function(){ apply(['remove'], del); });
      if (off) off.addEventListener('click', function(){ apply(['disable'], off); });
    }

    function apply(only, b){
      if (!plan) return;
      busy(b, true);
      api('/api/v1/prune/apply', { method: 'POST', body: { only: only } }).then(function(r){
        var msg = [];
        if (r.removed) msg.push('删除 ' + r.removed + ' 条');
        if (r.disabled) msg.push('停用 ' + r.disabled + ' 条');
        toast(msg.join('，') || '没有改动');
        log('清理失效源：' + msg.join('，') + (r.archive ? '（归档 ' + r.archive + '）' : ''));
        panel.hidden = true;
        return loadSources();
      }).catch(fail).finally(function(){ busy(b, false); });
    }

    btn.addEventListener('click', function(){
      // 全库真探会打几百个上游，手机上一不小心点到就要等几分钟，先问一句
      if (!confirm('清理失效源会逐源真跑首页/分类/搜索（Legado + TVBox + 音乐 + 直播），全库大约 1~2 分钟。只预检、不删源，先看清单再决定。开始？')) return;
      busy(btn, true);
      btn.textContent = '正在真探…';
      // 真探 400 多个源要一两分钟，先把它写到操作输出里，别让人以为卡死了
      log('开始清理预检：逐源真跑首页/分类/搜索，约 1~2 分钟');
      api('/api/v1/prune/scan', { method: 'POST', body: {} }).then(function(d){
        paint(d);
        log('清理预检完成：可删 ' + (d.remove || []).length + ' 条，建议停用 ' + (d.disable || []).length +
          ' 条，超时 ' + (d.slow || []).length + ' 条', { slow: (d.slow || []).map(function(x){ return x.name; }) });
      }).catch(fail).finally(function(){
        busy(btn, false);
        btn.textContent = '清理失效源';
      });
    });
  })();
