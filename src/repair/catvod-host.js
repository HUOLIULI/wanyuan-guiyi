/**
 * 猫源宿主级修复执行器（V37）。
 *
 * 只执行四类白名单动作：
 *   1. redownload-bundle       强制重新下载 bundle（含传输 md5 校验）
 *   2. reapply-known-patches  重下时重新应用 host.patch 里已声明的 find/replace
 *   3. refresh-sites           强制刷新宿主站点表（/config，失败再静态扫描兜底）
 *   4. restart-host           停掉子进程并重新拉起
 *
 * 明确不做：
 *   - 不读取/改写猫源业务代码，不生成新的 spider 或解析逻辑；
 *   - 不自动通过信任闸（CAT_TRUST_MISMATCH 必须人工填原因放行）；
 *   - 网络类故障不在此重试伪装成功，由上层按连续失败决定隔离。
 *
 * 依赖通过参数注入（catvod = CatHosts 实例），本文件不 import server/ai，
 * 以便架构检查和单测直接传假宿主。
 */

// 与 src/ai/catvod-repair.js 的 HOST_ACTIONS 保持一致；这里不反向依赖 ai 包。
const A = Object.freeze({
  DOWNLOAD: 'redownload-bundle',
  PATCHES: 'reapply-known-patches',
  SITES: 'refresh-sites',
  RESTART: 'restart-host'
});

const NETWORK_RE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|UND_ERR|fetch failed|socket hang up|超时|timeout|timed?\s*out|502|503|504|429|DNS/i;
const TRUST_CODES = new Set(['CAT_TRUST_MISMATCH']);
const MD5_CODES = new Set(['CAT_MD5_MISMATCH']);

function hostIdOf(entry = {}) {
  const raw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
  return String(raw.hostId || raw.host || entry.hostId || '');
}

function shortDetail(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, 400);
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'string' ? v.slice(0, 200) : v)).slice(0, 500);
  } catch {
    return String(value).slice(0, 400);
  }
}

function classifyThrown(err, kind) {
  const code = String(err?.code || err?.extra?.code || '');
  const message = String(err?.message || err || '');
  if (TRUST_CODES.has(code) || /执行摘要与首次信任不一致|CAT_TRUST_MISMATCH/.test(message)) {
    return { result: 'approval', errorCode: code || 'CAT_TRUST_MISMATCH' };
  }
  if (MD5_CODES.has(code) || /传输校验失败|CAT_MD5_MISMATCH/.test(message)) {
    return { result: 'failed', errorCode: code || 'CAT_MD5_MISMATCH' };
  }
  if (NETWORK_RE.test(message) || /^UPSTREAM_(TIMEOUT|HTTP)$/.test(code)) {
    return { result: 'network', errorCode: code };
  }
  // 宿主被禁用/未注册/启动失败都保留为普通失败，上层按 kind 给建议。
  return { result: 'failed', errorCode: code };
}

/** 宿主当前状态快照（历史记录的 after 字段）。 */
function hostSnapshot(host, sites = null) {
  if (!host) return null;
  const st = typeof host.status === 'function' ? host.status() : {};
  return {
    running: Boolean(st.running),
    sites: Number(sites ?? st.sites ?? 0) || 0,
    port: Number(st.port) || 0,
    lastError: String(st.lastError || '').slice(0, 300),
    // 这是「猫源宿主进程开关」，不是「源是否启用」。历史记录的 after.enabled 语义是源状态
    // （见 src/ai/catvod-repair.js:342、test/catvod-repair.test.js:258），两者不能共用一个键，
    // 否则宿主开着会让「已停用的源」在修源历史里显示成启用。
    hostEnabled: host.host?.enabled !== false
  };
}

/**
 * @param {object} opts
 * @param {object} opts.entry 猫源条目（raw.hostId/key）
 * @param {object} opts.classification classifyCatvodFailure 的结果
 * @param {boolean} [opts.dryRun] 只列动作不执行
 * @param {object} opts.catvod CatHosts 实例
 * @param {object} [opts.logger]
 * @returns {Promise<{ok:boolean,result:string,actions:Array,after:object|null,error:string}>}
 */
