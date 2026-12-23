/**
 * 管理台共享的纯展示判定。
 *
 * 这里只放「同一份数据，全站只能有一种解读」的函数，避免源池和源仓库
 * 各自写一套 if 之后行为分叉。文件不碰 DOM，测试可以直接在 vm 里加载。
 */
(function(root){
  /**
   * 单源「测一下」的唯一判定口径。
   *
   * 服务端 POST /sources/:id/test 的契约是顶层 status（alive/slow/empty/
   * timeout/dead）+ health 行；health.ok 由服务端 probeVerdict 统一算好，
   * slow 也算可用（降级）。前端不再自己拼 status 白名单。
   */
  function testVerdict(r){
    r = r || {};
    var health = r.health || {};
    var status = String(health.status || r.status || '').toLowerCase();
    var ok = health.ok === true || r.ok === true ||
      status === 'alive' || status === 'slow' || status === 'ok';
    var label = ok
      ? (status === 'slow' || health.degraded ? '可用但偏慢' : '可用')
      : status === 'empty' ? '能连上但搜不到' : '有问题';
    return { ok: ok, status: status || 'unknown', label: label, ms: Number(r.ms) || 0, error: r.error || '' };
  }

  /**
   * 批量操作的逐条结果摘要。后端统一返回 updated/ok/failed/missing/skipped，
   * 前端不能再只看「选中了多少条」，否则 100 条挂 3 条仍会报成功 100。
   */
  function bulkSummary(r, noun, requested){
    r = r || {};
    var failed = Array.isArray(r.failed) ? r.failed : [];
    var missing = Array.isArray(r.missing) ? r.missing : [];
    var skipped = Array.isArray(r.skipped) ? r.skipped : [];
    var updated = Number(r.updated);
    if (!Number.isFinite(updated)) updated = Array.isArray(r.ok) ? r.ok.length : 0;
    var total = Number(requested);
    if (!Number.isFinite(total) || total < 0) total = updated + failed.length + missing.length + skipped.length;
    var bits = ['已' + (noun || '更新') + ' ' + updated + '/' + total + ' 条'];
    if (failed.length) bits.push('失败 ' + failed.length + ' 条');
    if (missing.length) bits.push('缺失 ' + missing.length + ' 条');
    if (skipped.length) bits.push('跳过 ' + skipped.length + ' 条');
    return {
      updated: updated,
      total: total,
      failed: failed,
      missing: missing,
      skipped: skipped,
      text: bits.join('，'),
      detail: failed.map(function(x){
        return (x && x.id ? x.id : '(未知)') + (x && x.error ? '：' + x.error : '');
      }).join('\n')
    };
  }

  root.__wyTestVerdict = testVerdict;
  root.__wyBulkSummary = bulkSummary;
})(typeof window !== 'undefined' ? window : globalThis);
