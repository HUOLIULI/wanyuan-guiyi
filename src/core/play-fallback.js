/**
 * 跨源播放兜底：当前源取不到直链时，按标题在其他纯净源里再试。
 *
 * 只做“找到可用播放地址”这一件事，不下载、不转码、不写库。
 * `verify` 打开时会真的探一次字节，默认关闭，避免一次兜底拖到几十秒。
 */
import { dedupeKey } from './dedupe.js';

function firstTarget(detail = {}) {
  for (const line of detail.lines || []) {
    for (const ep of line?.episodes || []) {
      if (ep && (ep.url || ep.id)) return { target: ep, flag: line.name || '' };
    }
  }
  const ch = (detail.chapters || [])[0];
  return ch && (ch.url || ch.id) ? { target: ch, flag: '' } : null;
}

async function tryPlay(gateway, sourceId, target, flag) {
  const id = target.url || target.id;
  if (!id) return null;
  const play = await gateway.play(sourceId, { id, flag });
  return play?.url ? play : null;
}

export async function findFallback(gateway, {
  source = '',
  id = '',
  title = '',
  mediaType = 'video',
  limit = 6,
  verify = null
} = {}) {
  const tried = [];
  let firstError = '';

  if (source && id) {
    try {
      const play = await gateway.play(source, { id });
      if (play?.url) return { ok: true, fallback: false, sourceId: source, url: play.url, headers: play.headers || {}, type: play.type || mediaType, tried };
    } catch (err) {
      firstError = err?.message || String(err);
      tried.push({ sourceId: source, error: firstError });
    }
  }

  const keyword = String(title || '').trim();
  if (!keyword) return { ok: false, fallback: false, error: firstError || '缺少标题，无法跨源兜底', tried };

  const search = await gateway.search({ keyword, mediaType, limit: Math.max(3, Number(limit) || 6), channel: 'pure' });
  const items = [...(search.items || [])].sort((a, b) => {
    const exact = (x) => (dedupeKey(x.title) === dedupeKey(keyword) ? 0 : 1);
    return exact(a) - exact(b);
  });

  const seen = new Set([source].filter(Boolean));
  for (const item of items) {
    if (!item?.sourceId || seen.has(item.sourceId)) continue;
    seen.add(item.sourceId);
    if (tried.length >= Math.max(1, Number(limit) || 6)) break;
    try {
      const detail = await gateway.detail(item.sourceId, { id: item.id });
      const found = firstTarget(detail);
      if (!found) throw new Error('详情里没有播放目标');
      const play = await tryPlay(gateway, item.sourceId, found.target, found.flag);
      if (!play?.url) throw new Error('没有取到播放地址');
      if (verify) {
        const probe = await verify({ type: play.type || mediaType, url: play.url, headers: play.headers || {} });
        if (!probe?.ok) throw new Error(probe?.error || '播放地址探测未通过');
      }
      return {
        ok: true,
        fallback: true,
        sourceId: item.sourceId,
        sourceName: item.sourceName || '',
        itemId: item.id,
        title: item.title || '',
        url: play.url,
        headers: play.headers || {},
        type: play.type || mediaType,
        tried
      };
    } catch (err) {
      tried.push({ sourceId: item.sourceId, title: item.title || '', error: err?.message || String(err) });
    }
  }

  return {
    ok: false,
    fallback: false,
    error: firstError || (items.length ? '其他源也没有取到播放地址' : '没有搜到同名内容'),
    tried
  };
}
