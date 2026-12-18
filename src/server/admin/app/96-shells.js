  // ---------------- 接口页：壳子地址 + 模块入口 ----------------
  // 页面只保留两类东西：
  //   壳子接入 → 填进客户端的那一份地址（同一地址不再按壳子重复列）
  //   模块入口 → 模块自己的前端/接口；模块产出的源统一进主 T4，不再逐条贴 t4.json
  (function bindApiLinks(){
    var shellHost = $('#shellLinks');
    var modHost = $('#moduleLinks');
    if (!shellHost && !modHost) return;

    var siteStat = $('#apiSiteCount');
    var modStat = $('#apiModuleCount');

    /** 壳子地址卡：标签 + 名称 + 用途 + 一条可复制地址。 */
    function routeCard(item){
      var copy = copyBtn(item.url, '复制', 'mini');
      copy.setAttribute('aria-label', '复制「' + item.title + '」地址');
      var head = el('div', { class: 'api-card-head' }, [
        el('span', { class: 'api-tag mono', text: item.tag }),
        el('div', { class: 'api-card-title' }, [
          el('b', { text: item.title }),
          item.badge ? el('span', { class: 'api-badge', text: item.badge }) : null
        ]),
        copy
      ]);
      var card = el('article', { class: 'api-card' + (item.primary ? ' primary' : '') }, [
        head,
        el('p', { class: 'api-use', text: item.use }),
        el('div', { class: 'api-url' }, [
          el('code', { class: 'mono', text: item.url, title: item.url })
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

    // ---- 壳子接入：核心地址只出现一次 ----
    if (shellHost) {
      var rows = [
        { tag: 'T4', title: 'T4 主配置', badge: '推荐', primary: true,
          use: 'DSPlayer · TVBox · 影视仓 · 猫影视', url: absUrl('/t4.json') },
        { tag: 'T4+', title: '圣人配置', use: '需启用圣人模块；纯净壳不要填', url: absUrl('/t4-adult.json') },
        { tag: 'CMS', title: 'CMS 兼容入口', use: '任意 CMS 播放器 / 采集站', url: absUrl('/api.php/provide/vod') },
        { tag: 'LIVE', title: '直播频道表', use: 'DIYP · Kodi · PotPlayer',
          url: absUrl('/tv/all.m3u'), alt: { label: 'all.txt', url: absUrl('/tv/all.txt') } },
        { tag: 'WEB', title: '统一网页前端', use: '阅读 / 影视 / 音乐，浏览器直接看', url: absUrl('/app/') },
        { tag: 'VOD', title: 'DSPlayer 电视源包', use: '装进「源管理 → 电视源」', url: absUrl('/tv/plugin.json') }
      ];
      shellHost.replaceChildren();
      rows.forEach(function(r){ shellHost.append(routeCard(r)); });
    }

    // ---- 模块入口：一个模块只给一个入口 ----
    if (!modHost) return;

    function flat(list){
      var out = [];
      (list || []).forEach(function(m){
        out.push(m);
        if (m.children) out = out.concat(flat(m.children));
      });
      return out;
    }

    var shortNames = { jdd: '聚多多', hghubx: '影视源', music: 'LX 音乐', danmu: '弹幕' };
    var moduleUse = {
      jdd: '短剧 / 漫画 / 听书 / 音乐',
      hghubx: '影视源状态页 / CMS / 自检',
      danmu: 'DSPlayer / dandanplay 弹幕接口',
      music: '网页版 / LX 同步共用；账号 wanyuan / wanyuan'
    };

    function primaryPath(m){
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
          el('span', { class: 'mono', text: m.id })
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
        foot.push(el('a', { class: 'btn mini', href: url, target: '_blank', rel: 'noopener', text: '打开' }));
      } else if (m.installed) {
        foot.push(enableBtn(m));
      }
      kids.push(el('div', { class: 'api-mod-foot' }, foot));
      return el('article', { class: 'api-mod' + (live ? ' on' : ' off') }, kids);
    }

    function load(){
      Promise.all([
        api('/api/v1/modules').catch(function(){ return { modules: [] }; }),
        fetch(withToken('/t4.json')).then(function(r){ return r.json(); }).catch(function(){ return { sites: [] }; })
      ]).then(function(res){
        var all = flat((res[0] && res[0].modules) || []);
        var sites = (res[1] && res[1].sites) || [];
        var summary = (res[0] && res[0].summary) || {};
        var sourceTotal = (summary.channels && summary.channels.total) || sites.length;
        // 圣人模块是出口闸门，入口在壳子区的「圣人配置」，这里不重复
        var mods = all.filter(function(m){
          return (m.kind === 'service' || m.kind === 'binary') && m.id !== 'adult';
        });
        if (siteStat) siteStat.textContent = sourceTotal;
        if (modStat) modStat.textContent = mods.length;

        modHost.replaceChildren();
        if (!mods.length) {
          modHost.append(el('p', { class: 'muted', text: '还没有可用的增强模块' }));
          return;
        }
        mods.forEach(function(m){ modHost.append(moduleCard(m)); });
      }).catch(function(e){
        modHost.replaceChildren(el('p', { class: 'muted', text: '读取模块失败：' + (e.message || '') }));
      });
    }
    load();
  })();
