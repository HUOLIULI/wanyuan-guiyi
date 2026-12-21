/**
 * TVBox 影视接口适配器（JSON / XML 两种返回）。
 *
 * 协议：`?ac=list` 取分类，`?ac=detail&t=&pg=` 取列表，`?ac=detail&ids=` 取详情，
 *      `?wd=` 搜索。字段为 vod_*，线路用 `$$$`，选集用 `#`，名称与地址用 `$`。
 */
import { BaseAdapter } from '../base.js';
import { mergeHeaders } from '../../core/headers.js';
import { makeMedia, makeList, makeDetail, makePlay, makeHome } from '../../core/model.js';
import { resolvePlayPage } from '../../core/playpage.js';
import { AppError, ErrorCode } from '../../core/errors.js';
import { resolveUrl } from '../../core/text.js';
import { parseXml, parseXmlClasses, parseXmlVideos, parseXmlPageInfo } from './xml.js';
import { parsePlayStrings, stripHtml } from '../../core/vod.js';
import { sniffPlayable } from './sniff.js';
import { tvboxErrorMessage } from './errors.js';
import { playScheme } from '../../core/play-url.js';

export class TvBoxAdapter extends BaseAdapter {
  async init() {
    const raw = this.source.raw && typeof this.source.raw === 'object' ? this.source.raw : {};
    const site = raw.site || this.source.site || {};
    this.api = normalizeApi(this.source.url || raw.api || site.api || '');
    if (!/^https?:\/\//i.test(this.api)) {
      throw new AppError(ErrorCode.BAD_REQUEST, `TVBox 源缺少合法的 api 地址：${this.id}`, 400);
    }
    this.headers = mergeHeaders(site.header, this.source.headers);
    this.extendParams = {};
    this.client = this.createClient({ headers: this.headers, timeout: this.source.timeout });
    this.kind = /xml/i.test(site.ext || raw.ext || '') ? 'xml' : '';
    this.parse = Number(site.ext?.includes('parse') ? 1 : 0) || 0;
    this.ready = true;
  }

  capabilities() {
    return { home: true, category: true, search: true, detail: true, toc: false, content: false, play: true };
  }

