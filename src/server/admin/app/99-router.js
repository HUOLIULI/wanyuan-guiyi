  // 五个页签都认 hash，别只认三个（#api 以前点了还是停在源管理）
  function openTabFromHash(){
    var raw = (location.hash || '').replace(/^#/, '');
    if (!raw) return;
    var parts = raw.split('/');
    // 源仓库归 Legado 之后，老地址 #repo 还要能打开，只是落点换成 #sources/repo
    if (parts[0] === 'repo') parts = ['sources', 'repo'];
    // 旧 #sources/list 是「源列表」地址；列表已并入源仓库，按同一视图渲染。
    // hash 原样保留，不重写也不新增可见页签，旧链接不会 404 或落到空页。
    if (parts[0] === 'sources' && parts[1] === 'list') {
      if (typeof showTab === 'function') showTab('sources', { noHash: true });
      return;
    }
    // 系统页共用顶层「系统」入口；#update 会自动并到 #auto
    if (typeof showTab === 'function') showTab(parts[0], { noHash: true });
    else {
      var btn = document.querySelector('nav button[data-tab="' + parts[0] + '"]');
      if (btn) btn.click();
    }
    if (parts[0] === 'tvbox' && parts[1]) {
      var sub = document.querySelector('#tvboxSub button[data-sub="' + parts[1] + '"]');
      if (sub) sub.click();
    }
    if (parts[0] === 'sources' && parts[1]) {
      var lsub = document.querySelector('#legadoSub button[data-sub="' + parts[1] + '"]');
      if (lsub) lsub.click();
    }
  }
  openTabFromHash();

  // 侧栏走秒：只在桌面侧栏存在时跑，1 秒一次，不碰业务状态。
  (function railClock(){
    var node = document.getElementById('railClock');
    if (!node) return;
    function tick(){
      node.textContent = window.__wyFmtClock(null, true);
    }
    tick();
    setInterval(tick, 1000);
  })();
  window.addEventListener('hashchange', openTabFromHash);
  // 初次加载时浏览器可能还没把 #modules 交给脚本，延迟一拍再跑一次；
  // 否则深链会停在默认的源池页，侧栏点「系统」却正常。
  setTimeout(openTabFromHash, 0);

})();
