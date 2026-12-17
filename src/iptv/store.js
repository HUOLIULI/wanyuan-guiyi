/**
 * IPTV 源管理：拉列表 → 解析 → 存 → 测速 → 排序输出。
 *
 * 和源仓库的区别：这里不做任何「转换」。直播列表就是 txt/m3u 两种文本，
 * 壳子和播放器认的就是这两个，转成 T4 反而多一跳、还丢分组和台标。
 * 这一层只干三件事：把多个上游合成一份、按实测速度排序、给出稳定地址。
 */
import fs from 'node:fs/promises';
import { writeJsonAtomic } from '../core/atomic.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { parsePlaylist, groupItems, normalizeStreamUrl } from './parse.js';
import { probeStream, compareProbe, isFfmpegUrl } from './probe.js';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const PROBE_TTL = 6 * 3600 * 1000; // 6 小时内同一条线路不重复测

export class IptvManager {
  constructor({ configDir = 'config', logger = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    this.file = path.join(configDir, 'iptv.json');
    this.state = { version: 1, sources: [], probes: {} };
    this.task = null; // 后台测速任务
    this.syncing = new Map();
  }

  async load() {
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const data = JSON.parse(raw);
      this.state = {
        version: data.version || 1,
        sources: Array.isArray(data.sources) ? data.sources : [],
        probes: data.probes && typeof data.probes === 'object' ? data.probes : {}
      };
    } catch {
      this.state = { version: 1, sources: [], probes: {} };
    }
    await this.migrate();
    return this;
  }

  /** 老数据自愈：早期解析把 "xxx.m3u8?" 的裸问号留下了，会让同一线路算成两条 */
  async migrate() {
    let dirty = false;
    for (const s of this.state.sources) {
      for (const it of s.items || []) {
        const fixed = normalizeStreamUrl(it.url);
        if (fixed && fixed !== it.url) {
          it.url = fixed;
          dirty = true;
        }
      }
    }
    if (dirty) {
      // 探针结果按 url 存，url 变了旧键就没用了
      const alive = new Set(this.state.sources.flatMap((s) => (s.items || []).map((i) => i.url)));
      for (const k of Object.keys(this.state.probes)) if (!alive.has(k)) delete this.state.probes[k];
      await this.save().catch(() => {});
    }
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeJsonAtomic(this.file, this.state, { backup: true });
  }

  // ---------------- 源 ----------------

  listSources() {
    return this.state.sources.map((s) => this.sourceSummary(s));
  }

  sourceSummary(s) {
    const items = s.items || [];
    const names = new Set(items.map((i) => `${i.group}\u0000${i.name}`));
    const urls = items.map((i) => i.url);
    let ok = 0;
    let sum = 0;
    let best = null;
    for (const u of urls) {
      const p = this.state.probes[u];
      if (p?.ok) {
        ok += 1;
        if (Number.isFinite(p.kbps)) sum += p.kbps;
        if (!best || compareProbe({ probe: p }, { probe: best }) < 0) best = p;
      }
    }
    const speeds = urls.map((u) => this.state.probes[u]).filter((p) => p?.ok && Number.isFinite(p.kbps));
    return {
      id: s.id,
      name: s.name,
      url: s.url,
      enabled: s.enabled !== false,
      kind: s.kind || 'auto',
      lastSync: s.lastSync || '',
      error: s.error || '',
      lines: urls.length,
      channels: names.size,
      probed: urls.filter((u) => this.state.probes[u]).length,
      alive: ok,
      avgKbps: speeds.length ? Math.round(speeds.reduce((a, p) => a + p.kbps, 0) / speeds.length) : null,
      bestKbps: best && Number.isFinite(best.kbps) ? best.kbps : null
    };
  }

  find(id) {
    return this.state.sources.find((s) => s.id === id) || null;
  }