  /** 组装上游 URL：保留 api 自带的固定参数，覆盖 ac/t/pg/wd/ids。 */
  buildUrl(params = {}) {
    const url = new URL(this.api);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') url.searchParams.delete(k);
      else url.searchParams.set(k, String(v));
    }
    if (params.ac === 'detail') {
      for (const [k, v] of Object.entries(this.extendParams)) {
        if (v !== '' && v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  async #get(params, { method = 'GET', body } = {}) {
    const url = this.buildUrl(params);
    const res = await this.client.request(url, { method, body });
    const text = res.text || '';
    if (!this.kind) this.kind = /^\s*</.test(text) ? 'xml' : 'json';
    if (this.kind === 'xml') {
      const doc = parseXml(text);
      return { kind: 'xml', doc, url: res.url, text };
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      if (/^\s*</.test(text)) {
        // 拿到的其实是网页（Cloudflare 挑战页、站点首页），不是接口回包，别硬当 XML 解
        if (/^\s*<!doctype html|^\s*<html|<title>[^<]*just a moment/i.test(text)) {
          throw new AppError(
            ErrorCode.UNSUPPORTED,
            '上游返回网页而非接口数据（多半被 WAF/Cloudflare 拦了）',
            502
          );
        }
        this.kind = 'xml';
        let doc;
        try {
          doc = parseXml(text);
        } catch (err) {
          // XML 都解析不了，说明回包不是这个接口该给的东西（WAF 拦截页、站点报错页）
          throw new AppError(
            ErrorCode.UNSUPPORTED,
            `上游回包不是合法 XML（${String(err?.message || err).slice(0, 60)}）`,
            502
          );
        }
        return { kind: 'xml', doc, url: res.url, text };
      }
      // 苹果 CMS 系站点常用一行纯文本拒绝请求（「暂不支持搜索」「IP 限制」之类）。
      // 这不是我们解析坏了，归到「上游不支持」，体检里才不会误判成源坏了。
      const plain = String(text || '').trim();
      if (plain && plain.length <= 80) {
        throw new AppError(ErrorCode.UNSUPPORTED, `上游拒绝：${plain}`, 400);
      }
      throw new AppError(ErrorCode.PARSE_ERROR, `上游返回不是合法 JSON：${url}`, 502);
    }
    return { kind: 'json', data, url: res.url, text };
  }

  async home() {
    const classes = [];
    let filters = [];
    try {
      const res = await this.#get({ ac: 'list' });
      if (res.kind === 'xml') {
        classes.push(...parseXmlClasses(res.doc));
      } else {
        const data = res.data || {};
        for (const c of data.class || []) {
          classes.push({ id: String(c.type_id ?? c.id ?? ''), name: String(c.type_name ?? c.name ?? '') });
        }
        filters = parseFilters(data.filters);
      }
    } catch (err) {
      this.logger?.warn('TVBox 分类获取失败', { source: this.id, err: err.message });
    }

    let items = [];
    let listErr = null;
    try {
      const latest = await this.#get({ ac: 'detail', pg: 1 });
      items = this.#mapList(latest).items;
    } catch (err) {
      /* 部分源不支持空分类取最新，忽略；但连分类都没拿到时不能装作「空站点」 */
      listErr = err;
    }
    const usable = classes.filter((c) => c.id && c.name);
    if (!usable.length && !items.length && listErr) throw listErr;
    return makeHome({ classes: usable, items, filters });
  }

  async category({ classId, page = 1, extend } = {}) {
    this.extendParams = normalizeExtend(extend);
    if (!classId) throw new AppError(ErrorCode.BAD_REQUEST, '缺少分类 class', 400);
    const res = await this.#get({ ac: 'detail', t: classId, pg: page, p: page });
    const { items, pageCount } = this.#mapList(res, page);
    return makeList({ items, page: Number(page) || 1, pageCount });
  }

  async search({ keyword = '', page = 1 } = {}) {
    const wd = String(keyword || '').trim();
    if (!wd) throw new AppError(ErrorCode.BAD_REQUEST, '缺少搜索关键词 wd', 400);
    const res = await this.#get({ ac: 'detail', wd, pg: page });
    const { items, pageCount } = this.#mapList(res, page);
    return makeList({ items, page: Number(page) || 1, pageCount });
  }

  async detail({ id } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少影片 id', 400);
    const res = await this.#get({ ac: 'detail', ids: id });
    const { items } = this.#mapList(res, 1);
    const vod = items[0];
    if (!vod) throw new AppError(ErrorCode.NOT_FOUND, `未找到影片：${id}`, 404);

    const lines = parsePlayLines(vod.extra?.raw || {});
    return makeDetail({
      ...vod,
      id: String(vod.id || id),
      chapters: [],
      lines,
      playFrom: lines.map((l) => l.name).join(',')
    });
  }

  async play({ id, flag } = {}) {
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少播放 id', 400);
    // 磁力/ed2k 是完整 URI，原样透传；拿去做 HTTP 嗅探只会误判成播放页。
    if (playScheme(id) !== 'http') return makePlay({ url: String(id), parse: 0, headers: {} });
    // 详情页已把每一集的真实地址放进 id；这里把线路信息一并返回给壳子
    const url = resolveUrl(this.api, id);
    // 地址是网页（站点自己的播放页）就让壳子走解析器，否则当直链播——判错过就是黑屏。
    // unknown 也按播放页算：无后缀地址多半就是播放页，判不明时交给壳子的解析器还有机会，
    // 直接当直链塞给 exo 就是一秒内 `t20 Source error`（真机日志里全是这个）。
    const kind = await sniffPlayable(url);
    if (kind === 'page' || kind === 'unknown') {
      // 播放页多半在脚本里写死了 m3u8。能抠出来就直接给直链：壳子少一跳，
      // 也不用赌它有没有对应的解析器（真机上 `jx=-` 就是没有）。
      const direct = await resolvePlayPage(url, { client: this.client });
      if (direct && direct !== url) {
        return makePlay({
          url: direct,
          parse: 0,
          // 回源时站点认 Referer，得给播放页而不是 m3u8 本身
          headers: { ...this.headers, Referer: url }
        });
      }
    }
    return makePlay({
      url,
      parse: kind === 'page' || kind === 'unknown' ? 1 : this.parse,
      headers: this.requestHeaders(url)
    });
  }

  requestHeaders(url) {
    return { ...this.headers, ...(url ? { Referer: url } : {}) };
  }

  #mapList(res, page = 1) {
    if (res.kind === 'xml') {
      const items = parseXmlVideos(res.doc).map((v) => this.#toMedia(v));
      const info = parseXmlPageInfo(res.doc);
      return { items, pageCount: info.pagecount || info.page || Number(page) };
    }
    const data = res.data || {};
    const list = data.list || data.data?.list || data.videos || [];
    // 有的聚合接口失败时也回 HTTP 200 / code:1，只在 msg 里写「搜索失败: …」。
    // 只看 list 为空会把这种失败当成功，源池体检也会误判成「可用」。
    const msg = tvboxErrorMessage(data);
    if (msg) throw new AppError(ErrorCode.UPSTREAM_HTTP, `上游提示：${msg}`, 502);
    const items = list.map((v) => this.#toMedia(v));
    const pageCount = Number(data.pagecount || data.pageCount || data.total_page || 0) || Number(page);
    return { items, pageCount };
  }

  #toMedia(v = {}) {
    const id = String(v.vod_id ?? v.id ?? v.video_id ?? '');
    const from = v.vod_play_from ?? v.play_from ?? '';
    const playUrl = v.vod_play_url ?? v.play_url ?? '';
    const lines = from || playUrl ? parsePlayStrings(from, playUrl) : [];
    return makeMedia({
      id,
      sourceId: this.id,
      title: v.vod_name ?? v.name ?? v.title ?? id,
      cover: resolveUrl(this.api, v.vod_pic ?? v.pic ?? ''),
      intro: stripHtml(v.vod_content ?? v.des ?? v.intro ?? ''),
      kind: v.type_name ?? v.type ?? '',
      remarks: v.vod_remarks ?? v.note ?? '',
      year: v.vod_year ?? v.year ?? '',
      area: v.vod_area ?? v.area ?? '',
      updatedAt: v.vod_time ?? v.dt ?? '',
      lastChapter: v.vod_remarks ?? '',
      tags: String(v.vod_class ?? v.class ?? '')
        .split(/[,/]/)
        .map((s) => s.trim())
        .filter(Boolean),
      extra: { raw: v, playFrom: from, lines }
    });
  }
}

function parsePlayLines(vod = {}) {
  return parsePlayStrings(vod.vod_play_from ?? '', vod.vod_play_url ?? '');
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
    out.push({
      id,
      name: id,
      values: values.map((v) => ({ id: String(v.n ?? v.name ?? v.v ?? ''), name: String(v.n ?? v.name ?? v.v ?? '') }))
    });
  }
  return out;
}

function normalizeApi(api) {
  const s = String(api || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return s;
}


export default TvBoxAdapter;
