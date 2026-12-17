  // ---------------- 接口页：壳子地址 + 模块控制台 ----------------
  // 分工说清楚，免得同一条地址在两块地方各出现一次：
  //   壳子导入地址 → 要填进壳子的东西（T4 配置、电视源包、弹幕、CMS、LX 客户端、m3u）
  //   模块控制台   → 模块自己的前端地址 + 它产出的 T4 单源（壳子表里没有的）
  (function bindApiLinks(){
    var shellHost = $('#shellLinks');
    var modHost = $('#moduleLinks');
    if (!shellHost && !modHost) return;

    /** 一行「名字 / 说明 / 地址 / 复制」，两个区块共用，样式也一致。 */
    function linkRow(title, sub, url, extra){
      return el('div', { class: 'shellrow' }, [
        el('div', { class: 'shellname' }, [ el('b', { text: title }), el('span', { class: 'muted', text: sub }) ]),
        url ? el('code', { class: 'mono shellurl', text: url }) : null,
        url ? copyBtn(url, '复制', 'sm') : null,
        extra || null
      ]);
    }

    // ---- 壳子导入地址 ----
    var shellUrls = [];
    if (shellHost) {
      var rows = [
        { shell: '网页前端', use: '阅读 / 影视 / 音乐（浏览器直接看）', url: absUrl('/app/') },
        { shell: 'DSPlayer（推荐）', use: 'T4 原生配置（纯净）', url: absUrl('/t4.json') },
        { shell: 'TVBox / 影视仓 / 猫影视', use: '配置地址（纯净）', url: absUrl('/t4.json') },
        { shell: 'TVBox / 影视仓 / DSPlayer', use: '配置地址（圣人，需开圣人模块）', url: absUrl('/t4-adult.json') },
        { shell: 'DSPlayer', use: '电视源包（源管理 → 电视源）', url: absUrl('/tv/plugin.json') },
        { shell: 'DSPlayer / dandanplay 壳', use: '弹幕接口（独立地址）', url: absUrl('/danmu') },
        { shell: '任意 CMS 播放器', use: 'CMS 兼容接口', url: absUrl('/api.php/provide/vod') },
        { shell: 'LX Music 客户端', use: '同步服务地址（账号 wanyuan / wanyuan）', url: absUrl('/m/music') },
        { shell: 'DIYP / Kodi', use: '直播源 m3u', url: absUrl('/tv/all.m3u') }
      ];
      shellUrls = rows.map(function(r){ return r.url; });
      shellHost.replaceChildren();
      var table = el('div', { class: 'shellrows' });
      rows.forEach(function(r){ table.append(linkRow(r.shell, r.use, r.url)); });
      shellHost.append(table);
    }

    // ---- 模块控制台 / 产出的 T4 单源 ----
    if (!modHost) return;

    function flat(list){
      var out = [];
      (list || []).forEach(function(m){
        out.push(m);
        if (m.children) out = out.concat(flat(m.children));
      });
      return out;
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

    function load(){
      Promise.all([
        api('/api/v1/modules').catch(function(){ return { modules: [] }; }),
        fetch(withToken('/t4.json')).then(function(r){ return r.json(); }).catch(function(){ return { sites: [] }; })
      ]).then(function(res){
        var mods = flat((res[0] && res[0].modules) || []);
        var sites = (res[1] && res[1].sites) || [];
        var box = el('div', { class: 'shellrows' });
        var shown = 0;

        mods.forEach(function(m){
          if (m.kind !== 'service' && m.kind !== 'binary') return;
          var live = isLive(m);
          var mine = sites.filter(function(s){ return String(s.wanyuanId || '').indexOf(m.id + '-') === 0; });
          // manifest.outlets 是模块自己声明的对外地址；壳子表里已经有的不再重复贴一遍
          var outlets = (m.outlets || []).map(function(o){ return { label: o.label || o.path, desc: o.desc || '', url: absUrl(o.path) }; });
          // 模块自带网页时优先给它自己的入口（聚多多是 /__jdd/shell，不是一个只列源的索引页）
          var front = absUrl(m.webEntry || ('/m/' + m.id + '/'));
          var fresh = outlets.filter(function(o){ return shellUrls.indexOf(o.url) < 0 && o.url.replace(/\/$/, '') !== front.replace(/\/$/, ''); });
          var hidden = outlets.length - fresh.length;

          box.append(linkRow(
            m.name,
            live ? ((m.webEntry ? '前端控制地址' : '接口索引（这个项目没有网页）') + (hidden ? ' · 同类地址已合并' : '')) : '模块没在跑，点「启用」后地址就通',
            live ? front : '', live ? null : enableBtn(m)
          ));
          shown += 1;

          mine.forEach(function(s){
            box.append(linkRow('　↳ ' + s.name, '壳子接入：T4 单源（key ' + s.key + '）', absUrl('/t4/' + s.key)));
            shown += 1;
          });
          fresh.forEach(function(o){
            box.append(linkRow('　↳ ' + o.label, '壳子接入：' + o.desc, o.url));
            shown += 1;
          });
          if (m.sourceCount && !mine.length) { box.append(linkRow('　↳ 源', '已并入 T4 源管理：' + m.sourceCount + ' 条', absUrl('/t4.json'))); shown += 1; }
        });

        modHost.replaceChildren();
        if (!shown) { modHost.append(el('p', { class: 'muted', text: '还没有可用的增强模块' })); return; }
        // 手写那张图的文字版：总服务一个口，往下三条腿，谁产出什么写明白
        modHost.append(el('p', { class: 'hint' }, [
          el('b', { text: '总服务 7788' }),
          el('span', { text: ' → T4（' + sites.length + ' 个源，分纯净 / 圣人两组，给 Legado、TVBox）· IPTV · 模块（只产出，不单独开端口）' })
        ]));
        modHost.append(box);
      }).catch(function(e){
        modHost.replaceChildren(el('p', { class: 'muted', text: '读取模块失败：' + (e.message || '') }));
      });
    }
    load();
  })();
