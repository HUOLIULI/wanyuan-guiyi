/**
 * 分类体检（前端）：把「分类存在但没内容」的空壳类找出来，下发时去掉。
 *
 * 为什么值得单独一个按钮：体检只会告诉你「这个源还能不能用」，
 * 一个源可用不代表它每个分类都有片。实测几家采集站的「电视剧/电影」大类
 * 点开就是空白页，用户第一反应是「这个源坏了」。
 */
(function bindClassScan() {
  var btn = $('#btnClassScan');
  // 重新分类：判据（规则 + 分类表）都在 core/taxonomy.js，这里只管按一下。
  // 手改过的（catsBy=user）和 AI 判过的不会被覆盖，所以可以放心连点
  var taxBtn = $('#btnTaxonomy');
  if (taxBtn) {
    taxBtn.addEventListener('click', function(){
      busy(taxBtn, true);
      if (window.__maintProgress) window.__maintProgress.start('题材标签', 0, '按站点分类表 + 站名重判题材…');
      api('/api/v1/taxonomy/scan', { method: 'POST', body: {} })
        .then(function(d){
          toast('重新分类：' + d.total + ' 条里 ' + d.tagged + ' 条有标签，改动 ' + d.changed + ' 条' +
            (d.kept ? '（跳过手改/AI 判定 ' + d.kept + ' 条）' : ''));
          if (window.__maintProgress) window.__maintProgress.finish('题材标签完成：' + d.tagged + ' 条有标签，改动 ' + d.changed + ' 条');
          if (typeof loadSources === 'function') loadSources();
        })
        .catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); fail(e); })
        .finally(function(){ busy(taxBtn, false); });
    });
  }

  // 内容判定：真拉源里的东西判题材。慢（每源 6~7 个请求），所以后台跑 + 轮询。
  var cBtn = $('#btnContentTax');
  if (cBtn) {
    var cTimer = null;
    var stopC = function(){ if (cTimer) clearInterval(cTimer); cTimer = null; };
    var pollC = function(){
      api('/api/v1/taxonomy/probe').then(function(d){
        if (d.running) {
          cBtn.textContent = '内容判定 ' + d.done + '/' + d.total;
          if (window.__maintProgress) {
            window.__maintProgress.start('内容校准', d.total, '内容校准：' + d.done + ' / ' + d.total);
            window.__maintProgress.set(d.done, d.total, '内容校准：' + d.done + ' / ' + d.total);
          }
          return;
        }
        stopC();
        busy(cBtn, false);
        cBtn.textContent = '内容校准';
        var lines = (d.last || []).slice(0, 3).map(function(x){
          return x.name + '：' + (x.tag ? x.tag + '（' + Math.round((x.share || 0) * 100) + '%）' : '不判');
        }).join('；');
        toast('内容判定完成：判定 ' + d.ok + ' 条 · 判不出 ' + d.none + ' 条' + (d.failed ? ' · 拉取失败 ' + d.failed : '') + (lines ? '。' + lines : ''));
        if (window.__maintProgress) window.__maintProgress.finish('内容校准完成：判定 ' + d.ok + ' 条，判不出 ' + d.none + ' 条');
        if (typeof loadSources === 'function') loadSources();
      }).catch(function(){ /* 轮询失败继续等下一轮 */ });
    };
    cBtn.addEventListener('click', function(){
      busy(cBtn, true);
      if (window.__maintProgress) window.__maintProgress.start('内容校准', 0, '真拉分类与条目，判断里面到底有什么…');
      api('/api/v1/taxonomy/probe', { method: 'POST', body: { limit: 20 } })
        .then(function(d){
          if (!d.total) {
            busy(cBtn, false);
            if (window.__maintProgress) window.__maintProgress.finish('没有可判的源：手改/AI 判过的跳过');
            toast('没有可判的源：手改/AI 判过的跳过');
            return;
          }
          if (window.__maintProgress) window.__maintProgress.set(0, d.total, '内容校准：0 / ' + d.total);
          toast('开始内容判定：' + d.total + ' 条，约 ' + Math.ceil(d.total * 3) + ' 秒');
          stopC(); cTimer = setInterval(pollC, 3000);
        })
        .catch(function(e){ if (window.__maintProgress) window.__maintProgress.fail(e); busy(cBtn, false); fail(e); });
    });
  }

  if (!btn) return;
  var timer = null;

  function perSourceText(d) {
    var rows = (d.sources || []).filter(function (s) { return s.empty > 0; });
    if (!rows.length) return '没有发现空分类';
    var byId = {};
    (state.sources || []).forEach(function (e) { byId[e.id] = e; });
    return rows.slice(0, 4).map(function (s) {
      return (byId[s.id] ? byId[s.id].name : s.id) + ' ' + s.empty + '/' + s.classes;
    }).join('、');
  }

  function stopPoll() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function poll() {
    api('/api/v1/classes').then(function (d) {
      if (d.scanning) {
        if (d.progress && d.progress.total) {
          btn.textContent = '扫描 ' + d.progress.done + '/' + d.progress.total;
          if (window.__maintProgress) {
            window.__maintProgress.start('空分类扫描', d.progress.total, '空分类扫描：' + d.progress.done + ' / ' + d.progress.total);
            window.__maintProgress.set(d.progress.done, d.progress.total, '空分类扫描：' + d.progress.done + ' / ' + d.progress.total);
          }
        }
        return;
      }
      stopPoll();
      busy(btn, false);
      btn.textContent = '空分类扫描';
      toast('分类体检完成：扫了 ' + d.scanned + ' 个源，' +
        (d.emptyTotal ? '隐藏 ' + d.emptyTotal + ' 个空分类（' + perSourceText(d) + '）' : '没发现空分类'));
      if (window.__maintProgress) window.__maintProgress.finish('空分类扫描完成：扫 ' + d.scanned + ' 个源，隐藏 ' + (d.emptyTotal || 0) + ' 个空分类');
      if (typeof loadSources === 'function') loadSources();
    }).catch(function () { /* 轮询失败继续等下一轮 */ });
  }

  function start(ids) {
    busy(btn, true);
    if (window.__maintProgress) window.__maintProgress.start('空分类扫描', ids.length, '每个源探前 12 个分类，逐个拉第一页…');
    toast('分类体检开始：每个源探前 12 个分类，跑完这里会提示');
    api('/api/v1/classes/scan', { method: 'POST', body: { ids: ids } })
      .then(function (d) {
        if (!d.started) {
          if (window.__maintProgress) window.__maintProgress.finish('已经有一轮在扫了');
          toast('已经有一轮在扫了'); busy(btn, false); return;
        }
        stopPoll();
        timer = setInterval(poll, 4000);
        poll();
      })
      .catch(function (e) {
        busy(btn, false);
        if (window.__maintProgress) window.__maintProgress.fail(e);
        toast('分类体检没起来：' + e.message, true);
      });
  }

  btn.addEventListener('click', function () {
    // 只扫当前页签里「启用 + 影视/漫画」的源：书源分类是榜单，扫它没意义还白打几十个请求
    var ids = (state.visible && state.visible.length ? state.visible : state.sources)
      .filter(function (e) { return e.enabled !== false && (e.mediaType === 'video' || e.mediaType === 'comic'); })
      .map(function (e) { return e.id; });
    if (!ids.length) {
      toast('当前页签没有影视/漫画源；到 TVBox 页签再点，或先调回「全部质量」', true);
      return;
    }
    if (!confirm('分类体检会逐个分类拉第一页（每源最多 12 个请求），' + ids.length + ' 个源大约要几分钟。开始？')) return;
    start(ids);
  });

  // 页面打开时如果后端还在扫（刷新过页面），接着轮询
  api('/api/v1/classes').then(function (d) {
    if (d && d.scanning) {
      busy(btn, true);
      if (d.progress && d.progress.total) btn.textContent = '扫描 ' + d.progress.done + '/' + d.progress.total;
      timer = setInterval(poll, 4000);
      poll();
    }
  }).catch(function () {});
})();
