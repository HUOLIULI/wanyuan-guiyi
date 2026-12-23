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
      if (window.__maintProgress) window.__maintProgress.start(only.indexOf('remove') >= 0 ? '执行删除' : '执行停用', 0, '按预检清单落盘，删除前先归档…');
      api('/api/v1/prune/apply', { method: 'POST', body: { only: only } }).then(function(r){
        var msg = [];
        if (r.removed) msg.push('删除 ' + r.removed + ' 条');
        if (r.disabled) msg.push('停用 ' + r.disabled + ' 条');
        toast(msg.join('，') || '没有改动');
        if (window.__maintProgress) window.__maintProgress.finish(msg.join('，') || '没有改动');
        log('清理失效源：' + msg.join('，') + (r.archive ? '（归档 ' + r.archive + '）' : ''));
        panel.hidden = true;
        return loadSources();
      }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){ busy(b, false); });
    }

    var pollTimer = null;
    function stopPoll(){ if (pollTimer) clearInterval(pollTimer); pollTimer = null; }

    // 预检进度：只在 POST 还挂着时轮询，不改源，只更新顶部那条进度条。
    // onDone 给「刷新后接回」用：后台扫描结束时页面还在，就把清单取回来。
    function watchProgress(onDone){
      stopPoll();
      pollTimer = setInterval(function(){
        api('/api/v1/prune/status').then(function(s){
          if (!s) return;
          if (s.running) {
            if (s.total) {
              if (window.__maintProgress) {
                window.__maintProgress.start('清理预检', s.total, '清理预检：' + (s.done || 0) + ' / ' + s.total);
                window.__maintProgress.set(s.done || 0, s.total, '清理预检：' + (s.done || 0) + ' / ' + s.total);
              }
            } else if (window.__maintProgress) {
              window.__maintProgress.note('正在统计源数量…');
            }
            return;
          }
          stopPoll();
          if (onDone) onDone();
        }).catch(function(){ /* 单次轮询失败不影响扫描 */ });
      }, 900);
    }

    // 用户扫到一半关掉页面，再回来：进度继续显示，扫完把清单接上。
    // 之前只靠 POST 的 then 拿结果，刷新后后台扫完也看不到可删清单。
    window.__resumePrune = function(){
      api('/api/v1/prune/plan').then(function(d){
        if (!d) return;
        var p = d.progress || {};
        if (p.running) {
          busy(btn, true);
          btn.textContent = '正在真探…';
          if (window.__maintProgress) {
            window.__maintProgress.start('清理预检', p.total || 0, p.total ? ('清理预检：' + (p.done || 0) + ' / ' + p.total) : '正在统计源数量…');
          }
          watchProgress(function(){
            busy(btn, false);
            btn.textContent = '清理失效源';
            api('/api/v1/prune/plan').then(function(r){
              if (r && r.plan) {
                paint(r.plan);
                if (window.__maintProgress) window.__maintProgress.finish('预检完成：探 ' + r.plan.total + ' 条，可删 ' + (r.plan.remove || []).length + '，建议停用 ' + (r.plan.disable || []).length);
              } else if (window.__maintProgress) {
                window.__maintProgress.finish('预检已结束，但清单已过期，请重新预检', true);
              }
            }).catch(function(){});
          });
        } else if (d.plan) {
          // 上次扫完的清单还在 30 分钟有效期内：直接摊开，不用再探一遍
          paint(d.plan);
          if (window.__maintProgress) {
            var doneText = '预检完成：探 ' + d.plan.total + ' 条，可删 ' + (d.plan.remove || []).length + '，建议停用 ' + (d.plan.disable || []).length;
            window.__maintProgress.restore('清理预检', d.plan.total, '上次预检结果', d.plan.ms);
            window.__maintProgress.set(d.plan.total, d.plan.total, doneText);
            window.__maintProgress.finish(doneText);
          }
        }
      }).catch(function(){});
    };

    btn.addEventListener('click', function(){
      // 全库真探会打几百个上游，手机上一不小心点到就要等几分钟，先问一句
      if (!confirm('清理失效源会逐源真跑首页/分类/搜索（Legado + TVBox + 音乐 + 直播），全库大约 1~2 分钟。只预检、不删源，先看清单再决定。开始？')) return;
      busy(btn, true);
      btn.textContent = '正在真探…';
      if (window.__maintProgress) window.__maintProgress.start('清理预检', 0, '逐源真跑首页 / 分类 / 搜索…');
      // 真探 400 多个源要一两分钟，先把它写到操作输出里，别让人以为卡死了
      log('开始清理预检：逐源真跑首页/分类/搜索，约 1~2 分钟');
      watchProgress();
      api('/api/v1/prune/scan', { method: 'POST', body: {} }).then(function(d){
        paint(d);
        if (window.__maintProgress) window.__maintProgress.finish('预检完成：探 ' + d.total + ' 条，可删 ' + (d.remove || []).length + '，建议停用 ' + (d.disable || []).length);
        log('清理预检完成：可删 ' + (d.remove || []).length + ' 条，建议停用 ' + (d.disable || []).length +
          ' 条，超时 ' + (d.slow || []).length + ' 条', { slow: (d.slow || []).map(function(x){ return x.name; }) });
      }).catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); }).finally(function(){
        stopPoll();
        busy(btn, false);
        btn.textContent = '清理失效源';
      });
    });
  })();
