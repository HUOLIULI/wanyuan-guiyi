/**
 * 猫源适配器（CatVod / T3）。
 *
 * 猫影视生态里一个「猫源」是一个本地服务（见 src/catvod/host.js），
 * 服务里挂着几十个站点，每个站点就是这里的一个源实例：
 *   source.raw = { hostId: 'niuer', key: 'duoduo' }
 *   → POST http://127.0.0.1:<port>/spider/duoduo/3/{home,category,detail,play,search}
 *
 * 和 TVBox 适配器的差别只有一个但很致命：猫源的播放地址多半不是直链，
 * 是网盘分享的 base64 token（夸克/百度/UC 那种），必须回来调 /play 才能换出真地址。
 * 所以 CatVodAdapter.wrapPlay = true，详情页要把每集包成走本服务的 play 端点。
 */
import { BaseAdapter } from '../base.js';
import { makeMedia, makeList, makeDetail, makePlay, makeHome } from '../../core/model.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { parsePlayStrings, stripHtml } from '../../core/vod.js';
import { getCatHosts } from '../../catvod/host.js';
import { resolveUrl } from '../../core/text.js';
import { playScheme } from '../../core/play-url.js';

/**
 * 猫源播放字段常见两种形态：
 *   https://.../a.m3u8
 *   1080P,http://.../a.mp4,720P,http://.../b.mp4
 * 旧代码把第二种整串当 URL，探活直接判「没有 http(s) 播放地址」。
 * 这里只取第一条真实地址，画质列表交给壳子/前端自己选。
 */
export function pickCatPlayUrl(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = pickCatPlayUrl(item);
      if (hit) return hit;
    }
    return '';
  }
  if (value && typeof value === 'object') {
    return pickCatPlayUrl(value.url ?? value.playUrl ?? value.play_url ?? value.src);
  }
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  // 纯直链优先；如果整串里夹着画质列表（`,720P,`），继续拆
  if (playScheme(raw) !== 'http') return raw;
  if (/^https?:\/\//i.test(raw) && !/,\s*\d{3,4}P\s*,/i.test(raw)) return raw;
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) continue;
    if (playScheme(text) !== 'http') return text;
    if (/^https?:\/\//i.test(text) && !/,\s*\d{3,4}P\s*,/i.test(text)) return text;
    for (const part of text.split(',')) {
      const p = part.trim();
      if (playScheme(p) !== 'http') return p;
      if (/^https?:\/\//i.test(p)) return p;
    }
    const hit = text.match(/https?:\/\/[^\s]+/i);
    if (hit) return hit[0];
  }
  return '';
}

export class CatVodAdapter extends BaseAdapter {
  /** 播放地址是 token 不是直链，必须由本服务换链 */
  wrapPlay = true;

  async init() {
    const raw = this.source.raw && typeof this.source.raw === 'object' ? this.source.raw : {};
    this.hostId = String(raw.hostId || raw.host || this.source.hostId || '');
    this.key = String(raw.key || this.source.key || '');
    if (!this.hostId || !this.key) {
      throw new AppError(ErrorCode.BAD_REQUEST, `猫源缺少 hostId/key：${this.id}`, 400);
    }
    this.sites = null;
    this.ready = true;
    // 猫源的 home/category 有时只给 `msearch:<内部id>`，详情接口却不认这个前缀。
    // 记住 id→标题，详情失败时用标题回搜一次，避免整条源被判 404。
    this._titles = new Map();
  }

  capabilities() {
    // 猫源清单里 site.searchable === false 表示站方明确没有搜索入口；
    // 以前固定 true，会把这类源声明成可搜索，壳子点进去永远空白。
    return {
      home: true,
      category: true,
      search: this.source.raw?.searchable !== false,
      detail: true,
      toc: false,
      content: false,
      play: true
    };
  }

  get hosts() {
    const hosts = getCatHosts();
    if (!hosts) throw new AppError(ErrorCode.INTERNAL, '猫源宿主未初始化', 500);
    return hosts;
  }

