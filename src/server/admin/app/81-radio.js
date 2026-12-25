  // ---------------- 电台 / 广播（V32 #14） ----------------
  // 独立分片：不依赖 IPTV 的 DOM 与状态。动态节点不写静态 id，
  // 一律用闭包 ui 对象 + class 选择器，避免 check-ui 误判「引用不存在的 id」。
  (function () {
    var RDO_PAGE_SIZE = 50;
    var rdo = {
      built: false,
      loaded: false,
      sources: [],
      stats: null,
      channels: [],
      groups: [],
      total: 0,
      page: 1,
      pages: 1,
      q: '',
      group: '',
      status: '',
      probing: false,
      pollTimer: 0
    };
    var ui = {};

    var REASON_TEXT = {
      manual: '手动停用',
      patrol: '连续探测失败自动停用',
      probe: '探活确认不可达而停用',
      quarantine: '隔离停用',
      prune: '清理停用',
      merged: '合并停用',
      legacy: '历史数据停用'
    };

    function rdoReasonText(ch) {
      if (ch.enabled !== false) return '';
      var label = REASON_TEXT[ch.reason] || (ch.reason ? ('停用：' + ch.reason) : '已停用');
      var extra = ch.failStreak ? '（连续失败 ' + ch.failStreak + ' 轮）' : '';
      return label + extra;
    }

    function rdoStatusBadge(ch) {
      var map = {
        ok: ['ok', '可播放'],
        failed: ['bad', '探测失败'],
        unknown: ['muted', ch.streamCount ? '未探测' : '无线路'],
        disabled: ['muted', '已停用']
      };
      var pair = map[ch.status] || map.unknown;
      return el('span', { class: 'badge ' + pair[0], text: pair[1], title: rdoReasonText(ch) });
    }

    function rdoBuild() {
      if (rdo.built) return;
      rdo.built = true;

      var nav = document.querySelector('nav');
      if (nav && !nav.querySelector('[data-tab="radio"]')) {
        var btn = el('button', { type: 'button', 'data-tab': 'radio', 'aria-label': '电台广播' });
        btn.innerHTML =
          '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
          'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/>' +
          '<circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/>' +
          '<path d="M19.1 4.9c3.9 3.9 3.9 10.3 0 14.2"/></svg>' +
          '<span>电台</span>';
        var apiBtn = nav.querySelector('[data-tab="api"]');
        if (apiBtn) apiBtn.parentNode.insertBefore(btn, apiBtn);
        else nav.appendChild(btn);
      }

      var view = el('section', { class: 'view', id: 'view-radio', 'aria-label': '电台广播' });
      var main = document.querySelector('main');
      if (main) main.appendChild(view);
      else document.body.appendChild(view);

      // ---- KPI ----
      var kpis = el('div', { class: 'cards rdo-kpis' }, [
        rdoKpi('radio-sources', '电台源', '0'),
        rdoKpi('radio-channels', '电台频道', '0'),
        rdoKpi('radio-enabled', '启用中', '0'),
        rdoKpi('radio-failed-bad', '探测失败', '0'),
        rdoKpi('radio-disabled-warn', '已停用', '0')
      ]);

      // ---- 工具栏 ----
      ui.search = el('input', {
        class: 'rdo-input rdo-grow', type: 'search', placeholder: '搜索电台名 / 分组 / 地址',
        value: rdo.q, 'aria-label': '搜索电台'
      });
      ui.groupSelect = el('select', { class: 'rdo-select', 'aria-label': '按分组筛选' }, [
        el('option', { value: '', text: '全部分组' })
      ]);
      ui.statusSelect = el('select', { class: 'rdo-select', 'aria-label': '按状态筛选' }, [
        el('option', { value: '', text: '全部状态' }),
        el('option', { value: 'ok', text: '可播放' }),
        el('option', { value: 'failed', text: '探测失败' }),
        el('option', { value: 'unknown', text: '未探测' }),
        el('option', { value: 'disabled', text: '已停用' })
      ]);
      ui.probeBtn = el('button', { class: 'btn mini rdo-probe-btn', type: 'button', text: '批量探测' });
      ui.refreshBtn = el('button', { class: 'btn mini ghost', type: 'button', text: '刷新列表' });
      var toolbar = el('div', { class: 'rdo-toolbar' }, [
        ui.search, ui.groupSelect, ui.statusSelect, ui.probeBtn, ui.refreshBtn
      ]);

      // ---- 导入 ----
      ui.importToggle = el('button', { class: 'btn mini primary', type: 'button', text: '导入电台' });
      ui.importPanel = el('div', { class: 'rdo-panel', style: 'display:none' }, [
        el('h3', { text: '导入电台' }, [
          el('span', { class: 'rdo-hint', text: '支持 M3U/M3U8（group-title、tvg-logo）、TXT（名称,地址，可含 #genre# 分组）与单条手动添加' })
        ]),
        el('div', { class: 'rdo-import-grid' }, [
          el('div', { class: 'rdo-field' }, [
            el('label', { text: '订阅地址（每行一个 http(s) 地址，可留空走文本粘贴）' }),
            ui.urlInput = el('textarea', { class: 'rdo-textarea', placeholder: 'https://example.com/radio.m3u\nhttps://example.com/list.txt' })
          ]),
          el('div', { class: 'rdo-field' }, [
            el('label', { text: '粘贴 M3U / TXT 文本（与地址二选一；单条手动添加也可以贴在这里）' }),
            ui.textInput = el('textarea', { class: 'rdo-textarea', placeholder: '#EXTM3U\n#EXTINF:-1 group-title="新闻" tvg-logo="https://…/logo.png",中央人民广播电台\nhttps://example.com/live.m3u8' })
          ])
        ]),
        el('div', { class: 'rdo-actions' }, [
          el('label', { class: 'rdo-field', style: 'flex:0 1 220px' }, [
            el('span', { text: '名称（仅单个地址时生效，可空）' }),
            ui.nameInput = el('input', { class: 'rdo-input', type: 'text', maxlength: '80', placeholder: '电台订阅名称' })
          ]),
          el('button', { class: 'btn primary', type: 'button', 'data-rdo-act': 'import-url', text: '导入地址' }),
          el('button', { class: 'btn', type: 'button', 'data-rdo-act': 'import-text', text: '导入文本' }),
          el('button', { class: 'btn ghost', type: 'button', 'data-rdo-act': 'import-manual', text: '单条添加' })
        ]),
        ui.feedback = el('div', { class: 'rdo-feedback', role: 'status' })
      ]);

      // ---- 源列表 ----
      ui.sourceList = el('div', { class: 'rdo-source-list' });
      var sourcesPanel = el('div', { class: 'rdo-panel' }, [
        el('h3', { text: '电台源' }, [
          el('span', { class: 'rdo-hint', text: '删除源会同时移除它贡献的线路；手动添加的电台在「手动添加」源下，需逐条删除' })
        ]),
        ui.sourceList
      ]);

      // ---- 频道表 ----
      ui.tableBody = el('tbody');
      var table = el('table', { class: 'rdo-table' }, [
        el('thead', {}, [el('tr', {}, [
          el('th', { text: '电台' }),
          el('th', { text: '分组' }),
          el('th', { text: '线路/协议' }),
          el('th', { text: '状态' }),
          el('th', { text: '最近探测' }),
          el('th', { text: '操作' })
        ])]),
        ui.tableBody
      ]);
      var tableWrap = el('div', { class: 'rdo-table-wrap' }, [table]);
      ui.pageInfo = el('span', { text: '' });
      ui.prevBtn = el('button', { class: 'btn mini ghost', type: 'button', 'data-rdo-act': 'prev', text: '上一页' });
      ui.nextBtn = el('button', { class: 'btn mini ghost', type: 'button', 'data-rdo-act': 'next', text: '下一页' });
      var channelsPanel = el('div', { class: 'rdo-panel' }, [
        el('h3', { text: '电台频道' }),
        tableWrap,
        el('div', { class: 'rdo-pager' }, [ui.prevBtn, ui.pageInfo, ui.nextBtn])
      ]);

      // ---- 导出地址 ----
      var m3uUrl = absUrl('/api/v1/radio/list.m3u');
      var txtUrl = absUrl('/api/v1/radio/list.txt');
      var playExample = absUrl('/api/v1/radio/play/<电台id>');
      var linksPanel = el('div', { class: 'rdo-panel' }, [
        el('h3', { text: '播放器导入地址' }, [
          el('span', { class: 'rdo-hint', text: 'M3U/TXT 可直接导入常见播放器与壳子；失败线路带 radio-status 标注，不会被自动删除' })
        ]),
        el('div', { class: 'rdo-links' }, [
          rdoLinkRow('M3U 播放列表', m3uUrl),
          rdoLinkRow('TXT 分组列表', txtUrl),
          rdoLinkRow('单台跳转（自动选优）', playExample)
        ]),
        el('p', { class: 'rdo-note', text: '说明：默认只导出启用中的电台；在地址后加 ?all=1 可包含已停用电台。?group=分组名 可只导出某一组，?sourceId=源ID 可只导出某个导入源；HLS 音频为 m3u8，普通音频/流媒体为 http(s) 直连。' })
      ]);

      ui.progressFill = el('i');
      var progress = el('div', { class: 'rdo-progress' }, [ui.progressFill]);
      ui.progressBar = progress;

      view.append(
        el('div', { class: 'rdo-wrap' }, [
          kpis,
          el('div', { class: 'rdo-panel' }, [toolbar, progress]),
          ui.importPanel,
          sourcesPanel,
          channelsPanel,
          linksPanel
        ])
      );

      // ---- 事件（委托，避免动态行重复绑定） ----
      ui.search.addEventListener('input', function () {
        clearTimeout(rdo.searchTimer);
        rdo.searchTimer = setTimeout(function () { rdo.page = 1; rdo.q = ui.search.value.trim(); rdoLoadChannels(); }, 300);
      });
      ui.groupSelect.addEventListener('change', function () {
        rdo.page = 1; rdo.group = ui.groupSelect.value; rdoLoadChannels();
      });
      ui.statusSelect.addEventListener('change', function () {
        rdo.page = 1; rdo.status = ui.statusSelect.value; rdoLoadChannels();
      });
      ui.refreshBtn.addEventListener('click', function () { rdoLoadAll(); });
      ui.probeBtn.addEventListener('click', function () { rdoStartProbe(''); });
      ui.importToggle.addEventListener('click', function () {
        var open = ui.importPanel.style.display !== 'none';
        ui.importPanel.style.display = open ? 'none' : 'block';
        ui.importToggle.textContent = open ? '导入电台' : '收起导入';
      });
      ui.importPanel.addEventListener('click', function (ev) {
        var actBtn = ev.target.closest('button[data-rdo-act]');
        if (!actBtn) return;
        var act = actBtn.getAttribute('data-rdo-act');
        if (act === 'import-url') rdoImportUrls(actBtn);
        if (act === 'import-text') rdoImportText(actBtn);
        if (act === 'import-manual') rdoImportManual(actBtn);
      });
      ui.sourceList.addEventListener('click', function (ev) {
        var b = ev.target.closest('button[data-rdo-source-act]');
        if (!b) return;
        var id = b.getAttribute('data-id');
        var act = b.getAttribute('data-rdo-source-act');
        if (act === 'probe') rdoStartProbe(id, b);
        if (act === 'delete') rdoDeleteSource(id, b);
      });
      ui.tableBody.addEventListener('click', function (ev) {
        var b = ev.target.closest('button[data-rdo-row-act]');
        if (!b) return;
        var id = b.getAttribute('data-id');
        var act = b.getAttribute('data-rdo-row-act');
        if (act === 'toggle') rdoToggleChannel(id, b);
        if (act === 'delete') rdoDeleteChannel(id, b);
      });
      ui.prevBtn.addEventListener('click', function () { if (rdo.page > 1) { rdo.page -= 1; rdoLoadChannels(); } });
      ui.nextBtn.addEventListener('click', function () { if (rdo.page < rdo.pages) { rdo.page += 1; rdoLoadChannels(); } });
    }

    function rdoKpi(key, label, value) {
      return el('div', { class: 'card', 'data-k': key, 'data-label': label }, [el('b', { text: value })]);
    }

    function rdoLinkRow(label, url) {
      return el('div', { class: 'rdo-link-row' }, [
        el('span', { class: 'tag', text: label }),
        el('code', { text: url, title: url }),
        copyBtn(url, '复制', 'mini')
      ]);
    }

    function rdoSetKpi(key, value) {
      var node = document.querySelector('.rdo-kpis [data-k="' + key + '"] b');
      if (node) node.textContent = String(value);
    }

    function rdoRenderStats() {
      var s = rdo.stats || {};
      rdoSetKpi('radio-sources', s.sources || 0);
      rdoSetKpi('radio-channels', s.channels || 0);
      rdoSetKpi('radio-enabled', s.enabled || 0);
      rdoSetKpi('radio-failed-bad', s.failed || 0);
      rdoSetKpi('radio-disabled-warn', s.disabled || 0);
    }

    function rdoRenderSources() {
      var list = rdo.sources;
      ui.sourceList.replaceChildren();
      if (!list.length) {
        ui.sourceList.append(el('div', { class: 'rdo-empty', text: '还没有电台源。点「导入电台」粘贴 M3U/TXT，或添加一条手动电台。' }));
        return;
      }
      var kindText = { m3u: 'M3U/M3U8', txt: 'TXT', manual: '手动', text: '文本' };
      list.forEach(function (s) {
        var meta = [
          kindText[s.kind] || s.kind || '源',
          (s.channelCount || 0) + ' 个频道 / ' + (s.streamCount || 0) + ' 条线路'
        ];
        if (s.lastImportAt) meta.push('最近导入 ' + fmtTime(s.lastImportAt));
        var name = el('span', { class: 'rdo-source-name', title: s.name, text: s.name });
        var metaLine = el('span', { class: 'rdo-source-meta', text: meta.join(' · ') });
        var acts = el('div', { class: 'rdo-source-acts' }, [
          el('button', { class: 'btn mini ghost rdo-probe-btn', type: 'button', 'data-rdo-source-act': 'probe', 'data-id': s.id, text: '重测' }),
          s.builtin
            ? el('button', { class: 'btn mini ghost', type: 'button', disabled: true, title: '内置手动源不可删除', text: '不可删' })
            : el('button', { class: 'btn mini ghost', type: 'button', 'data-rdo-source-act': 'delete', 'data-id': s.id, text: '删除' })
        ]);
        var row = el('div', { class: 'rdo-source-row' }, [
          el('div', { class: 'rdo-source-main' }, [name, metaLine, acts])
        ]);
        if (s.lastError) row.append(el('div', { class: 'rdo-source-err', text: '上次导入问题：' + s.lastError }));
        ui.sourceList.append(row);
      });
    }

    function rdoRenderGroups() {
      var current = rdo.group;
      ui.groupSelect.replaceChildren(el('option', { value: '', text: '全部分组' }));
      (rdo.groups || []).forEach(function (g) {
        ui.groupSelect.append(el('option', { value: g.name, text: g.name + '（' + g.count + '）' }));
      });
      ui.groupSelect.value = current;
    }

    function rdoRenderChannels() {
      ui.tableBody.replaceChildren();
      if (!rdo.channels.length) {
        var tr = el('tr', {}, [el('td', { colspan: 6 }, [
          el('div', { class: 'rdo-empty', text: '没有符合条件的电台。换个关键词/分组，或先导入电台列表。' })
        ])]);
        ui.tableBody.append(tr);
      } else {
        rdo.channels.forEach(function (ch) {
          var logo = ch.logo
            ? el('img', {
                class: 'rdo-logo', src: ch.logo, alt: '',
                onerror: function () { this.style.visibility = 'hidden'; }
              })
            : el('span', { class: 'rdo-logo', 'aria-hidden': 'true' });
          var nameCell = el('div', { class: 'rdo-name-cell' }, [
            logo,
            el('div', { class: 'rdo-name-text' }, [
              el('b', { title: ch.name, text: ch.name }),
              ch.enabled === false
                ? el('small', { text: rdoReasonText(ch) })
                : (ch.failStreak ? el('small', { text: '连续失败 ' + ch.failStreak + ' 轮' }) : null)
            ])
          ]);

          var protos = el('div', { class: 'rdo-protos' }, (ch.streams || []).slice(0, 4).map(function (st) {
            return el('span', { class: 'rdo-proto', text: st.protocol || '?' });
          }));
          if ((ch.streams || []).length > 4) protos.append(el('span', { class: 'rdo-proto', text: '+' + (ch.streams.length - 4) }));

          var errCell = ch.lastError
            ? el('span', { class: 'rdo-err-text', title: ch.lastError, text: ch.lastError })
            : el('span', { class: 'muted', text: '—' });
          var timeCell = ch.lastProbeAt
            ? el('span', { class: 'muted', text: fmtTime(ch.lastProbeAt) })
            : el('span', { class: 'muted', text: '未测' });

          var toggleLabel = ch.enabled === false ? '启用' : '停用';
          var acts = el('div', { class: 'rdo-row-acts' }, [
            el('button', {
              class: 'btn mini ' + (ch.enabled === false ? 'primary' : 'ghost'),
              type: 'button', 'data-rdo-row-act': 'toggle', 'data-id': ch.id, text: toggleLabel
            }),
            el('button', { class: 'btn mini ghost', type: 'button', 'data-rdo-row-act': 'delete', 'data-id': ch.id, text: '删除' })
          ]);

          ui.tableBody.append(el('tr', {}, [
            el('td', {}, [nameCell]),
            el('td', {}, [el('span', { class: 'tag rdo-group-tag', text: ch.group || '未分组' })]),
            el('td', {}, [protos]),
            el('td', {}, [rdoStatusBadge(ch)]),
            el('td', {}, [timeCell, el('div', {}, [errCell])]),
            el('td', {}, [acts])
          ]));
        });
      }
      ui.pageInfo.textContent = '第 ' + rdo.page + ' / ' + rdo.pages + ' 页 · 共 ' + rdo.total + ' 个';
      ui.prevBtn.disabled = rdo.page <= 1;
      ui.nextBtn.disabled = rdo.page >= rdo.pages;
    }

    function rdoFeedback(kind, title, errors) {
      ui.feedback.className = 'rdo-feedback show ' + (kind || '');
      ui.feedback.replaceChildren();
      ui.feedback.append(el('div', { text: title }));
      if (errors && errors.length) {
        var ul = el('ul', { class: 'rdo-errs' });
        errors.slice(0, 12).forEach(function (e) {
          var where = e.line ? ('第 ' + e.line + ' 行：') : '';
          ul.append(el('li', { text: where + (e.raw ? e.raw + ' — ' : '') + (e.reason || '失败') }));
        });
        if (errors.length > 12) ul.append(el('li', { class: 'muted', text: '另有 ' + (errors.length - 12) + ' 条未展开' }));
        ui.feedback.append(ul);
      }
    }

    function rdoLoadAll() {
      return Promise.all([rdoLoadSources(), rdoLoadChannels(), rdoLoadStats()]).catch(fail);
    }

    function rdoLoadStats() {
      return api('/api/v1/radio/sources').then(function (d) {
        rdo.sources = d.sources || [];
        rdo.stats = d.stats || {};
        rdoRenderSources();
        rdoRenderStats();
      });
    }

    function rdoLoadSources() {
      return api('/api/v1/radio/sources').then(function (d) {
        rdo.sources = d.sources || [];
        rdoRenderSources();
      });
    }

    function rdoLoadChannels() {
      var qs = '?page=' + rdo.page + '&pageSize=' + RDO_PAGE_SIZE;
      if (rdo.q) qs += '&q=' + encodeURIComponent(rdo.q);
      if (rdo.group) qs += '&group=' + encodeURIComponent(rdo.group);
      if (rdo.status) qs += '&status=' + encodeURIComponent(rdo.status);
      return api('/api/v1/radio/channels?' + qs.replace(/^\?/, '')).then(function (d) {
        rdo.channels = d.items || [];
        rdo.total = d.total || 0;
        rdo.pages = d.pages || 1;
        rdo.groups = d.groups || [];
        rdoRenderGroups();
        rdoRenderChannels();
      }).catch(fail);
    }

    function rdoImportUrls(btn) {
      var urls = ui.urlInput.value.split(/\r?\n/).map(function (x) { return x.trim(); }).filter(Boolean);
      if (!urls.length) { rdoFeedback('warn', '请先填写至少一个电台订阅地址。'); return; }
      var singleName = urls.length === 1 ? ui.nameInput.value.trim() : '';
      var done = 0, added = 0, duplicated = 0, failed = 0;
      var errors = [];
      busy(btn, true);
      function next() {
        if (!urls.length) {
          busy(btn, false);
          rdoFeedback(
            failed ? 'warn' : 'ok',
            '导入完成：' + done + ' 个源；新增线路 ' + added + '，重复 ' + duplicated + '，失败 ' + failed + '。',
            errors
          );
          if (!failed) { ui.urlInput.value = ''; ui.nameInput.value = ''; }
          rdoLoadAll();
          return;
        }
        var url = urls.shift();
        api('/api/v1/radio/sources', { method: 'POST', body: { url: url, name: singleName } })
          .then(function (r) {
            done += 1;
            added += Number(r.streamsAdded || 0);
            duplicated += Number(r.duplicated || 0);
            failed += Number(r.failed || 0);
            (r.errors || []).forEach(function (e) { errors.push({ raw: url, reason: e.reason }); });
          })
          .catch(function (err) {
            failed += 1;
            errors.push({ raw: url, reason: err.message || String(err) });
          })
          .finally(next);
      }
      next();
    }

    function rdoImportText(btn) {
      var text = ui.textInput.value;
      if (!text.trim()) { rdoFeedback('warn', '请先粘贴 M3U/TXT 文本。'); return; }
      busy(btn, true);
      api('/api/v1/radio/sources', {
        method: 'POST',
        body: { text: text, name: ui.nameInput.value.trim() }
      }).then(function (r) {
        rdoFeedback(
          r.failed ? 'warn' : 'ok',
          '文本导入完成：新增频道 ' + (r.channelsAdded || 0) + ' / 线路 ' + (r.streamsAdded || 0) +
          '，重复 ' + (r.duplicated || 0) + '，失败 ' + (r.failed || 0) + '。',
          r.errors
        );
        if (!r.failed) ui.textInput.value = '';
        rdoLoadAll();
      }).catch(function (err) {
        rdoFeedback('bad', '导入失败：' + (err.message || err));
      }).finally(function () { busy(btn, false); });
    }

    function rdoImportManual(btn) {
      var name = window.prompt('电台名称：', ui.nameInput.value.trim() || '');
      if (name === null) return;
      var url = window.prompt('流地址（http(s)/m3u8，或 rtmp 等播放器协议）：', '');
      if (url === null || !url.trim()) return;
      var group = window.prompt('分组（可留空，默认「未分组」）：', '');
      busy(btn, true);
      api('/api/v1/radio/channels', {
        method: 'POST',
        body: { name: name.trim(), url: url.trim(), group: (group || '').trim() }
      }).then(function () {
        toast('已添加电台');
        rdoLoadAll();
      }).catch(function (err) { fail(err); })
        .finally(function () { busy(btn, false); });
    }

    function rdoToggleChannel(id, btn) {
      var ch = rdo.channels.find(function (x) { return x.id === id; });
      if (!ch) return;
      var nextEnabled = !ch.enabled;
      if (!nextEnabled && !window.confirm('确定停用「' + ch.name + '」？停用后不会出现在默认播放列表中。')) return;
      busy(btn, true);
      api('/api/v1/radio/channels/' + encodeURIComponent(id) + '/enabled', {
        method: 'POST',
        body: { enabled: nextEnabled }
      }).then(function () {
        toast(nextEnabled ? '已启用' : '已停用');
        rdoLoadChannels();
        rdoLoadStats();
      }).catch(fail).finally(function () { busy(btn, false); });
    }

    function rdoDeleteChannel(id, btn) {
      var ch = rdo.channels.find(function (x) { return x.id === id; });
      if (!window.confirm('确定删除电台「' + (ch ? ch.name : id) + '」？该操作只删除频道与线路，不影响导入源文件。')) return;
      busy(btn, true);
      api('/api/v1/radio/channels/' + encodeURIComponent(id), { method: 'DELETE' })
        .then(function () { toast('已删除'); rdoLoadAll(); })
        .catch(fail).finally(function () { busy(btn, false); });
    }

    function rdoDeleteSource(id, btn) {
      var s = rdo.sources.find(function (x) { return x.id === id; });
      if (!window.confirm('删除源「' + (s ? s.name : id) + '」？它贡献的线路和已无线路的电台会一并移除。')) return;
      busy(btn, true);
      api('/api/v1/radio/sources/' + encodeURIComponent(id), { method: 'DELETE' })
        .then(function (r) {
          toast('已删除源，移除线路 ' + (r.streamsRemoved || 0) + ' 条');
          rdoLoadAll();
        }).catch(fail).finally(function () { busy(btn, false); });
    }

    function rdoStartProbe(sourceId, btn) {
      if (rdo.probing) return;
      rdo.probing = true;
      document.querySelectorAll('.rdo-probe-btn').forEach(function (b) { b.disabled = true; });
      if (btn) busy(btn, true);
      ui.progressBar.classList.add('show');
      ui.progressFill.style.width = '0%';
      var path = sourceId
        ? '/api/v1/radio/sources/' + encodeURIComponent(sourceId) + '/probe'
        : '/api/v1/radio/probe';
      api(path, { method: 'POST', body: { background: true, force: false } })
        .then(function (task) {
          rdoPollProbe(task);
        })
        .catch(function (err) {
          rdoProbeDone();
          fail(err);
        });
    }

    function rdoPollProbe(task) {
      clearTimeout(rdo.pollTimer);
      api('/api/v1/radio/probe/status').then(function (st) {
        var total = st.total || 0;
        var done = st.done || 0;
        var pct = total ? Math.round(done / total * 100) : (st.running ? 0 : 100);
        ui.progressFill.style.width = pct + '%';
        if (st.running) {
          rdo.pollTimer = setTimeout(function () { rdoPollProbe(st); }, 1200);
        } else {
          rdoProbeDone(st);
          toast('探测完成：成功 ' + (st.ok || 0) + '，失败 ' + (st.failed || 0) +
            (st.disabled ? '，自动停用 ' + st.disabled : ''));
        }
      }).catch(function () {
        rdo.pollTimer = setTimeout(function () { rdoPollProbe(task); }, 2500);
      });
    }

    function rdoProbeDone(st) {
      rdo.probing = false;
      clearTimeout(rdo.pollTimer);
      ui.progressBar.classList.remove('show');
      document.querySelectorAll('.rdo-probe-btn').forEach(function (b) { b.disabled = false; });
      rdoLoadAll();
    }

    function rdoActivate() {
      rdoBuild();
      // 导航按钮是本分片动态插入的，00-core 的静态绑定覆盖不到；
      // 显式走统一 showTab（切换 .view.on、导航高亮与 hash），
      // 随后把未知页签回退成「全部源」的标题/描述改回电台语义。
      if (typeof window.__wyShowTab === 'function') window.__wyShowTab('radio');
      var title = document.querySelector('#pageTitle');
      var kicker = document.querySelector('#pageKicker');
      var desc = document.querySelector('#pageDesc');
      var mTitle = document.querySelector('#mobileTitle');
      var mKicker = document.querySelector('#mobileKicker');
      var mDesc = document.querySelector('#mobileDesc');
      if (title) title.textContent = '电台 / 广播';
      if (kicker) kicker.textContent = '01 / RADIO';
      if (desc) desc.textContent = '导入 M3U/TXT 电台列表，按分组与状态管理线路；探测失败只标注，连续失败才自动停用。';
      if (mTitle) mTitle.textContent = '电台 / 广播';
      if (mKicker) mKicker.textContent = '01 / RADIO';
      if (mDesc) mDesc.textContent = 'M3U/TXT 导入、探测与播放地址';
      if (!rdo.loaded) {
        rdo.loaded = true;
        rdoLoadAll();
      } else {
        rdoLoadChannels();
        rdoLoadStats();
      }
    }

    // 顶层导航点击在冒泡阶段触发；rdoActivate 内部再调统一 showTab。
    document.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('[data-tab="radio"]');
      if (b) rdoActivate();
    });
    window.addEventListener('hashchange', function () {
      if ((location.hash || '').replace('#', '') === 'radio') rdoActivate();
    });
    if ((location.hash || '').replace('#', '') === 'radio') {
      setTimeout(rdoActivate, 0);
    }
  })();
