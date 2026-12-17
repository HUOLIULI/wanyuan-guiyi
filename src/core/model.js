/**
 * 统一数据模型与归一化函数。
 * 所有适配器必须输出这里的结构，网关层不再感知源引擎差异。
 *
 * 注意：沙箱（vm）里产出的数组属于另一个 realm，直接用 .map/.filter 会得到
 * 跨 realm 数组（原型不同，深比较/序列化行为都可能异常），故一律先 Array.from 复制。
 */

export const MediaType = {
  NOVEL: 'novel',
  COMIC: 'comic',
  AUDIO: 'audio',
  VIDEO: 'video',
  LIVE: 'live',
  RSS: 'rss'
};

export function makeMedia(raw = {}) {
  return {
    id: str(raw.id),
    sourceId: str(raw.sourceId),
    title: str(raw.title) || '未命名',
    cover: str(raw.cover),
    author: str(raw.author),
    intro: str(raw.intro),
    kind: str(raw.kind),
    lastChapter: str(raw.lastChapter),
    wordCount: str(raw.wordCount),
    remarks: str(raw.remarks),
    year: str(raw.year),
    area: str(raw.area),
    status: str(raw.status),
    score: str(raw.score),
    tags: arr(raw.tags).filter(Boolean).map(String),
    updatedAt: str(raw.updatedAt),
    extra: raw.extra && typeof raw.extra === 'object' ? raw.extra : {}
  };
}

export function makeChapter(raw = {}, index = 0) {
  return {
    id: str(raw.id ?? raw.url ?? index),
    title: str(raw.title) || `第${index + 1}章`,
    url: str(raw.url),
    index: Number.isFinite(Number(raw.index)) ? Number(raw.index) : index,
    isVip: Boolean(raw.isVip),
    isVolume: Boolean(raw.isVolume),
    updatedAt: str(raw.updatedAt)
  };
}

export function makeEpisode(raw = {}, index = 0) {
  return {
    id: str(raw.id ?? raw.url ?? index),
    name: str(raw.name) || `第${index + 1}集`,
    url: str(raw.url)
  };
}

export function makeLine(raw = {}) {
  return {
    name: str(raw.name) || '线路',
    episodes: arr(raw.episodes).map((e, i) => makeEpisode(e, i))
  };
}

export function makeHome(raw = {}) {
  return {
    classes: arr(raw.classes)
      .filter((c) => c && (c.id !== undefined || c.name))
      .map((c) => ({ id: str(c.id ?? c.name), name: str(c.name ?? c.id) })),
    items: arr(raw.items).map(makeMedia),
    filters: arr(raw.filters).map((f) => ({
      id: str(f.id ?? f.name),
      name: str(f.name ?? f.id),
      values: arr(f.values).map((v) => ({ id: str(v.id ?? v.name ?? v), name: str(v.name ?? v.id ?? v) }))
    }))
  };
}

export function makeList(raw = {}) {
  return {
    items: arr(raw.items).map(makeMedia),
    page: Number(raw.page) || 1,
    pageCount: Number(raw.pageCount) || 1,
    limit: Number(raw.limit) || (raw.items || []).length,
    total: Number(raw.total) || 0,
    // 上游响应体字节数：搜索 0 条时，靠它能分清「站点回了空页（反爬/限流）」
    // 和「页面有内容但规则解析不出来」。不参与业务，只给诊断用
    rawLen: Number(raw.rawLen) || 0,
    // 这次真正请求到的地址（可能被模板改写/探测策略换过）。
    // 体检靠它分辨「第二页和第一页一样」到底是站点不认页码，还是我们没把页码拼进去
    url: String(raw.url || '')
  };
}

export function makeContent(raw = {}) {
  const type = raw.type || (raw.images?.length ? 'image' : 'text');
  return {
    type,
    text: str(raw.text),
    html: str(raw.html),
    images: arr(raw.images).filter(Boolean).map(String),
    url: str(raw.url),
    headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : {},
    nextUrl: str(raw.nextUrl),
    title: str(raw.title)
  };
}

export function makePlay(raw = {}) {
  const lines = arr(raw.lines).map(makeLine);
  return {
    url: str(raw.url),
    parse: Number(raw.parse) || 0,
    headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : {},
    lines,
    danmaku: str(raw.danmaku),
    jx: raw.jx === undefined ? 0 : Number(raw.jx) || 0,
    format: str(raw.format)
  };
}

export function makeDetail(raw = {}) {
  const media = makeMedia(raw);
  return {
    ...media,
    tocUrl: str(raw.tocUrl),
    chapters: arr(raw.chapters).map((c, i) => makeChapter(c, i)),
    lines: arr(raw.lines).map(makeLine),
    playFrom: str(raw.playFrom)
  };
}

/** 复制成当前 realm 的数组，避免 vm 沙箱数组泄漏到上层。 */
export function arr(v) {
  return Array.isArray(v) ? Array.from(v) : [];
}

export function str(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim();
}

export function jsonSafe(value) {
  return JSON.parse(
    JSON.stringify(value, (k, v) => {
      if (typeof v === 'bigint') return String(v);
      return v;
    })
  );
}
