  // ── v2.8.0 · 主题皮肤 + 全局指令台 ────────────────────────────────
  // 皮肤只改 CSS 变量与 body[data-skin]，不改业务 DOM；主题选择落 localStorage。
  var SKINS = ['aurora', 'obsidian', 'neon'];
  var SKIN_LABEL = { aurora: '极光', obsidian: '黑金', neon: '霓虹' };
  function applySkin(name, silent){
    if (SKINS.indexOf(name) < 0) name = 'aurora';
    document.body.setAttribute('data-skin', name);
    try { localStorage.setItem('wy.skin', name); } catch (e) {}
    document.querySelectorAll('.skin-dot').forEach(function(b){
      var on = b.getAttribute('data-skin') === name;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    document.querySelectorAll('.skin-switch,.mobile-skin').forEach(function(s){
      s.setAttribute('data-skin-name', SKIN_LABEL[name] || name);
    });
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', name === 'obsidian' ? '#0b0905' : name === 'neon' ? '#030a08' : '#050812');
    if (!silent) toast('主题：' + (SKIN_LABEL[name] || name));
  }
  // 液态玻璃需要一个真实光源：鼠标位置只写两个 CSS 变量，不碰 DOM 结构。
  // 用 rAF 合并高频 pointermove，触摸设备直接跳过。
  function initLiquidPointer(){
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var raf = 0, x = 18, y = 6;
    function apply(){
      raf = 0;
      document.body.style.setProperty('--mx', x.toFixed(2) + '%');
      document.body.style.setProperty('--my', y.toFixed(2) + '%');
    }
    document.addEventListener('pointermove', function(ev){
      if (ev.pointerType === 'touch') return;
      x = Math.max(0, Math.min(100, ev.clientX / Math.max(1, innerWidth) * 100));
      y = Math.max(0, Math.min(100, ev.clientY / Math.max(1, innerHeight) * 100));
      if (!raf) raf = requestAnimationFrame(apply);
    }, { passive: true });
  }

  function initSkins(){
    var saved = '';
    try { saved = localStorage.getItem('wy.skin') || ''; } catch (e) {}
    applySkin(saved || 'aurora', true);
    document.addEventListener('click', function(ev){
      var b = ev.target.closest('.skin-dot[data-skin]');
      if (!b) return;
      applySkin(b.getAttribute('data-skin'));
    });
    document.addEventListener('keydown', function(ev){
      if (!ev.altKey || ev.metaKey || ev.ctrlKey) return;
      var i = ['1', '2', '3'].indexOf(ev.key);
      if (i >= 0) { ev.preventDefault(); applySkin(SKINS[i]); }
    });
  }

  // 指令台：把散落在六个页签里的高频动作收进一个入口，支持搜索 / ↑↓ / Enter。
  function initCommandDeck(){
    var mask = $('#cmdMask');
    var input = $('#cmdInput');
    var list = $('#cmdList');
    if (!mask || !input || !list) return;
    var cmds = [
      { g: '源', label: '导入阅读源', hint: 'JSON / TVBox / JS / Python', keys: 'import json 导入 书源', run: function(){ showTab('sources'); later('#btnImportToggle'); } },
      { g: '源', label: '同步全部上游', hint: '拉取源仓库索引并去重入库', keys: 'sync upstream 仓库 上游 同步', run: function(){ showTab('sources'); showLegadoPane('repo'); later('#btnSync'); } },
      { g: '源', label: '全量探活', hint: '逐条检查上游候选是否可用', keys: 'probe alive 探活 体检', run: function(){ showTab('sources'); showLegadoPane('repo'); later('#btnProbe'); } },
      { g: '源', label: '体检当前筛选', hint: '首屏 / 翻页 / 搜索 / 详情 / 正文', keys: 'check health 体检 源池', run: function(){ showTab('pool'); later('#poolCheck'); } },
      { g: '源', label: 'AI 分类当前筛选', hint: '按模型或本地规则归档', keys: 'ai classify 分类 源池', run: function(){ showTab('pool'); later('#poolAi'); } },
      { g: '源', label: '刷新源池', hint: '重新汇总全部板块', keys: 'refresh reload 刷新 源池', run: function(){ showTab('pool'); later('#poolReload'); } },
      { g: 'AI', label: '开始体检', hint: '阅读源全量体检并回写', keys: 'ai health 体检 修复', run: function(){ showTab('ai'); later('#btnAiHealth'); } },
      { g: 'AI', label: '只跑分类', hint: '不跑体检，先给源归位', keys: 'ai classify 分类', run: function(){ showTab('ai'); later('#btnAiClassify'); } },
      { g: 'AI', label: '修复翻页', hint: '对翻页失效的源试常见写法', keys: 'fix paging 翻页 修复', run: function(){ showTab('ai'); later('#btnFixPaging'); } },
      { g: 'AI', label: '批量修源', hint: '诊断真坏源并重建规则', keys: 'fix batch 批量 修源', run: function(){ showTab('ai'); later('#btnFixBatch'); } },
      { g: 'AI', label: 'AI 造源', hint: '输入站点地址，探测结构', keys: 'make create 造源 新建', run: function(){ showTab('ai'); later('#makeUrl', 'focus'); } },
      { g: '直播', label: '全部测速', hint: '重测频道线路并排序', keys: 'iptv probe speed 测速 直播', run: function(){ showTab('tv'); later('#btnTvProbe'); } },
      { g: '直播', label: '重拉直播列表', hint: '从上游重新解析频道', keys: 'iptv refresh 重拉 直播', run: function(){ showTab('tv'); later('#btnTvRefresh'); } },
      { g: '直播', label: '添加直播源', hint: 'm3u / txt 播放列表', keys: 'iptv add 添加 直播源', run: function(){ showTab('tv'); later('#btnTvToggle'); } },
      { g: '影视', label: '猫源全部探活', hint: 'CatVod 源批量检查', keys: 'catvod probe 猫源 探活 影视', run: function(){ showTab('tvbox'); later('#btnCatProbe'); } },
      { g: '影视', label: '导入影视源', hint: '猫源 / 影视站配置', keys: 'cinema import 影视 导入', run: function(){ showTab('tvbox'); later('#btnImportToggle2'); } },
      { g: '系统', label: '扫描新项目', hint: '登记 apps/local 下的 Node 项目', keys: 'scan project 扫描 模块', run: function(){ showTab('modules'); later('#btnModScan'); } },
      { g: '系统', label: '全部启动模块', hint: '启动所有已登记模块', keys: 'start all 启动 模块', run: function(){ showTab('modules'); later('#btnModStartAll'); } },
      { g: '系统', label: '查看接口清单', hint: 'T4 / CMS / 模块出口', keys: 'api route 接口 出口', run: function(){ showTab('api'); } },
      { g: '系统', label: '查看自动化', hint: '定时体检与恢复作业', keys: 'auto cron 自动化 定时', run: function(){ showTab('auto'); } },
      { g: '外观', label: '极光主题', hint: '冷青 + 电紫，默认', keys: 'theme aurora 极光 主题', run: function(){ applySkin('aurora'); } },
      { g: '外观', label: '黑金主题', hint: '炭黑 + 香槟金', keys: 'theme obsidian gold 黑金 主题', run: function(){ applySkin('obsidian'); } },
      { g: '外观', label: '霓虹主题', hint: '深黑 + 酸绿 / 电蓝', keys: 'theme neon 霓虹 主题', run: function(){ applySkin('neon'); } }
    ];
    var active = 0;
    var filtered = cmds.slice(0);

    function later(sel, mode){
      setTimeout(function(){
        var n = document.querySelector(sel);
        if (!n) return;
        if (mode === 'focus') n.focus();
        else n.click();
      }, 80);
    }
    function render(){
      var q = input.value.trim().toLowerCase();
      filtered = cmds.filter(function(c){
        return !q || (c.label + ' ' + c.hint + ' ' + c.keys + ' ' + c.g).toLowerCase().indexOf(q) >= 0;
      });
      if (!filtered.length) {
        list.replaceChildren(el('div', { class: 'cmd-empty', text: '没有匹配的指令。换个词：导入 / 体检 / 测速 / 重启。' }));
        active = 0;
        return;
      }
      if (active >= filtered.length) active = filtered.length - 1;
      if (active < 0) active = 0;
      list.replaceChildren();
      var lastGroup = '';
      filtered.forEach(function(c, i){
        if (c.g !== lastGroup) {
          lastGroup = c.g;
          list.append(el('div', { class: 'cmd-group-label', text: c.g }));
        }
        var row = el('button', {
          type: 'button',
          class: 'cmd-item' + (i === active ? ' on' : ''),
          'data-i': i
        }, [
          el('span', { class: 'cmd-item-main' }, [el('b', { text: c.label }), el('em', { text: c.hint })]),
          el('kbd', { text: c.run ? '↵' : '' })
        ]);
        row.addEventListener('click', function(){ run(i); });
        list.append(row);
      });
    }
    function open(){
      mask.hidden = false;
      document.body.classList.add('cmd-open');
      active = 0;
      input.value = '';
      render();
      setTimeout(function(){ input.focus(); }, 30);
    }
    function close(){
      mask.hidden = true;
      document.body.classList.remove('cmd-open');
    }
    function run(i){
      var c = filtered[i];
      if (!c) return;
      close();
      try { c.run(); } catch (e) { toast('指令执行失败：' + (e.message || e), true); }
    }
    function move(d){
      if (!filtered.length) return;
      active = (active + d + filtered.length) % filtered.length;
      render();
      var on = list.querySelector('.cmd-item.on');
      if (on) on.scrollIntoView({ block: 'nearest' });
    }
    $('#cmdOpen') && $('#cmdOpen').addEventListener('click', open);
    $('#cmdOpenMobile') && $('#cmdOpenMobile').addEventListener('click', open);
    $('#cmdClose') && $('#cmdClose').addEventListener('click', close);
    mask.addEventListener('click', function(ev){ if (ev.target === mask) close(); });
    input.addEventListener('input', function(){ active = 0; render(); });
    input.addEventListener('keydown', function(ev){
      if (ev.key === 'ArrowDown') { ev.preventDefault(); move(1); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); move(-1); }
      else if (ev.key === 'Enter') { ev.preventDefault(); run(active); }
      else if (ev.key === 'Escape') { ev.preventDefault(); close(); }
    });
    document.addEventListener('keydown', function(ev){
      var key = String(ev.key).toLowerCase();
      var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName) || ev.target.isContentEditable;
      if (((ev.metaKey || ev.ctrlKey) && key === 'k') || ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && key === 'k') || (!typing && key === '/')) {
        ev.preventDefault();
        if (mask.hidden) open(); else close();
      } else if (ev.key === 'Escape' && !mask.hidden) {
        close();
      }
    }, true);
  }

  // 移动端筛选默认收起：首屏先给表格，需要时再展开板块/类型
  function initMobileFilterDeck(){
    var b = $('#poolFilterToggle');
    var d = $('#poolFilterDeck');
    if (!b || !d) return;
    function sync(){
      var open = document.body.classList.contains('filters-open');
      b.setAttribute('aria-expanded', open ? 'true' : 'false');
      b.textContent = open ? '收起筛选' : '筛选';
    }
    b.addEventListener('click', function(){
      document.body.classList.toggle('filters-open');
      sync();
    });
    sync();
  }

  initSkins();
  initLiquidPointer();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function(){ initCommandDeck(); initMobileFilterDeck(); });
    document.addEventListener('DOMContentLoaded', initCommandDeck);
  } else {
    initCommandDeck();
    initMobileFilterDeck();
  }
