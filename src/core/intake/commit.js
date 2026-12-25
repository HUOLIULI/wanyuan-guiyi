/**
 * 入库：把卡片交给注册表，可选地马上探一次活。
 *
 * 为什么要探活：批量导入三百条时，三分之一可能早就换域名了。
 * 与其让人进壳子挨个点开看空白，不如入库当场探一遍，把死的挑出来。
 *
 * 判定刻意宽松——上游站点常常「首页正常、搜某个词没结果」，所以：
 *   alive  首页有分类或首屏；或首页空但搜索能命中
 *   weak   首页与搜索都空（可能是站点慢、或关键词太偏），保留但不打包票
 *   dead   抛异常或超时，才是真死
 * 只有 dead 且显式要求 dropDead 才会被删，绝不自动删掉 weak。
 */
import { fetchText } from '../safe-fetch.js';

const withTimeout = (promise, ms, label = '探活') =>
  Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(Object.assign(new Error(`${label}超时 ${ms}ms`), { timeout: true })), ms);
      timer.unref?.();
    })
  ]);

/** 站根是否还能连上。只看「有没有响应」：4xx 说明服务器在，5xx/连不上说明它挂了。 */
async function reachable(url, timeout) {
  if (!/^https?:\/\//i.test(String(url || ''))) return { ok: true, skipped: true };
  try {
    // 只探站根可达性，不解析内容；仍走统一安全拉取，避免 302 到内网。
    const res = await fetchText(url, { timeout, maxBytes: 512 * 1024, acceptHttpErrors: true });
    return { ok: res.status < 500, status: res.status };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

/** 单源探活：首页一跳，空了再搜一下，都空才回到底层看站还在不在。 */
export async function probeSource(id, { gateway, registry, timeout = 8000, keyword = '测试' } = {}) {
  const t0 = Date.now();
  try {
    // 只看首屏有没有真内容。分类是合成出来的（书源普遍没有 exploreUrl），
    // 拿它当"活着"的证据会把早已换域名的死站也判活。
    const home = await withTimeout(gateway.home(id), timeout);
    const items = home?.items?.length || 0;
    const classes = home?.classes?.length || 0;
    if (items) {
      return { status: 'alive', ms: Date.now() - t0, detail: `首屏 ${items} 条 · 分类 ${classes}` };
    }
    const res = await withTimeout(gateway.search({ keyword, sources: [id], limit: 3 }), timeout);
    const hit = res?.items?.length || 0;
    if (hit) return { status: 'alive', ms: Date.now() - t0, detail: `搜索命中 ${hit} 条` };

    // 内容为空：可能是站点换了地址，也可能只是没这条内容。回到底层确认。
    const entry = registry?.get?.(id);
    const endpoint = entry?.raw?.bookSourceUrl || entry?.url || '';
    const reach = await reachable(endpoint, Math.min(5000, timeout));
    if (!reach.ok) {
      return { status: 'dead', ms: Date.now() - t0, detail: `站不可达：${reach.error || 'HTTP ' + reach.status}` };
    }
    return {
      status: 'weak',
      ms: Date.now() - t0,
      detail: `站可达但没内容：首页 0 条、搜索「${keyword}」也没命中`
    };
  } catch (err) {
    return { status: 'dead', ms: Date.now() - t0, detail: err.message || String(err) };
  }
}

/**
 * 确认入库。
 * @param {object[]} items 卡片（preview 产出，带 entry）
 * @param {object} opts {registry, gateway, skip, probe, probeTimeout, dropDead, probeConcurrency}
 */
export async function commit(
  items,
  { registry, skip = [], gateway, probe = false, probeTimeout = 8000, dropDead = false, probeConcurrency = 3 } = {}
) {
  const skipIds = new Set(skip);
  const added = [];
  let duplicated = 0;

  for (const card of items) {
    if (skipIds.has(card.id) || card.duplicateOf) {
      if (card.duplicateOf) duplicated += 1;
      continue;
    }
    const entry = await registry.register({ ...card.entry });
    gateway?.invalidate?.(entry.id);
    added.push({
      id: entry.id,
      name: entry.name,
      mediaType: entry.mediaType,
      engine: entry.engine,
      generated: card.generated === true,
      fromUrl: card.entry?.fromUrl || ''
    });
  }

  const result = { count: added.length, duplicated, sources: added };
  if (!probe || !gateway || !added.length) return result;

  const stats = { alive: 0, weak: 0, dead: 0, disabled: [], dropped: [] };
  let cursor = 0;
  const size = Math.max(1, Math.min(probeConcurrency, added.length));

  await Promise.all(
    Array.from({ length: size }, async () => {
      while (cursor < added.length) {
        const item = added[cursor++];
        const r = await probeSource(item.id, { gateway, registry, timeout: probeTimeout });
        item.probe = r;
        stats[r.status] = (stats[r.status] || 0) + 1;
        // 生成源是 AI 刚造出来的，不能把「确认时就是死的」留在池里假装可用。
        // 只停用不删除：保留记录、来源和原因，用户能看到并手动恢复。
        if (r.status === 'dead' && item.generated && !dropDead) {
          const meta = { by: 'ai', reason: 'probe', at: Date.now() };
          registry.setEnabled(item.id, false, meta);
          item.disabled = meta;
          stats.disabled.push(item.id);
        }
        if (r.status === 'dead' && dropDead) {
          await gateway.drop(item.id);
          stats.dropped.push(item.id);
        }
      }
    })
  );

  result.probe = {
    alive: stats.alive,
    weak: stats.weak,
    dead: stats.dead,
    disabled: stats.disabled.length,
    dropped: stats.dropped.length,
    // 被 dropDead 真删的 id：入库回写候选时要排除，不能把已删除的源标成 imported。
    droppedIds: stats.dropped
  };
  result.count = added.length - stats.dropped.length;
  return result;
}
