/**
 * V40 #18：收藏 / 观看历史跨配置档共享。
 * 挂载在「系统 → 自动化 → 访问配置档」列表下方；不新增静态 id，全部用闭包变量 + class。
 * 接口：GET/POST /api/v1/shelf/share；分档数据通过 ?pid= 由书架接口读取。
 */
(function () {
  'use strict';

  function shelfShareMount() {
    var anchor = document.querySelector('#profileList');
    if (!anchor || document.querySelector('.js-shelf-share-root')) return;

    var root = document.createElement('div');
    root.className = 'js-shelf-share-root';
    root.style.marginTop = '18px';
    root.innerHTML =
      '<div class="bar">' +
        '<strong style="font-size:14px">收藏 / 历史跨配置档共享</strong>' +
        '<span class="muted js-share-state">读取中…</span>' +
        '<span class="spacer"></span>' +
        '<label class="sw" title="开启后所有配置档读写同一份合并书架；关闭后各档恢复独立">' +
          '<input type="checkbox" class="js-share-switch" aria-label="跨档共享开关"><i></i>' +
        '</label>' +
      '</div>' +
      '<p class="hint" style="margin:0 0 10px">' +
        '默认关闭：每个配置档的收藏与观看进度独立（默认档仍是旧的 shelf.json）。' +
        '首次开启会把各档合并去重：去重键为 <code>source|id</code>（或显式 key），' +
        '收藏保留加入时间最新的一条；观看历史保留最近播放时间更新的进度，时间相同取百分比更高者。' +
        '关闭共享不会删除数据；「拆回各档」会先把当前合并结果备份到 <code>shelves/_backup/</code> 再写回每一档。' +
      '</p>' +
      '<div class="autolist js-share-profiles"><div class="muted">加载中…</div></div>' +
      '<div class="row" style="margin-top:10px;gap:8px;flex-wrap:wrap">' +
        '<button type="button" class="btn mini js-share-refresh">刷新预览</button>' +
        '<button type="button" class="btn mini primary js-share-enable">开启并合并</button>' +
        '<button type="button" class="btn mini ghost js-share-disable">仅关闭（保留各档原数据）</button>' +
        '<button type="button" class="btn mini ghost js-share-split">关闭并拆回各档（先备份）</button>' +
      '</div>' +
      '<div class="hint js-share-msg" style="margin-top:10px;white-space:pre-wrap"></div>';

    anchor.insertAdjacentElement('afterend', root);

    var stateEl = root.querySelector('.js-share-state');
    var switchEl = root.querySelector('.js-share-switch');
    var listEl = root.querySelector('.js-share-profiles');
    var msgEl = root.querySelector('.js-share-msg');
    var btnEnable = root.querySelector('.js-share-enable');
    var btnDisable = root.querySelector('.js-share-disable');
    var btnSplit = root.querySelector('.js-share-split');
    var btnRefresh = root.querySelector('.js-share-refresh');
    var busy = function (btn, on) { if (btn) btn.disabled = !!on; };

    function setMsg(text, isErr) {
      msgEl.textContent = text || '';
      msgEl.style.color = isErr ? '#ff8a8a' : '';
    }

    function profileRows(data) {
      var profiles = (data && data.profiles) || [];
      if (!profiles.length) {
        return '<div class="muted">还没有配置档；默认档（旧书架）始终存在。</div>';
      }
      return profiles.map(function (p) {
        return '<div class="autorow">' +
          '<div class="automain">' +
            '<div class="automtitle"><strong>' + escHtml(p.name || p.id) + '</strong>' +
            ' <span class="muted">' + escHtml(p.id) + '</span></div>' +
            '<div class="automdesc">收藏 ' + Number(p.items || 0) +
              ' 条 · 观看进度 ' + Number(p.progress || 0) + ' 条</div>' +
          '</div>' +
        '</div>';
      }).join('');
    }

    function conflictBlock(data) {
      // GET 把统计放在 preview；POST 开启/拆回把 counts/conflicts 放在顶层，
      // split 还会在 state.counts 保留一份。不能因为缺少 preview 就显示 0。
      var preview = (data && data.preview) || {
        counts: (data && (data.counts || (data.state && data.state.counts))) || {},
        conflicts: (data && data.conflicts) || [],
        stats: (data && (data.stats || (data.state && data.state.stats))) || {}
      };
      var c = preview.counts || {};
      var conflicts = preview.conflicts || [];
      var html = '<div class="automdesc" style="margin-top:8px">' +
        '合并预览：收藏/历史共 <b>' + Number(c.items || 0) + '</b> 条，' +
        '重复键 <b>' + Number(c.duplicateKeys || 0) + '</b> 个，' +
        '冲突键 <b style="color:' + ((c.conflictKeys || 0) ? '#ffd166' : '') + '">' +
        Number(c.conflictKeys || 0) + '</b> 个' +
        '（其中收藏差异 ' + Number(c.itemConflictKeys || 0) +
        '、进度差异 ' + Number(c.progressConflictKeys || 0) + '）。' +
      '</div>';
      if (conflicts.length) {
        html += '<details style="margin-top:6px"><summary class="hint" style="cursor:pointer">查看前 ' +
          conflicts.length + ' 条冲突明细</summary>' +
          '<div class="hint" style="margin-top:6px;max-height:220px;overflow:auto;white-space:pre-wrap">' +
          conflicts.map(function (x) {
            return '· ' + escHtml(x.key) + '（' + escHtml((x.reasons || []).join('/')) +
              '；来源：' + escHtml((x.profiles || []).join(', ')) +
              '；采用：' + escHtml(x.winnerProfile || '最新时间') + '）';
          }).join('\n') + '</div></details>';
      }
      return html;
    }

    function render(data) {
      var enabled = !!(data && data.enabled);
      switchEl.checked = enabled;
      stateEl.textContent = enabled
        ? '已开启共享' + (data.state && data.state.mergedAt ? '（首次合并 ' + data.state.mergedAt.replace('T', ' ').slice(0, 16) + '）' : '')
        : '未开启（各档独立）';
      btnEnable.disabled = enabled;
      btnDisable.disabled = !enabled;
      btnSplit.disabled = !enabled;
      listEl.innerHTML = profileRows(data) + conflictBlock(data);
    }

    function load() {
      setMsg('');
      return api('/api/v1/shelf/share').then(function (data) {
        render(data);
        return data;
      }).catch(function (err) {
        stateEl.textContent = '状态读取失败';
        listEl.innerHTML = '<div class="muted">共享状态暂时不可用：' + escHtml(err.message || err) + '</div>';
        throw err;
      });
    }

    function postShare(body, buttons) {
      var all = [btnEnable, btnDisable, btnSplit, btnRefresh];
      all.forEach(function (b) { busy(b, true); });
      setMsg('处理中…');
      return api('/api/v1/shelf/share', { method: 'POST', body: body })
        .then(function (data) {
          render(data);
          if (body.action === 'split') {
            var n = (data.backups || []).length;
            setMsg('已关闭共享并把合并结果拆回各档；' + n + ' 个原文件已备份到 shelves/_backup/。');
            toast('已拆回各档并完成备份');
          } else if (body.enabled === true) {
            setMsg('共享已开启：合并完成，重复执行不会重复合并（幂等）。');
            toast('跨档共享已开启');
          } else {
            setMsg('共享已关闭：各档恢复独立；共享数据保留在 shelf.shared.json，需要时可「拆回各档」。');
            toast('跨档共享已关闭');
          }
          return data;
        })
        .catch(function (err) {
          setMsg('操作失败：' + (err.message || err), true);
          toast(err.message || String(err), true);
        })
        .finally(function () { all.forEach(function (b) { busy(b, false); }); });
    }

    switchEl.addEventListener('change', function () {
      if (switchEl.checked) {
        if (!window.confirm('开启后，所有配置档的收藏与观看历史将合并为同一份数据。\n' +
          '合并规则：同剧按 source|id 去重，保留最新收藏时间/播放进度。\n确定开启？')) {
          switchEl.checked = false;
          return;
        }
        postShare({ enabled: true }, [btnEnable]);
      } else {
        postShare({ enabled: false }, [btnDisable]);
      }
    });

    btnRefresh.addEventListener('click', function () { load().catch(function () {}); });
    btnEnable.addEventListener('click', function () {
      if (!window.confirm('开启并合并各档收藏/历史？重复执行不会产生重复数据。')) return;
      postShare({ enabled: true });
    });
    btnDisable.addEventListener('click', function () {
      postShare({ enabled: false });
    });
    btnSplit.addEventListener('click', function () {
      if (!window.confirm('关闭共享并把当前合并结果写回每个配置档？\n' +
        '每个档的原书架会先复制到 shelves/_backup/，随后被合并结果覆盖。')) return;
      postShare({ action: 'split', split: true });
    });

    load().catch(function () {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', shelfShareMount);
  } else {
    shelfShareMount();
  }
})();
