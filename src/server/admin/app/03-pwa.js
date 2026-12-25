  // ── PWA：装到桌面 + 离线壳 + 断网提示 ──────────────────────────────
  // 这一段只做「让手机把它当 App」：注册 Service Worker、接管安装提示、
  // 给 iOS 用户一条 Safari 的加桌面路径说明。业务逻辑一律不在这里，
  // 缓存策略全部在 /sw.js 里（接口与出口明确 bypass，不缓存源表）。
  var PWA = {
    promptEvent: null,
    installed: false,
    bar: null,
    get standalone(){
      return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
        || window.navigator.standalone === true;
    }
  };

  function pwaIsIOS(){
    var ua = navigator.userAgent || '';
    // iPadOS 13+ 的 UA 冒充 macOS，靠触摸点数补判
    return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  }

  /** 安装引导条：只在「能装」或「iOS 还没装」时出现，装完/关掉就不再烦人。 */
  function renderInstallChip(){
    if (PWA.installed || PWA.standalone) return;
    if (PWA.bar) return;
    var dismissed = '';
    try { dismissed = localStorage.getItem('wy.pwa.dismissed') || ''; } catch (e) {}
    if (dismissed) return;
    var ios = pwaIsIOS();
    if (!PWA.promptEvent && !ios) return;
    var bar = document.createElement('div');
    bar.id = 'pwaHintBar';
    bar.className = 'pwa-hint';
    bar.setAttribute('role', 'status');
    var text = ios
      ? '在 Safari 里点「分享 → 添加到主屏幕」，之后像 App 一样打开'
      : '把这个控制台装到桌面，打开更快、断网也有壳';
    bar.innerHTML = '<span class="pwa-hint-ico" aria-hidden="true">＋</span>'
      + '<span class="pwa-hint-text">' + escHtml(text) + '</span>'
      + (PWA.promptEvent ? '<button type="button" class="pwa-hint-go">安装</button>' : '')
      + '<button type="button" class="pwa-hint-x" aria-label="以后再说">×</button>';
    document.body.appendChild(bar);
    PWA.bar = bar;
    var go = bar.querySelector('.pwa-hint-go');
    if (go) {
      go.addEventListener('click', function(){
        var ev = PWA.promptEvent;
        PWA.promptEvent = null;
        PWA.bar = null;
        bar.remove();
        if (!ev) return;
        ev.prompt();
        ev.userChoice.then(function(choice){
          if (choice && choice.outcome === 'accepted') {
            PWA.installed = true;
            toast('已装到桌面');
          } else {
            try { localStorage.setItem('wy.pwa.dismissed', '1'); } catch (e) {}
          }
        }).catch(function(){});
      });
    }
    bar.querySelector('.pwa-hint-x').addEventListener('click', function(){
      try { localStorage.setItem('wy.pwa.dismissed', '1'); } catch (e) {}
      PWA.bar = null;
      bar.remove();
    });
  }

  window.addEventListener('beforeinstallprompt', function(ev){
    // 默认的迷你信息条太丑，拦下来用自己的；用户点了安装才 prompt
    ev.preventDefault();
    PWA.promptEvent = ev;
    renderInstallChip();
  });

  window.addEventListener('appinstalled', function(){
    PWA.installed = true;
    if (PWA.bar) { PWA.bar.remove(); PWA.bar = null; }
  });

  // 断网/恢复只给一条 toast，不在界面上盖蒙层：源表可能已经渲染好了
  window.addEventListener('offline', function(){ toast('网络已断开，当前页面仍可查看', true); });
  window.addEventListener('online', function(){ toast('网络已恢复'); });

  (function registerServiceWorker(){
    if (!('serviceWorker' in navigator)) return;
    // 只在 https 或 localhost 下注册：局域网 http 打开时浏览器本来就不允许 SW
    var secure = location.protocol === 'https:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    if (!secure) return;
    window.addEventListener('load', function(){
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function(reg){
        // 新版本就位后直接接管，避免用户第二天还看到旧壳
        reg.addEventListener('updatefound', function(){
          var sw = reg.installing;
          if (!sw) return;
          sw.addEventListener('statechange', function(){
            if (sw.state === 'installed' && navigator.serviceWorker.controller) {
              sw.postMessage('skip-waiting');
            }
          });
        });
      }).catch(function(err){
        // 注册失败不影响管理台本身，只记一条，不弹窗
        if (window.console && console.warn) console.warn('[pwa] Service Worker 注册失败', err && err.message);
      });
    });
    setTimeout(renderInstallChip, 1200);
  })();
