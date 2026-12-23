/**
 * 清理失效源。
 *
 * 和巡检的分工：巡检是「慢慢观察」——连续 3 轮失败才停用、整站无救 2 轮确认才删，
 * 目的是别被一次网络抖动骗到。这里是「现在就清」——用户主动点，真探一遍当场算账。
 *
 * 证据分两档，绝不合并：
 *   删   ：域名不解析 / 端口拒绝 / 404·410 / 证书坏 —— 这种源再放半年也回不来
 *   停用 ：503·521·超时 / 能连上但没内容 —— 站点可能只是被挡或临时挂了，留着，别删
 *
 * 两步走是因为删不可逆：scan 只算不动源，apply 才落盘，且落盘前先归档。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJsonBody } from './http.js';
import { AppError, ErrorCode } from '../core/errors.js';
import { runRecheck, loadHealth } from './health.js';
import { boardOf } from '../core/registry.js';

// 铁证：见到这些就不用再想「是不是网络抖了」
const HARD = [
  { re: /ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS/i, why: '域名不解析' },
  { re: /ECONNREFUSED/i, why: '端口拒绝连接' },
  { re: /(返回|HTTP|status)\D{0,6}(404|410)\b/i, why: '路径已不存在（404/410）' },
  { re: /CERT_|certificate|证书/i, why: '证书失效' }
];

function judge(row) {
  if (row.ok) return { action: 'keep', why: row.degraded ? '能用但不完整' : '' };
  const err = String(row.error || '');
  for (const h of HARD) {
    if (h.re.test(err)) return { action: 'remove', why: h.why };
  }
  // 超时是「没测出来」，不是「坏了」。手机网络、上游限流都会这样，
  // 拿它停源一轮就能停掉几十条其实能用的源——这条规则和巡检的 streak 是同一个道理。
  if (row.status === 'timeout') return { action: 'slow', why: '超时，没测出来' };
  if (row.status === 'empty') return { action: 'disable', why: '能连上但没内容' };
  if (row.status === 'partial') return { action: 'keep', why: '能搜能出链，上游签名过期' };
  if (/空|没有内容|0 条/.test(err)) return { action: 'disable', why: '首页/分类都没条目' };
  return { action: 'disable', why: err.slice(0, 60) || '探不通' };
}

export function registerPrune(router, ctx) {
  /**
   * 第一步：真探 + 分档，不改任何源。
   * 一次跑完四个板块要几分钟（并发 8 时 400 多个源约 1~2 分钟），
   * 所以结果留在内存里给 apply 用，超过 30 分钟就作废重扫——半小时前的结论不能拿去删源。
   */
  router.post('/api/v1/prune/scan', async (req) => {
    const raw = await readJsonBody(req).catch(() => ({}));
    const body = typeof raw === 'string' ? safeParse(raw) : raw || {};
    const boards = Array.isArray(body.boards) && body.boards.length ? body.boards.map(String) : null;
    const t0 = Date.now();
    ctx.pruneState = null;
    ctx.pruneProgress = {
      running: true,
      phase: 'scan',
      label: '清理预检',
      total: 0,
      done: 0,
      startedAt: t0
    };

    try {
    const enabled = ctx.registry.list({ enabled: true }).filter((e) => !boards || boards.includes(boardOf(e.engine)));
    // 半小时内刚测过、且结论是「正常」的源不再重跑：一次全量真探要五六分钟，
    // 手机上点两次「清理」就等两轮，体验上等于这功能坏了。沿用旧结论也会在返回里标数。
    const fresh = Number(body.freshMinutes ?? 30);
    const prevHealth = (await loadHealth(ctx)).sources || {};
    const now = Date.now();
    const reused = fresh > 0 ? enabled.filter((e) => {
      const r = prevHealth[e.id];
      return r && r.ok === true && now - Number(r.at || 0) < fresh * 60_000;
    }) : [];
    const reusedIds = new Set(reused.map((e) => e.id));
    const all = enabled.filter((e) => !reusedIds.has(e.id));
    // 直播源在另一套库里（不是 registry），判据也不同：拉不到播放列表就是废源
    const iptvRows = !boards || boards.includes('iptv') ? await probeIptv(ctx) : [];
    if (ctx.pruneProgress) {
      ctx.pruneProgress.total = all.length + iptvRows.length + reused.length;
      ctx.pruneProgress.done = reused.length;
    }
    if (!all.length && !iptvRows.length && !reused.length) {
      ctx.pruneProgress = { ...ctx.pruneProgress, running: false, phase: 'done', finishedAt: Date.now() };
      return { at: now, total: 0, keep: 0, slow: [], remove: [], disable: [], reused: 0, ms: 0 };
    }

    const res = all.length ? await runRecheck(ctx, {
      ids: all.map((e) => e.id),
      // 默认并发 12：源都是不同站点，同一站很少超过两条，堆到 12 只是省时间
      concurrency: Math.max(2, Math.min(16, Number(body.concurrency) || 12)),
      deep: false,
      keyword: body.keyword ? String(body.keyword) : '测试',
      onProgress: (p) => {
        if (!ctx.pruneProgress) return;
        ctx.pruneProgress.done = reused.length + (Number(p.done) || 0);
        ctx.pruneProgress.total = all.length + iptvRows.length + reused.length;
      }
    }) : { rows: [] };

    const remove = [];
    const disable = [];
    const slow = [];
    let keep = reused.length;
    for (const row of res.rows || []) {
      const v = judge(row);
      if (v.action === 'keep') { keep += 1; continue; }
      if (v.action === 'slow') {
        slow.push({ id: row.id, name: row.name, board: boardOf(row.engine), ms: row.ms });
        continue;
      }
      const item = {
        id: row.id,
        name: row.name,
        engine: row.engine,
        board: boardOf(row.engine),
        status: row.status,
        why: v.why,
        error: String(row.error || '').slice(0, 200)
      };
      (v.action === 'remove' ? remove : disable).push(item);
    }

    for (const row of iptvRows) {
      const v = judge(row);
      if (v.action === 'keep') { keep += 1; continue; }
      const item = {
        id: row.id, name: row.name, engine: 'iptv', board: 'iptv',
        status: row.status, why: v.why, error: String(row.error || '').slice(0, 200)
      };
      (v.action === 'remove' ? remove : disable).push(item);
    }

    const result = {
      at: Date.now(),
      ms: Date.now() - t0,
      total: all.length + iptvRows.length + reused.length,
      keep,
      reused: reused.length,
      slow,
      remove,
      disable,
      // 按板块分组给前端做小标题，省得页面再算一遍
      byBoard: groupByBoard(remove, disable)
    };
    // 预检清单要能被刷新后的页面重新取回：后台还在扫时用户关掉页面，
    // 再回来不能只剩一个「完成」却看不到可删 / 可停用清单。
    ctx.pruneState = { ...result, iptv: iptvRows };
    ctx.logger?.info?.('清理失效源·预检', { total: result.total, reused: reused.length, remove: remove.length, disable: disable.length });
    ctx.pruneProgress = {
      ...ctx.pruneProgress,
      running: false,
      phase: 'done',
      total: result.total,
      done: result.total,
      finishedAt: Date.now()
    };
    return result;
    } catch (err) {
      ctx.pruneProgress = {
        ...(ctx.pruneProgress || {}),
        running: false,
        phase: 'error',
        error: err?.message || String(err),
        finishedAt: Date.now()
      };
      throw err;
    }
  });

  /** 前端轮询预检进度：POST /prune/scan 还挂着时，这个请求能读到实时 done/total。 */
  router.get('/api/v1/prune/status', async () => ctx.pruneProgress || { running: false });

  /**
   * 刷新页面后取回上一次预检清单：后台扫描时关掉页面，再回来还能接着删 / 停用。
   * 清单和 apply 用同一条 30 分钟过期规则，过期就不返回，避免拿旧结论删源。
   */
  router.get('/api/v1/prune/plan', async () => {
    const plan = ctx.pruneState;
    const progress = ctx.pruneProgress || { running: false };
    if (!plan || Date.now() - Number(plan.at || 0) > 30 * 60_000) {
      return { progress, plan: null, expired: Boolean(plan) };
    }
    return { progress, plan, expired: false };
  });

  /** 第二步：按预检清单落盘。删除前归档，停用只改标志位。 */
  router.post('/api/v1/prune/apply', async (req) => {
    const raw = await readJsonBody(req).catch(() => ({}));
    const body = typeof raw === 'string' ? safeParse(raw) : raw || {};
    const plan = ctx.pruneState;
    if (!plan || Date.now() - plan.at > 30 * 60_000) {
      throw new AppError(ErrorCode.BAD_REQUEST, '预检结果已过期（30 分钟），请重新点一次「预检」', 400);
    }
    // 允许前端只执行其中一部分（比如先删，停用等下再说）
    const only = Array.isArray(body.only) && body.only.length ? new Set(body.only.map(String)) : null;
    const removes = plan.remove.filter((x) => !only || only.has('remove'));
    const disables = plan.disable.filter((x) => !only || only.has('disable'));

    let archived = '';
    if (removes.length) {
      const dir = path.join(path.dirname(ctx.configDir || 'config'), 'data', 'backup');
      fs.mkdirSync(dir, { recursive: true });
      archived = path.join(dir, `prune-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.jsonl`);
      const lines = removes
        .map((x) => ctx.registry.get(x.id) || ctx.iptv?.listSources?.().find((s) => s.id === x.id))
        .filter(Boolean)
        .map((e) => JSON.stringify(e));
      // 归档写不进去就不删：宁可这次白跑，也不能删了找不回来
      try {
        fs.writeFileSync(archived, lines.join('\n') + '\n');
      } catch (err) {
        throw new AppError(ErrorCode.INTERNAL, `删除前归档失败，已中止：${err.message}`, 500);
      }
    }

    const removed = [];
    const disabled = [];
    // 直播源不在 registry 里，删除/停用要用它自己的方法
    const iptvIds = new Set((plan.iptv || []).map((x) => x.id));
    for (const x of removes.filter((i) => iptvIds.has(i.id))) {
      try {
        ctx.iptv?.remove?.(x.id);
        removed.push(x);
      } catch (err) {
        ctx.logger?.warn?.('直播源删除失败', { id: x.id, err: err.message });
      }
    }
    for (const x of disables.filter((i) => iptvIds.has(i.id))) {
      try {
        ctx.iptv?.setEnabled?.(x.id, false);
        disabled.push(x);
      } catch (err) {
        ctx.logger?.warn?.('直播源停用失败', { id: x.id, err: err.message });
      }
    }
    for (const x of removes.filter((i) => !iptvIds.has(i.id))) {
      ctx.gateway?.invalidate?.(x.id);
      if (ctx.registry.remove(x.id)) removed.push(x);
    }
    for (const x of disables.filter((i) => !iptvIds.has(i.id))) {
      ctx.registry.setEnabled(x.id, false);
      ctx.registry.patch(x.id, { disabledBy: 'prune', disabledAt: Date.now() });
      ctx.gateway?.invalidate?.(x.id);
      disabled.push(x);
    }
    if (removed.length || disabled.length) {
      await ctx.registry.save();
      // 清理动作让源离开了“可巡检”集合；名单同步清，避免巡检条继续报幽灵数字。
      await ctx.patrol?.clearDisabledByPatrolMany?.([...removed, ...disabled].map((x) => x.id));
    }

    // 用过的计划就丢掉：再点一次「应用」不该把同一批源再删一遍
    ctx.pruneState = null;
    ctx.logger?.info?.('清理失效源·执行', { removed: removed.length, disabled: disabled.length });
    return {
      removed: removed.length,
      disabled: disabled.length,
      archive: archived ? path.relative(process.cwd(), archived) : '',
      removeList: removed,
      disableList: disabled
    };
  });
}

