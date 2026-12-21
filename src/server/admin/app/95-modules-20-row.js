  function modRow(m){
    var actions = el('div', { class: 'modacts' });
    var more = [];
    // supported === false 是主服务按 requireArch 算出来的硬结论，不是某次启动失败：
    // 这种模块不给「启用」按钮，避免用户点了只收获一句 unsupported。
    var notSupported = m.supported === false || m.status === 'unsupported';
    if (m.installed && !m.system) {
      var st = m.status;
      if (notSupported) {
        actions.append(el('span', { class: 'tag', text: '仅 ' + ((m.requireArch || []).join('/') || '指定架构'), title: m.supportReason || '' }));
      } else {
        actions.append(el('button', {
          class: 'btn mini',
          text: st === 'starting' ? '启动中' : (isLive(m) ? '停用' : '启用'),
          disabled: st === 'starting' ? 'disabled' : null,
          onclick: function(){ modToggle(m); }
        }));
      }
    }
    if ((m.kind === 'service' || m.kind === 'binary') && m.installed && isLive(m)) {
      if (m.id === 'hongguo') {
        actions.append(el('button', {
          class: 'btn mini primary',
          text: '抖音登录',
          title: '扫码后自动把 Cookie 写进短剧网关，T4 客户端即可搜索抖音短剧',
          onclick: function(){ openDouyinLogin(); }
        }));
      }
      // 有 webEntry 的项目（聚多多 / 曲库 / 短剧网关）直接打开它自己的网页；
      // 音乐两个模块只作为后端 provider，按钮统一回万源音乐前端，不再弹原版页面。
      var entry = m.webEntry || '';
      if (m.id === 'music' || m.id === 'musicbox') entry = '/app/#music';
      actions.append(el('a', {
        class: 'btn mini',
        href: withToken(entry || ('/m/' + m.id + '/')),
        target: '_blank',
        rel: 'noopener',
        text: (m.id === 'music' || m.id === 'musicbox') ? '打开音乐' : (entry ? '打开' : '接口'),
        title: (m.id === 'music' || m.id === 'musicbox') ? '打开万源音乐前端' : (entry ? '打开模块页面' : (m.infoRoot ? '这个服务没有网页界面，按钮打开的是接口索引' : '打开模块页面'))
      }));
    }
    if (m.installed && m.upstream && m.upstream.status === 'behind' && m.upstream.kind === 'code') {
      actions.append(el('button', { class: 'btn mini up-apply', text: '更新',
        title: '只替换本地没改过的文件，冲突文件原样保留',
        onclick: function(){ modUpstreamUpdate(m, this); } }));
    }

    if (m.installed && m.upstream && m.upstream.configured) {
      if (m.upstream.mirror && m.upstream.status !== 'behind') {
        more.push(el('button', { class: 'btn mini', text: '同步源库',
          title: '用上游覆盖源库；本地手改不会保留，失败自动回滚',
          onclick: function(){ modUpstreamUpdate(m, this); } }));
      }
      more.push(el('button', { class: 'btn mini', text: '检查上游',
        title: '检查 GitHub 上有没有新提交；第一次检查会以当前上游为基线，不覆盖本地文件',
        onclick: function(){ modUpstreamCheck(m, this); } }));
    }
    if (m.packs && m.packs.length) {
      more.push(el('button', { class: 'btn mini', text: '导入源包', onclick: function(){ modImportPack(m); } }));
    }
    // 子服务的 logs 由内核统一实现，不依赖各项目在清单里声明；声明了的（圣人/插件）也照旧给。
    if (m.installed && m.sourceExport && isLive(m)) {
      more.push(el('button', { class: 'btn mini', text: '重并入', title: '重新拉取这个子服务的源清单，新增的进来、删掉的摘掉',
        onclick: function(){ modResync(m, this); } }));
    }
    if (m.installed && (m.kind === 'service' || (m.actions || []).indexOf('logs') >= 0)) {
      more.push(el('button', { class: 'btn mini', text: m._logsOpen ? '收起日志' : '日志',
        onclick: function(){ modLogs(m, this); } }));
    }
    if (m.installed && !m.system) {
      more.push(el('button', { class: 'btn mini danger', text: '卸载', onclick: function(){ modUninstall(m); } }));
    }
    var menu = modActionMenu(more);
    if (menu) actions.append(menu);

    var lead = el('div', { class: 'modlead' }, [
      el('button', { class: 'modname', onclick: function(){
        modState.open[m.id] = !modState.open[m.id];
        renderModules();
      } }, [
        el('span', { class: 'caret' + (modState.open[m.id] ? ' open' : ''), text: '›' }),
        el('b', { text: m.name }),
        el('span', { class: 'mono muted', text: m.id })
      ]),
      modBadge(m.status),
      m.channel === 'adult' ? el('span', { class: 'tag', text: '圣人' }) : null
    ]);
    var head = el('div', { class: 'modhead' }, [lead, actions]);

    var meta = [];
    // 子服务只在回环上随机取端口，对外统一走 7788：卡片上只给路径，不给数字。
    if (m.service) meta.push('入口 /m/' + m.id);
    if (m.sourceCount) {
      var sc = m.sourceChannels || {};
      meta.push('源 ' + m.sourceCount + ' 条' + (m.sourceExport ? '（纯净 ' + (sc.pure || 0) + ' · 圣人 ' + (sc.adult || 0) + '）' : ''));
    }
    // 平台不兼容的模块先说清楚，省得当成故障排查
    if (m.supported === false) meta.push(m.supportReason || '本机架构不支持，请放到 arm64 设备运行');
    if (m.upstream && m.upstream.configured) {
      var upStatus = m.upstream.status === 'behind' ? '有新提交' : (m.upstream.status === 'modified' ? '本地改动 ' + m.upstream.localDiff + ' 个' : '已绑定');
      meta.push('上游 ' + (m.upstream.label || '') + ' · ' + upStatus);
    }
    if (m.error) meta.push(m.error);
    var sub = el('div', { class: 'modmeta muted', text: meta.join(' · '), title: meta.join('\n') });

    var kids = [head, sub];
    if (modState.open[m.id]) {
      kids.push(el('p', { class: 'hint', text: m.desc || '' }));
      if (m.upstream && m.upstream.configured) {
        var u = m.upstream;
        var tone = u.status === 'behind' ? 'warn' : (u.status === 'error' ? 'danger' : '');
        var tagText = u.status === 'behind' ? '有新提交' : (u.status === 'error' ? '检查失败' : (u.status === 'modified' ? '本地改动' : '已绑定'));
        var up = el('div', { class: 'modupstream' }, [
          el('div', { class: 'modupmain' }, [
            el('span', { class: 'tag ' + tone, text: tagText }),
            el('a', { href: u.webUrl, target: '_blank', rel: 'noopener', text: u.label || u.url }),
            el('span', { class: 'mono muted', text: u.branch + (u.subdir ? ' · ' + u.subdir : '') })
          ]),
          el('div', { class: 'moduphint muted', text: upstreamText(u) })
        ]);
        if (u.conflictCount) {
          var names = (u.conflicts || []).slice(0, 3).map(function(c){ return c.path; }).join('、');
          up.append(el('div', { class: 'modupwarn', text: '本地改动保留 ' + u.conflictCount + ' 个' + (names ? '：' + names : '') }));
        }
        if (u.needsInstall) up.append(el('div', { class: 'modupwarn', text: 'package.json 已更新，依赖可能需要重装' }));
        var auto = el('input', { type: 'checkbox', onchange: function(){ modUpstreamAuto(m, this.checked); } });
        auto.checked = Boolean(u.autoApply);
        up.append(el('label', { class: 'modupauto' }, [auto, el('span', { text: u.mirror ? '自动更新（源库覆盖）' : '自动更新（仅无冲突时）' })]));
        kids.push(up);
      }
      if ((m.requires || []).length) kids.push(el('p', { class: 'hint', text: '依赖：' + m.requires.join(', ') }));
      if ((m.packs || []).length) {
        var list = el('div', { class: 'packlist' });
        m.packs.forEach(function(p){
          var imp = p.imported || 0;
          var btn = el('button', { class: 'btn mini', text: imp ? '再导一次' : '导入', title: p.path || '',
            onclick: function(){ busy(btn, true); modImportOne(m, p).finally(function(){ busy(btn, false); }); } });
          // 包名和分类名撞车时不重复写一遍（「听书」包里再标一个「听书 · 电台」纯属噪音）
          var catShort = String(p.categoryLabel || '').split(' · ')[0];
          var showCat = p.category && catShort && catShort !== String(p.label || '').split(' · ')[0];
          list.append(el('div', { class: 'packrow' }, [
            el('div', { class: 'packname' }, [
              el('b', { text: p.label || p.id }),
              showCat ? el('span', { class: 'tag', text: p.categoryLabel }) : null,
              p.channel === 'adult' ? el('span', { class: 'tag danger', text: '圣人' }) : null,
              p.auto ? el('span', { class: 'tag', text: '自动' }) : null
            ]),
            el('div', { class: 'packmeta', text: imp ? '已导入 ' + imp + ' 条' : '未导入' }),
            btn
          ]));
        });
        kids.push(list);
      }
      if (m._logsOpen) {
        var lines = (m._logs || []).slice(-120).join('\n');
        kids.push(el('pre', { class: 'modlogs', text: lines || '（还没有日志）' }));
      }
      if (m.actions && m.actions.length) {
        kids.push(el('p', { class: 'hint', text: '动作：' + m.actions.join(' / ') }));
      }
    }
    return el('div', { class: 'modrow' + (m.status === 'error' ? ' err' : '') }, kids);
  }
