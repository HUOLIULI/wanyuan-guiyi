/**
 * 「按体检结果自动开回来」。
 *
 * 现在的问题是：巡检按规则把连败的源关掉，关掉之后除非复检命中 priorityPass，
 * 否则就一直躺着；用户看到的是「源怎么少了一半」，但又不希望把死站硬塞回配置。
 *
 * 这里只做一件事：把停用的源真探一遍，通过的开回来，不通的保持停用并给出原因。
 * 默认只处理「巡检关掉的」（scope=patrol）——用户自己手动关的源通常是有原因的
 * （内容不合规、暂时不用），不该被一次自动操作又打开。
 *
 * 判据直接用 health.runRecheck，不在这里另写一套「什么叫可用」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { AppError, ErrorCode } from '../core/errors.js';
import { runRecheck } from './health.js';
import { readJsonBody } from './http.js';

const DEFAULT_LIMIT = 80;

/**
 * 唤醒结论那一句话。用户点完按钮只看这一行，说错就是骗人：
 * 演练没开任何源就不能说「开回来」，全死了也不能说「已恢复」。
 */
export function reviveNote({ revived = [], stillDead = [], checked = 0, dryRun = false } = {}) {
  if (dryRun) return `演练：能开 ${revived.length} 个、仍不通 ${stillDead.length} 个（未改动任何源）`;
  if (revived.length) return `开回来 ${revived.length} 个，仍不通 ${stillDead.length} 个`;
  return `这 ${checked} 个确实还打不开，保持停用`;
}