/**
 * 直播源探活：只验「这个订阅地址还能不能拿到播放列表」。
 * 频道级测速是另一件事（直播页那个「测速」按钮），这里不碰。
 */
async function probeIptv(ctx) {
  const list = ctx.iptv?.listSources?.() || [];
  const rows = [];
  for (const s of list) {
    if (s.enabled === false) continue;
    const t0 = Date.now();
    try {
      const res = await fetch(s.url, {
        headers: { 'user-agent': 'Mozilla/5.0 (wanyuan prune)' },
        signal: AbortSignal.timeout(12_000),
        redirect: 'follow'
      });
      const text = res.ok ? await res.text() : '';
      const ok = res.ok && /#EXTM3U|#EXTINF|\S,#\S+/.test(text.slice(0, 4000));
      rows.push({
        id: s.id, name: s.name, ok, ms: Date.now() - t0,
        status: ok ? 'alive' : res.ok ? 'empty' : 'dead',
        error: res.ok ? (ok ? '' : '地址能开，但里面没有播放列表') : `上游返回 ${res.status}：${s.url}`
      });
    } catch (err) {
      rows.push({
        id: s.id, name: s.name, ok: false, ms: Date.now() - t0,
        status: 'dead', error: err.message || String(err)
      });
    }
  }
  return rows;
}

function groupByBoard(remove, disable) {
  const out = {};
  for (const [kind, list] of [['remove', remove], ['disable', disable]]) {
    for (const x of list) {
      out[x.board] = out[x.board] || { remove: 0, disable: 0 };
      out[x.board][kind] += 1;
    }
  }
  return out;
}

function safeParse(text) {
  try {
    return JSON.parse(text) || {};
  } catch {
    return {};
  }
}