  /** 拉一个上游列表并解析；失败不写库，把错误回给调用方 */
  async fetchUpstream(url, { timeout = 20000 } = {}) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) throw new Error('地址必须是 http(s) 开头');
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), timeout);
    try {
      const res = await fetch(u, {
        headers: { 'User-Agent': UA, Accept: '*/*' },
        redirect: 'follow',
        signal: ac.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = parsePlaylist(text, { baseUrl: u });
      if (!parsed.items.length) throw new Error('没解析出频道（不是 m3u，也不是 txt 分组格式）');
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  async addSource({ url, name = '', enabled = true } = {}) {
    const parsed = await this.fetchUpstream(url);
    const finalUrl = String(url).trim();
    // 同一地址重复添加就当刷新，别堆一堆一样的
    const exist = this.state.sources.find((s) => s.url === finalUrl);
    const id = exist?.id || `iptv-${crypto.randomUUID().slice(0, 8)}`;
    const rec = {
      id,
      name: String(name || exist?.name || guessName(finalUrl)).trim(),
      url: finalUrl,
      enabled: enabled !== false,
      kind: parsed.kind,
      lastSync: new Date().toISOString(),
      error: '',
      items: parsed.items
    };
    if (exist) Object.assign(exist, rec);
    else this.state.sources.push(rec);
    await this.save();
    this.logger?.info?.('IPTV 源已入库', { id, name: rec.name, lines: parsed.items.length, kind: parsed.kind });
    return this.sourceSummary(rec);
  }

  async refresh(id) {
    const s = this.find(id);
    if (!s) throw new Error(`IPTV 源不存在：${id}`);
    this.syncing.set(id, true);
    try {
      const parsed = await this.fetchUpstream(s.url);
      s.items = parsed.items;
      s.kind = parsed.kind;
      s.lastSync = new Date().toISOString();
      s.error = '';
      await this.save();
      return this.sourceSummary(s);
    } catch (err) {
      s.error = String(err.message || err);
      await this.save();
      throw err;
    } finally {
      this.syncing.delete(id);
    }
  }

  async refreshAll() {
    const out = [];
    for (const s of this.state.sources) {
      try {
        out.push(await this.refresh(s.id));
      } catch (err) {
        out.push({ id: s.id, error: String(err.message || err) });
      }
    }
    return out;
  }

  async remove(id) {
    const idx = this.state.sources.findIndex((s) => s.id === id);
    if (idx < 0) throw new Error(`IPTV 源不存在：${id}`);
    this.state.sources.splice(idx, 1);
    await this.save();
    return { removed: id };
  }

  async setEnabled(id, enabled) {
    const s = this.find(id);
    if (!s) throw new Error(`IPTV 源不存在：${id}`);
    s.enabled = Boolean(enabled);
    await this.save();
    return this.sourceSummary(s);
  }

  // ---------------- 频道 ----------------

  /**
   * 合并所有启用源的频道。同名同组的线路并到一起（播放器按同名当多线路），
   * 每条线路带上最近一次测速结果。
   */
  channels({ sourceId = '', group = '', q = '' } = {}) {
    const pools = new Map();
    for (const s of this.state.sources) {
      if (s.enabled === false) continue;
      if (sourceId && s.id !== sourceId) continue;
      for (const it of s.items || []) {
        // iptv-org 这类列表分组写 "Undefined"，原样显示就是一堆 Undefined
        const grp = normalizeGroup(it.group);
        // 按台名合并，不按「分组+台名」：同名台在两个上游常常落在不同分组
        // （浙江卫视 既在「卫视频道」也在「浙江」），按分组分会出两张一模一样的卡。
        const key = normKey(it.name);
        if (!pools.has(key)) {
          pools.set(key, {
            group: grp, name: it.name, logo: it.logo || '', sourceIds: new Set(),
            lines: [], groups: new Map(), seq: pools.size
          });
        }
        const ch = pools.get(key);
        if (!ch.logo && it.logo) ch.logo = it.logo;
        ch.sourceIds.add(s.id);
        ch.groups.set(grp, (ch.groups.get(grp) || 0) + 1);
        if (!ch.lines.some((l) => l.url === it.url)) {
          ch.lines.push({ url: it.url, probe: this.state.probes[it.url] || null, sourceId: s.id });
        }
      }
    }

    let list = [...pools.values()].map((ch) => {
      ch.lines.sort(compareProbe);
      const best = ch.lines[0]?.probe || null;
      return {
        // 分组选「信息量最大的那个」：能进 央视频道/卫视频道 就不显示成「未分组」
        group: pickGroup(ch.groups),
        seq: ch.seq,
        name: ch.name,
        logo: ch.logo,
        sources: [...ch.sourceIds],
        lines: ch.lines,
        best,
        alive: ch.lines.filter((l) => l.probe?.ok).length,
        bestKbps: best && best.ok && Number.isFinite(best.kbps) ? best.kbps : null,
        bestTtfb: best && best.ok && Number.isFinite(best.ttfb) ? best.ttfb : null
      };
    });

    list.sort(compareChannel);
    if (group) list = list.filter((c) => c.group === group);
    if (q) {
      const k = String(q).toLowerCase();
      list = list.filter((c) => c.name.toLowerCase().includes(k) || c.group.toLowerCase().includes(k));
    }
    return list;
  }

  stats() {
    const srcs = this.state.sources;
    const all = this.channels();
    const lines = all.reduce((n, c) => n + c.lines.length, 0);
    const aliveLines = all.reduce((n, c) => n + c.alive, 0);
    return {
      sources: srcs.length,
      sourceCount: srcs.length,
      enabled: srcs.filter((s) => s.enabled !== false).length,
      channels: all.length,
      groups: new Set(all.map((c) => c.group)).size,
      lines,
      aliveLines,
      probed: Object.keys(this.state.probes).length,
      // 最后一条探针的时间：重启后 task 没了，但「上次什么时候测的」用户还是得知道
      lastProbeAt: Object.values(this.state.probes).reduce((n, p) => Math.max(n, p?.ts || 0), 0),
      task: this.task ? { ...this.task } : null
    };
  }

  // ---------------- 测速 ----------------

  /**
   * 批量测速。默认只测还没测过或结果过期的线路，force 才全部重测。
   * background=true 时立刻返回，进度从 task 里读。
   */
  async probe({ ids = [], force = false, limit = 0, concurrency = 8, background = false, timeout = 4000 } = {}) {
    if (this.task?.running && !background) {
      // 已有一个在跑：别并发两批，串行叠加会把目标站打挂
      return { ...this.task, reused: true };
    }
    const urls = [];
    const seen = new Set();
    for (const s of this.state.sources) {
      if (s.enabled === false) continue;
      if (ids.length && !ids.includes(s.id)) continue;
      for (const it of s.items || []) {
        // ffmpeg 协议（rtmp/rtsp/...）用 HTTP 测不了，留在「未测」档，别记成死链
        if (isFfmpegUrl(it.url)) continue;
        if (seen.has(it.url)) continue;
        seen.add(it.url);
        if (!force) {
          const p = this.state.probes[it.url];
          if (p && Date.now() - (p.ts || 0) < PROBE_TTL) continue;
        }
        urls.push(it.url);
      }
    }
    const queue = limit > 0 ? urls.slice(0, limit) : urls;
    const task = {
      running: true,
      total: queue.length,
      done: 0,
      ok: 0,
      failed: 0,
      startedAt: Date.now(),
      finishedAt: 0,
      current: ''
    };
    this.task = task;

    const run = async () => {
      let cursor = 0;
      const workers = Array.from({ length: Math.max(1, Math.min(concurrency, 16)) }, async () => {
        while (cursor < queue.length) {
          const url = queue[cursor++];
          task.current = url;
          const res = await probeStream(url, { timeout });
          this.state.probes[url] = { ...res, ts: Date.now() };
          task.done += 1;
          if (res.ok) task.ok += 1;
          else task.failed += 1;
        }
      });
      await Promise.all(workers);
      task.running = false;
      task.finishedAt = Date.now();
      task.current = '';
      // 只留还在用的线路，删掉的源不要把探针数据一直堆在文件里
      const live = new Set();
      for (const s of this.state.sources) for (const it of s.items || []) live.add(it.url);
      for (const u of Object.keys(this.state.probes)) {
        if (!live.has(u)) delete this.state.probes[u];
        // 旧版本把 ffmpeg 协议记成「非 http(s) 地址」，升级后清掉
        else if (isFfmpegUrl(u) || this.state.probes[u]?.error === '非 http(s) 地址') delete this.state.probes[u];
      }
      await this.save();
      this.logger?.info?.('IPTV 测速完成', { total: task.total, ok: task.ok, failed: task.failed });
    };

    if (background) {
      run().catch((err) => {
        task.running = false;
        task.error = String(err.message || err);
      });
      return { started: true, ...task };
    }
    await run();
    return { ...task };
  }

  probeStatus() {
    return this.task ? { ...this.task } : { running: false, total: 0, done: 0 };
  }

  // ---------------- 输出 ----------------

  /** order=speed 按实测速度，order=name 回到上游列表的原始台序 */
  ordered({ order = 'speed', sourceId = '', group = '' } = {}) {
    const list = this.channels({ sourceId, group });
    if (order !== 'name') return list.map((c) => ({ ...c, group: c.group }));
    return [...list].sort((a, b) => a.seq - b.seq).map((c) => ({ ...c, group: c.group }));
  }

  /**
   * 生成 txt（DIYP / TVBox 口径）。
   * order=speed：组内按最快线路速度降序（默认）；order=name：保持源里的原始顺序。
   */
  buildTxt({ order = 'speed', sourceId = '', group = '', only = '' } = {}) {
    const grouped = groupItems(this.ordered({ order, sourceId, group }));
    const blocks = [];
    for (const g of grouped) {
      const lines = [`${g.group},#genre#`];
      for (const ch of g.items) {
        // only=ok：只留实测能连的线路。公开源可用率一成多，壳子里翻十个死九个很难看，
        // 但也不能默认砍——用户还要拿备线兜底，所以做成显式开关。
        const list = only === 'ok' ? ch.lines.filter((l) => l.probe?.ok === true) : ch.lines;
        for (const l of list) lines.push(`${ch.name},${l.url}`);
      }
      if (lines.length > 1) blocks.push(lines.join('\n'));
    }
    return blocks.join('\n\n') + (blocks.length ? '\n' : '');
  }

  /** 生成 m3u（Kodi / PotPlayer / 手机播放器口径） */
  buildM3u({ order = 'speed', sourceId = '', group = '', only = '' } = {}) {
    const grouped = groupItems(this.ordered({ order, sourceId, group }));
    const out = ['#EXTM3U'];
    for (const g of grouped) {
      for (const ch of g.items) {
        const lines = only === 'ok' ? ch.lines.filter((l) => l.probe?.ok === true) : ch.lines;
        for (const l of lines) {
          const attrs = [`group-title="${g.group}"`];
          if (ch.logo) attrs.push(`tvg-logo="${ch.logo}"`);
          attrs.push(`tvg-name="${ch.name}"`);
          out.push(`#EXTINF:-1 ${attrs.join(' ')},${ch.name}`);
          out.push(l.url);
        }
      }
    }
    return out.join('\n') + '\n';
  }

  /** 目录页用：可选的分组清单 */
  groups(sourceId = '') {
    const map = new Map();
    for (const c of this.channels({ sourceId })) {
      map.set(c.group, (map.get(c.group) || 0) + 1);
    }
    return [...map.entries()].map(([name, count]) => ({ name, count }));
  }
}

/** 频道排序：最快的线路越靠前。全挂的沉底 */
export function compareChannel(a, b) {
  // 注意用 ?? 不用 ||：probe 为 null 是「没测过」，兜底成 {} 会被当成「测了不通」沉底
  const pa = a.lines?.[0]?.probe ?? null;
  const pb = b.lines?.[0]?.probe ?? null;
  return compareProbe({ probe: pa }, { probe: pb });
}

/** 分组名归一：占位值一律归到「未分组」，否则列表里会出现一排 Undefined */
export function normalizeGroup(raw) {
  const g = String(raw || '').trim();
  if (!g || /^(undefined|null|n\/?a|none|unknown|other)$/i.test(g)) return '未分组';
  return g;
}

function guessName(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return decodeURIComponent(base).replace(/\.(txt|m3u|m3u8|json)$/i, '') || u.hostname;
  } catch {
    return 'IPTV 源';
  }
}

/** 台名归一：只用于合并，不改变展示名 */
function normKey(name) {
  return String(name || '')
    .replace(/\s+/g, '')
    .replace(/[（(\[【].*?[）)\]】]/g, '')
    .toLowerCase();
}

/** 一个台可能出现在多个分组里，挑最能说明问题的那个 */
const GROUP_RANK = ['央视频道', '卫视频道', '港澳台', '地方频道'];
function pickGroup(groups) {
  const list = [...groups.entries()].sort((a, b) => b[1] - a[1]);
  const named = list.filter(([g]) => g !== '未分组');
  if (!named.length) return '未分组';
  for (const want of GROUP_RANK) {
    const hit = named.find(([g]) => g === want);
    if (hit) return hit[0];
  }
  return named[0][0];
}