export async function executeCatvodHostRepair({ entry, classification = {}, dryRun = false, catvod = null, logger = null } = {}) {
  const hostId = hostIdOf(entry);
  const actions = [];
  const startedAt = Date.now();

  const runAction = async (name, label, fn) => {
    const at = new Date().toISOString();
    const t = Date.now();
    try {
      const detail = await fn();
      actions.push({
        name, label, at, ms: Date.now() - t, ok: true,
        detail: shortDetail(detail)
      });
      return detail;
    } catch (err) {
      actions.push({
        name, label, at, ms: Date.now() - t, ok: false,
        detail: shortDetail(err?.message || err),
        errorCode: String(err?.code || err?.extra?.code || '')
      });
      throw err;
    }
  };

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      result: 'planned',
      durationMs: Date.now() - startedAt,
      actions: (classification.actions || []).map((name) => ({
        name,
        label: ACTION_LABELS[name] || name,
        at: '',
        ms: 0,
        ok: null,
        detail: 'dryRun：未执行'
      })),
      after: null,
      error: ''
    };
  }

  if (!catvod || typeof catvod.host !== 'function') {
    return {
      ok: false,
      result: 'failed',
      durationMs: Date.now() - startedAt,
      actions,
      after: null,
      error: '猫源宿主管理器未就绪（catvod 未启用或未注入），无法执行宿主级修复'
    };
  }

  const host = catvod.host(hostId);
  if (!host) {
    return {
      ok: false,
      result: 'failed',
      durationMs: Date.now() - startedAt,
      actions,
      after: null,
      error: `猫源宿主未注册：${hostId || '(缺少 hostId)'}。请先在猫源管理中导入/启用该宿主；不会凭空生成 bundle 或 hostId。`
    };
  }

  const kind = classification.kind || 'unknown';
  let sites = null;
  let downloadDone = false;

  const downloadBundle = async (actionName) => {
    const detail = await runAction(actionName, ACTION_LABELS[actionName], async () => {
      // force=true 会重新拉 md5 与本体；host.patch 在下载流程内统一 apply，
      // 所以「重下」与「重新应用已知补丁」走的是同一条受信任闸保护的路径。
      const r = await catvod.store.ensureBundle(host.host, { force: true });
      downloadDone = true;
      return {
        size: r.size,
        md5: r.md5,
        patched: r.patched,
        cached: r.cached,
        approved: Boolean(r.approved)
      };
    });
    return detail;
  };

  const restartHost = async () => {
    await runAction(A.RESTART, ACTION_LABELS[A.RESTART], async () => {
      // ensure() 内部也会先 stop；这里显式停一次，保证旧进程（旧 bundle）退出。
      await host.stop({ quiet: true });
      await catvod.ensure(hostId);
      return { running: true, port: host.port };
    });
  };

  const refreshSites = async () => {
    const list = await runAction(A.SITES, ACTION_LABELS[A.SITES], async () => {
      const list = await catvod.sites(hostId, { force: true });
      sites = Array.isArray(list) ? list.length : 0;
      return { sites };
    });
    return list;
  };

  try {
    if (kind === 'network') {
      // 网络类不做任何宿主动作：上层隔离裁决负责停用/说明。
      return {
        ok: false,
        result: 'network',
        durationMs: Date.now() - startedAt,
        actions,
        after: hostSnapshot(host),
        error: classification.detail || '网络不可达，未尝试宿主级变更'
      };
    }

    if (kind === 'trust-digest') {
      // 补丁/上游摘要不一致：只允许强制重下（重新应用已声明补丁）；
      // 信任闸会在未人工放行时抛 CAT_TRUST_MISMATCH，不能绕过。
      if ((classification.actions || []).includes(A.PATCHES)) {
        await downloadBundle(A.PATCHES);
      } else {
        // 没有已知补丁时，自动重下没有意义（仍会被同一信任闸拦住），
        // 直接返回需要人工放行，避免制造「执行过修复」的假象。
        const err = new Error(classification.detail || 'bundle 摘要不一致，需要人工放行');
        err.code = 'CAT_TRUST_MISMATCH';
        throw err;
      }
      await restartHost();
    } else if (kind === 'transport-digest') {
      await downloadBundle(A.DOWNLOAD);
      await restartHost();
    } else if (kind === 'host-start-failed') {
      await restartHost();
    } else if (kind === 'empty-sites' || kind === 'adapter-error') {
      await refreshSites();
      // 站点表仍为空：可能是 bundle 版本过旧/补丁未生效。重下+重启是允许的
      // 最后一招；信任闸同样不会被自动绕过。
      if (kind === 'empty-sites' && sites === 0) {
        await downloadBundle(A.DOWNLOAD);
        await restartHost();
        await refreshSites();
      }
    } else {
      // unknown/config/upstream-data 等：没有安全的自动宿主动作，只留结构化结论。
      return {
        ok: true,
        result: 'no-action',
        durationMs: Date.now() - startedAt,
        actions,
        after: hostSnapshot(host, sites),
        error: ''
      };
    }

    return {
      ok: true,
      result: 'actions-completed',
      durationMs: Date.now() - startedAt,
      actions,
      after: hostSnapshot(host, sites),
      error: ''
    };
  } catch (err) {
    const verdict = classifyThrown(err, kind);
    logger?.warn?.('猫源宿主修复动作失败', {
      host: hostId,
      kind,
      code: verdict.errorCode,
      error: String(err?.message || err).slice(0, 200)
    });
    return {
      ok: false,
      result: verdict.result,
      errorCode: verdict.errorCode,
      durationMs: Date.now() - startedAt,
      actions,
      after: hostSnapshot(host, sites),
      error: String(err?.message || err).slice(0, 800)
    };
  }
}

const ACTION_LABELS = Object.freeze({
  [A.DOWNLOAD]: '重新下载 bundle',
  [A.PATCHES]: '重新应用已知补丁',
  [A.SITES]: '强制刷新站点表',
  [A.RESTART]: '重启宿主进程'
});
