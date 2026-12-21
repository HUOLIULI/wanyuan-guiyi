  // ---------------- 接口页：壳子地址 + 模块入口 ----------------
  // 页面只保留两类东西：
  //   壳子接入 → 填进客户端的那一份地址（同一地址不再按壳子重复列）
  //   模块入口 → 模块自己的前端/接口；模块产出的源统一进主 T4，不再逐条贴 t4.json
  //
  // 地址不再由前端拼：/api/v1/shells 返回服务端当前 base、已带 token 的地址和
  // 真实导出条数。前端只负责显示，换端口/反代/口令都不会再写死。
  (function bindApiLinks(){
    var shellHost = $('#shellLinks');
    var modHost = $('#moduleLinks');
    if (!shellHost && !modHost) return;

    var siteStat = $('#apiSiteCount');
    var settleTries = 0;
    var siteStatWrap = $('#apiSiteStat');
    var modStat = $('#apiModuleCount');

    function currentPort(){
      return location.port || (location.protocol === 'https:' ? '443' : '80');
    }

    /** 所有端口展示只改这一处：返回当前真实端口，不猜 7788。 */
    function applyPort(port){
      var value = String(port || currentPort());
      ['#railPort', '#apiPortKicker', '#apiPortStat', '#apiPortCore', '#apiPortNote'].forEach(function(sel){
        var node = $(sel);
        if (node) node.textContent = value;
      });
    }

    /** 壳子地址卡：标签 + 名称 + 用途 + 一条可复制地址。 */
    function routeCard(item){
      var copy = copyBtn(item.url || '', '复制', 'mini');
      copy.setAttribute('aria-label', '复制「' + item.title + '」地址');
      var meta = item.badge || (item.count !== undefined ? item.count + ' 源' : '');
      if (item.status === 'locked') meta = '未开启';
      var head = el('div', { class: 'api-card-head' }, [
        el('span', { class: 'api-tag mono', text: item.tag }),
        el('div', { class: 'api-card-title' }, [
          el('b', { text: item.title }),
          meta ? el('span', { class: 'api-badge', text: meta }) : null
        ]),
        copy
      ]);
      var card = el('article', {
        class: 'api-card' + (item.primary ? ' primary' : '') + (item.status === 'locked' ? ' locked' : '')
      }, [
        head,
        el('p', { class: 'api-use', text: item.use }),
        el('div', { class: 'api-url' }, [
          el('code', { class: 'mono', text: item.url || '', title: item.url || '' })
        ])
      ]);
      if (item.alt) {
        card.append(el('div', { class: 'api-alt' }, [
          el('span', { text: '备用' }),
          el('a', { href: item.alt.url, target: '_blank', rel: 'noopener', text: item.alt.label })
        ]));
      }
      return card;
    }

    function fallbackRows(){
      // 兜底只留主 T4：正常路径由 /api/v1/shells 统一算地址与条数。
      // 以前这里硬编码了 8 张卡，接口一变就和真实出口对不上，等于又养了一份真相。
      return [
        { tag: 'T4', title: 'T4 主配置', badge: '推荐', primary: true,
          use: 'DSPlayer 直接填这一条；地址读取失败时先用它确认服务可达',
          url: absUrl('/t4.json') }
      ];
    }

    function renderShells(info, fallbackSites, fallbackTotal){
      if (!shellHost) return;
      var items = (info && info.items && info.items.length) ? info.items : fallbackRows();
      shellHost.replaceChildren();
      items.forEach(function(r){ shellHost.append(routeCard(r)); });

      var counts = (info && info.counts) || {};
      var sent = Number.isFinite(Number(counts.t4)) ? Number(counts.t4) : (fallbackSites || 0);
      var total = Number.isFinite(Number(counts.total)) ? Number(counts.total) : (fallbackTotal || sent);
      var registry = Number.isFinite(Number(counts.registry)) ? Number(counts.registry) : total;
      // 分母跟源池“T4 出源”一致：纯净注册源；直播/猫源/圣人不进普通 T4，不能混进分母。
      var t4Total = Number.isFinite(Number(counts.pure)) ? Number(counts.pure) : registry;
      if (siteStat) siteStat.textContent = sent + ' / ' + t4Total;
      if (siteStatWrap) {
        var extra = [];
        if (counts.liveSources) extra.push('直播 ' + counts.liveSources);
        if (counts.catHosts) extra.push('猫源 ' + counts.catHosts);
        siteStatWrap.title = 'T4 已发 ' + sent + ' 条；纯净源 ' + t4Total + ' 条；全池 ' + total + ' 条' +
          (registry !== total ? '（注册表 ' + registry + (extra.length ? ' + ' + extra.join(' + ') : '') + '）' : '') +
          (counts.untrusted !== undefined ? '；注册表未测/失败/停用 ' + counts.untrusted + ' 条' : '') +
          (counts.adult !== undefined ? '；圣人源 ' + counts.adult + ' 条（默认不出）' : '');
      }
      if (info && info.port) applyPort(info.port);
    }

    applyPort();

    // ---- 模块入口：一个模块只给一个入口 ----
    function flat(list){
      var out = [];
      (list || []).forEach(function(m){
        out.push(m);
        if (m.children) out = out.concat(flat(m.children));
      });
      return out;
    }

    var shortNames = { jdd: '聚多多', music: '曲库', musicbox: '多平台音乐', 'music-front': '音乐前端', danmu: '弹幕' };
    var moduleUse = {
      jdd: '短剧 / 漫画 / 听书 / 音乐',
      danmu: 'DSPlayer / dandanplay 弹幕接口',
      music: '曲库后端；统一从万源音乐前端搜索与换源',
      musicbox: '多平台音源后端；统一从万源音乐前端搜索与换源',
      'music-front': '统一音乐 / MV 入口；多平台音源与曲库后端已接入'
    };

    function primaryPath(m){
      // 音乐后端不暴露 LX / musicbox 原版页面：入口统一回万源前端。
      if (m.id === 'music' || m.id === 'musicbox' || m.id === 'music-front') return '/app/#music';
      if (m.webEntry) return m.webEntry;
      var outlets = (m.outlets || []).filter(function(o){ return o.path && String(o.path).indexOf('/t4') !== 0; });
      return outlets.length ? outlets[0].path : ('/m/' + m.id + '/');
    }

    function enableBtn(m){
      var b = el('button', { class: 'btn sm', text: '启用' });
      b.addEventListener('click', function(){
        b.disabled = true; b.textContent = '启用中';
        api('/api/v1/modules/' + encodeURIComponent(m.id) + '/enable', { method: 'POST', body: {} })
          .then(function(){ toast('已启用 ' + m.name); b.textContent = '已启用'; setTimeout(load, 1200); })
          .catch(function(e){ b.disabled = false; b.textContent = '启用'; toast('启用失败：' + (e.message || ''), true); });
      });
      return b;
    }

    function moduleCard(m){
      var live = isLive(m);
      var path = primaryPath(m);
      var url = absUrl(path);
      var state = live ? '在线' : (m.status === 'starting' ? '启动中' : '未启用');
      var desc = live
        ? (moduleUse[m.id] || (m.webEntry ? '项目自带前端' : '接口索引（这个项目没有网页）'))
        : (m.status === 'starting' ? '模块正在启动，地址稍后可用' : '模块没在跑，启用后地址可用');
      var head = el('div', { class: 'api-mod-head' }, [
        el('span', { class: 'api-led' }),
        el('div', { class: 'api-mod-title' }, [
          el('b', { text: shortNames[m.id] || m.name }),
          el('span', { class: 'mono', text: m.id === 'music-front' ? 'web' : m.id })
        ]),
        el('span', { class: 'api-state mono', text: state })
      ]);
      var kids = [head, el('p', { class: 'api-mod-desc', text: desc })];
      if (live) {
        var copy = copyBtn(url, '复制', 'mini');
        copy.setAttribute('aria-label', '复制「' + (shortNames[m.id] || m.name) + '」完整入口地址');
        kids.push(el('div', { class: 'api-mod-url' }, [
          el('code', { class: 'mono', text: path, title: url }),
          copy
        ]));
      }
      var foot = [];
      if (m.sourceCount) foot.push(el('span', { class: 'api-chip', text: m.sourceCount + ' 源' }));
      foot.push(el('span', { class: 'api-spacer' }));
      if (live) {
        foot.push(el('a', { class: 'btn mini', href: url, target: '_blank', rel: 'noopener', text: (m.id === 'music' || m.id === 'musicbox' || m.id === 'music-front') ? '打开音乐' : '打开' }));
      } else if (m.installed) {
        foot.push(enableBtn(m));
      }
      kids.push(el('div', { class: 'api-mod-foot' }, foot));
      return el('article', { class: 'api-mod' + (live ? ' on' : ' off') }, kids);
    }

    function load(){
      Promise.all([
        api('/api/v1/modules').catch(function(){ return { modules: [] }; }),
        api('/api/v1/shells').catch(function(){ return null; }),
        fetch(withToken('/t4.json')).then(function(r){ return r.json(); }).catch(function(){ return { sites: [] }; })
      ]).then(function(res){
        var modules = res[0] || {};
        var shells = res[1];
        var t4 = res[2] || {};
        var all = flat(modules.modules || []);
        var sites = (t4 && t4.sites) || [];
        var summary = modules.summary || {};
        var sourceTotal = (summary.channels && summary.channels.total) || sites.length;

        renderShells(shells, sites.length, sourceTotal);
        // 子服务还在并行起：后端会先返回 settling=true，过一会儿再拉一次，
        // 避免页面把「318/438」当成最终口径。
        if (shells && shells.settling && settleTries < 6) {
          settleTries += 1;
          setTimeout(load, 1600);
        }

        // 圣人模块是出口闸门，入口在壳子区的「圣人配置」，这里不重复
        var musicMods = all.filter(function(m){
          return m.kind === 'service' && (m.id === 'music' || m.id === 'musicbox');
        });
        var mergeMusic = musicMods.some(isLive);
        var mods = all.filter(function(m){
          return (m.kind === 'service' || m.kind === 'binary') && m.id !== 'adult'
            && !(mergeMusic && (m.id === 'music' || m.id === 'musicbox'));
        });
        // 曲库 + 多平台音乐是同一件事的两个后端：接入页只留一张「音乐前端」卡，
        // 不再并排两张都指向 /app/#music 的重复入口。后端状态仍在「系统 / 模块」里管。
        if (mergeMusic) {
          mods.unshift({
            id: 'music-front', name: '音乐前端', kind: 'service', status: 'running',
            sourceCount: musicMods.reduce(function(n, m){ return n + (m.sourceCount || 0); }, 0)
          });
        }
        if (modStat) modStat.textContent = mods.length;
        if (!modHost) return;
        modHost.replaceChildren();
        if (!mods.length) {
          modHost.append(el('p', { class: 'muted', text: '还没有可用的增强模块' }));
          return;
        }
        mods.forEach(function(m){ modHost.append(moduleCard(m)); });
      }).catch(function(e){
        if (modHost) modHost.replaceChildren(el('p', { class: 'muted', text: '读取模块失败：' + (e.message || '') }));
      });
    }
    load();
  })();