export function registerRevive(router, ctx) {
  // 结论落盘：不落的话服务一重启，「上次哪几个没唤醒」就没了，
  // 用户只能再跑一遍几分钟的探测才知道
  const resultFile = path.resolve(process.cwd(), '.runtime', 'revive.json');
  const readLast = () => {
    try {
      const data = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  };
  const saveLast = (result) => {
    try {
      fs.mkdirSync(path.dirname(resultFile), { recursive: true });
      fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
    } catch (err) {
      ctx.logger?.warn?.('唤醒结论落盘失败', { err: err?.message || String(err) });
    }
  };

  const state = {
    running: false,
    startedAt: 0,
    progress: null,
    result: readLast(),
    error: ''
  };

  const snapshot = () => ({
    running: state.running,
    startedAt: state.startedAt,
    progress: state.progress,
    result: state.result,
    error: state.error
  });

  /** 候选：默认只取巡检关掉的那些，且必须还存在于库里 */
  function candidates({ scope = 'patrol', board = '', limit = DEFAULT_LIMIT } = {}) {
    const disabled = ctx.registry.list({ enabled: false });
    let list = disabled;
    if (scope === 'patrol') {
      const byPatrol = new Set(ctx.patrol?.listDisabledByPatrol?.() || []);
      list = disabled.filter((e) => byPatrol.has(e.id));
    }
    if (board) list = list.filter((e) => boardOf(e) === board);
    return list.slice(0, Math.max(1, Number(limit) || DEFAULT_LIMIT));
  }

  // 板块归属：和 registry 的 BOARD_BY_ENGINE 同一口径（这里只做前缀匹配，
  // 不 import 是为了避免 registry ↔ revive 循环依赖）
  function boardOf(entry) {
    const k = String(entry.engine || '');
    if (k.startsWith('legado')) return 'legado';
    if (k.startsWith('tvbox') || k === 'json-rule' || k.startsWith('drpy') || k === 'python') return 'tvbox';
    if (k === 'lxmusic') return 'music';
    return '';
  }

  async function run(opts) {
    const list = candidates(opts);
    if (!list.length) {
      state.result = {
        at: Date.now(),
        checked: 0,
        revived: [],
        stillDead: [],
        note: opts.scope === 'patrol' ? '没有被巡检停用的源（或这些源已不在库里）' : '没有停用的源，全部都是启用状态'
      };
      saveLast(state.result);
      return state.result;
    }

    state.progress = { phase: 'probe', total: list.length, done: 0, startedAt: Date.now() };
    const res = await runRecheck(ctx, {
      ids: list.map((e) => e.id),
      concurrency: Math.max(1, Math.min(8, Number(opts.concurrency) || 4)),
      keyword: opts.keyword || '测试',
      deep: opts.deep === true,
      onProgress: (p) => {
        state.progress = {
          phase: 'probe',
          total: Number(p.total) || list.length,
          done: Number(p.done) || 0,
          startedAt: state.progress?.startedAt || Date.now()
        };
      }
    });

    const rows = res.rows || [];
    const revived = [];
    const stillDead = [];
    for (const row of rows) {
      const entry = ctx.registry.get(row.id);
      if (!entry) continue;
      if (row.ok) {
        // dryRun 只报结论不动库：真要「先看一遍再决定」的时候，改了再改回去是两次写盘
        if (!opts.dryRun) {
          ctx.registry.setEnabled(row.id, true, { by: 'revive', reason: '', clearQuarantine: true });
          ctx.gateway?.invalidate?.(row.id);
        }
        revived.push({ id: row.id, name: row.name || entry.name, status: row.status, ms: row.ms });
      } else {
        stillDead.push({
          id: row.id,
          name: row.name || entry.name,
          status: row.status,
          stage: row.stage,
          reason: row.error || row.stage || '探测未通过'
        });
      }
    }
    state.progress = { phase: 'done', total: list.length, done: list.length, startedAt: state.progress?.startedAt || 0, finishedAt: Date.now() };
    if (!opts.dryRun && revived.length) {
      await ctx.registry.save();
      // 按体检重新启用成功后，巡检名单必须同步清掉。之前只 setEnabled(true)，
      // 源已经开了但巡检条还挂着“已停用 N”，用户以为没恢复。
      await ctx.patrol?.clearDisabledByPatrolMany?.(revived.map((x) => x.id));
    }

    state.result = {
      checked: rows.length,
      revived,
      stillDead,
      dryRun: opts.dryRun === true,
      note: reviveNote({ revived, stillDead, checked: rows.length, dryRun: opts.dryRun })
    };
    state.result.at = Date.now();
    saveLast(state.result);
    ctx.logger?.info?.('按体检唤醒源', { checked: rows.length, revived: revived.length });
    return state.result;
  }

  router.get('/api/v1/revive', async () => {
    // 顺便把「有多少停用源、其中多少是巡检关的」报出来，前端才知道按钮该不该亮
    const disabled = ctx.registry.list({ enabled: false });
    const byPatrol = new Set(ctx.patrol?.listDisabledByPatrol?.() || []);
    const all = ctx.registry.list();
    return {
      ...snapshot(),
      total: all.length,
      enabled: all.filter((e) => e.enabled !== false).length,
      disabled: disabled.length,
      disabledByPatrol: disabled.filter((e) => byPatrol.has(e.id)).length
    };
  });

  router.post('/api/v1/revive', async (req) => {
    const body = await readJsonBody(req);
    if (state.running) return { started: false, ...snapshot() };
    const opts = {
      // 默认 all：实测库里那批停用的源大多是早前手动关的，
      // 只认「巡检关的」会让按钮永远是空的
      scope: body.scope === 'patrol' ? 'patrol' : 'all',
      board: String(body.board || ''),
      limit: Number(body.limit) || DEFAULT_LIMIT,
      concurrency: Number(body.concurrency) || 4,
      keyword: body.keyword || '测试',
      deep: body.deep === true,
      dryRun: body.dryRun === true
    };

    // 后台跑：80 个源 × 8s 并发 4 也要两三分钟，挂 HTTP 上手机一锁屏就断
    if (body.background !== false) {
      state.running = true;
      state.startedAt = Date.now();
      state.result = null;
      state.error = '';
      run(opts)
        .catch((err) => {
          state.error = err?.message || String(err);
        })
        .finally(() => {
          state.running = false;
        });
      return { started: true, ...snapshot() };
    }

    state.running = true;
    state.startedAt = Date.now();
    try {
      await run(opts);
    } catch (err) {
      state.error = err?.message || String(err);
      throw new AppError(ErrorCode.INTERNAL, state.error, 500);
    } finally {
      state.running = false;
    }
    return snapshot();
  });
}