  async #client() {
    const host = await this.hosts.ensure(this.hostId);
    return host.clientForKey(this.key);
  }

  async home() {
    const client = await this.#client();
    let data = {};
    try {
      data = await client.home();
    } catch (err) {
      // 站点首页挂了不代表分类也拿不到，往下兜一层
      this.logger?.warn?.('猫源首页失败', { source: this.id, err: err.message });
    }
    const classes = (data.class || [])
      .map((c) => ({ id: String(c.type_id ?? c.id ?? ''), name: String(c.type_name ?? c.name ?? '') }))
      .filter((c) => c.id && c.name);
    const items = (data.list || []).map((v) => this.#toMedia(v));
    const filters = parseFilters(data.filters);
    return makeHome({ classes, items, filters });
  }

  async category({ classId, page = 1, extend } = {}) {
    if (!classId) throw new AppError(ErrorCode.BAD_REQUEST, '缺少分类 class', 400);
    const client = await this.#client();
    const data = await client.category({ id: classId, page, extend: normalizeExtend(extend) });
    const items = (data.list || []).map((v) => this.#toMedia(v));
    const pageCount = Number(data.pagecount || data.total_page || 0) || Number(page) || 1;
    return makeList({ items, page: Number(page) || 1, pageCount });
  }

  async search({ keyword = '', page = 1 } = {}) {
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);
    const client = await this.#client();
    const data = await client.search({ keyword: wd, page });
    const items = (data.list || []).map((v) => this.#toMedia(v));
    const pageCount = Number(data.pagecount || data.total_page || 0) || Number(page) || 1;
    return makeList({ items, page: Number(page) || 1, pageCount });
  }

  async detail({ id } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少影片 id', 400);
    const client = await this.#client();
    const original = String(id);
    const title = this._titles.get(original) || '';
    const fetchDetail = async (vodId) => client.detail({ id: vodId });
    let data = null;
    let lastErr = null;

    try {
      data = await fetchDetail(original);
    } catch (err) {
      lastErr = err;
    }

    // 1) 去掉 `msearch:` 之类的前缀再试
    const alt = original.includes(':') ? original.split(':').pop() : '';
    if (!(data?.list || [])[0] && alt && alt !== original) {
      try {
        data = await fetchDetail(alt);
      } catch (err) {
        lastErr = err;
      }
    }

    // 2) 仍没有详情就用标题回搜一次（猫源内部 id 不是站点 vod_id 时只能这样找）
    if (!(data?.list || [])[0] && title) {
      try {
        const found = await client.search({ keyword: title, page: 1 });
        const list = found.list || [];
        // 只接受片名确实对得上的结果。猫源搜索会夹带专题/网盘/配置入口，
        // 旧代码把 list[0] 当结果，会把《观影|4K》的详情解析成「夸克网盘」，
        // 然后报「详情里没有播放目标」，看起来像源坏，实际是搜错了条目。
        const norm = (x) => String(x || '').replace(/\s+/g, '').toLowerCase();
        const want = norm(title);
        const exact =
          list.find((x) => norm(x.vod_name ?? x.name ?? '') === want) ||
          list.find((x) => norm(x.vod_name ?? x.name ?? '').includes(want) || want.includes(norm(x.vod_name ?? x.name ?? '')));
        const foundId = exact ? String(exact.vod_id ?? exact.id ?? '') : '';
        if (foundId && foundId !== original && foundId !== alt) data = await fetchDetail(foundId);
      } catch (err) {
        lastErr = err;
      }
    }

    let raw = (data?.list || [])[0];
    if (!raw) {
      if (lastErr instanceof AppError) throw lastErr;
      throw new AppError(ErrorCode.NOT_FOUND, `未找到影片：${id}`, 404);
    }
    const media = this.#toMedia(raw);
    const lines = media.extra?.lines || [];
    return makeDetail({
      ...media,
      id: String(media.id || id),
      chapters: [],
      lines,
      playFrom: lines.map((l) => l.name).join(',')
    });
  }

  async play({ id, flag } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少播放 id', 400);
    if (playScheme(id) !== 'http') return makePlay({ url: String(id), parse: 0, headers: {} });
    const client = await this.#client();
    const data = await client.play({ id, flag });
    const url = pickCatPlayUrl(data.url ?? data.playUrl ?? data.play_url ?? data.urlList);
    if (!url) throw new AppError(ErrorCode.UPSTREAM_HTTP, '猫源未返回播放地址', 502);
    const headers = {};
    const h = data.header || data.headers;
    if (typeof h === 'string' && h.trim()) {
      for (const line of h.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
    } else if (h && typeof h === 'object') {
      Object.assign(headers, h);
    }
    return makePlay({
      url,
      parse: Number(data.parse) || 0,
      headers: Number(data.parse) ? {} : headers
    });
  }

  #toMedia(v = {}) {
    const id = String(v.vod_id ?? v.id ?? '');
    const title = String(v.vod_name ?? v.name ?? id);
    if (id && title) {
      if (!this._titles) this._titles = new Map();
      if (this._titles.size > 500) this._titles.clear();
      this._titles.set(id, title);
    }
    const from = String(v.vod_play_from ?? '');
    const playUrl = String(v.vod_play_url ?? '');
    const lines = from || playUrl ? parsePlayStrings(from, playUrl) : [];
    return makeMedia({
      id,
      sourceId: this.id,
      title,
      cover: resolveUrl('', v.vod_pic ?? v.pic ?? ''),
      intro: stripHtml(v.vod_content ?? v.des ?? v.intro ?? ''),
      kind: v.type_name ?? v.type ?? '',
      remarks: v.vod_remarks ?? v.note ?? '',
      year: v.vod_year ?? v.year ?? '',
      area: v.vod_area ?? v.area ?? '',
      updatedAt: v.vod_time ?? v.vod_notes ?? '',
      lastChapter: v.vod_remarks ?? '',
      tags: String(v.vod_class ?? v.vod_tag ?? '')
        .split(/[,/]/)
        .map((s) => s.trim())
        .filter(Boolean),
      extra: { raw: v, playFrom: from, lines }
    });
  }
}

function normalizeExtend(extend) {
  if (!extend) return {};
  if (typeof extend === 'string') {
    try {
      return JSON.parse(extend);
    } catch {
      return {};
    }
  }
  return typeof extend === 'object' ? extend : {};
}

function parseFilters(input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  for (const [id, values] of Object.entries(input)) {
    if (!Array.isArray(values)) continue;
    const list = values
      .map((v) => ({ id: String(v.n ?? v.name ?? v.v ?? v.value ?? ''), name: String(v.n ?? v.name ?? v.v ?? '') }))
      .filter((v) => v.id);
    if (list.length) out.push({ id, name: id, values: list });
  }
  return out;
}

export default CatVodAdapter;
