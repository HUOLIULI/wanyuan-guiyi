/**
 * 频道：源管理只保留「纯净(pure)」与「成人(adult)」两个出口。
 *
 * 设计约束（照着实机踩过的坑定）：
 *   1. 判错的代价不对称 —— 成人源漏进纯净出口是事故，纯净源被误判成人只是少看见一个源。
 *      所以规则只认「硬信号」，命中即成人；模糊的一律留纯净，人工可覆盖。
 *   2. 频道不是一次性的导入标签，而是出口闸门 —— 成人模块没开，成人出口直接 403，
 *      不是「查出来空列表」。壳子那边看到空列表只会以为源挂了。
 *   3. 显式声明永远赢：导入时带 channel、管理台改过、模块声明了频道，都不再走关键词猜。
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from '../core/atomic.js';
import { AppError, ErrorCode } from '../core/errors.js';

export const CHANNEL = { PURE: 'pure', ADULT: 'adult' };
/** 对外可用的出口：纯净、成人。all 只给管理台看，不给壳子。 */
export const OUTLETS = [CHANNEL.PURE, CHANNEL.ADULT];

export function normalizeChannel(value, fallback = CHANNEL.PURE) {
  const v = String(value || '').trim().toLowerCase();
  if (['adult', 'r18', 'nsfw', 'h', '成人'].includes(v)) return CHANNEL.ADULT;
  if (['pure', 'safe', 'normal', 'clean', '纯净', '常规'].includes(v)) return CHANNEL.PURE;
  return fallback;
}

/**
 * 成人硬信号。分三档，任何一档命中都算成人：
 *   站点（域名最可信）> 名称/分组里的强词 > 源规则里出现成人站点域名。
 * 这里刻意不写「少女 / 人妻 / 反差」这类词：它们在正经书源标题里也常见，
 * 放进纯净出口会误伤一大片。要更严的用户在 config/channels.json 里自己加。
 */
export const ADULT_HOSTS = [
  'missav', 'javbus', 'javdb', 'jav321', 'supjav', 'javgg', 'av01', 'avple', '18av',
  '91porn', '91av', 'pornhub', 'xvideos', 'xhamster', 'xnxx', 'spankbang',
  'hanime', 'hitomi', 'nhentai', 'e-hentai', 'exhentai', 'asmr.one', 'asmrgay',
  'onlyfans', 'fansly', 'chaturbate', 'stripchat', 'cam4', 'camwhores', 'camsoda',
  'brazzers', 'blacked', 'realitykings', 'bangbros', 'naughtyamerica',
  'dlsite', 'fc2', 'fanza', 'mgstage', 'caribbeancom', '1pondo',
  'tokyohot', 'hotav', 'avmoo', 'sehuatang', 't66y',
  // 禁漫/绅士一类站点：镜像域名多，按主标签登记
  'jmtt', 'jmtt1', 'jmtt2', 'jmtt3', '18comic', 'wnacg', 'misskon',
  // PO18 一类站点：域名标签本身就是硬信号，不能只看书名判断
  'po18', 'po18dd', 'po18xs', 'po18casa'
];

/** 中文强信号：中文没有词边界，直接包含判断。 */
export const ADULT_CJK = [
  '18禁', '十九禁', '成人', '里番', '裏番', '无修', '無修', 'h版', '福利', '情色', '色情',
  '黄片', '三级片', '麻豆', '蜜桃', '果冻传媒', '天美传媒', '星空传媒', 'av女优', '女优',
  '裸聊', '裸舞', '约炮', '楼凤', '吃瓜', '黑料', '反差婊', '涩涩', '无码', '無碼', '有码',
  '🔞', '18+', '成人动漫', '成人漫画', '成人小说',
  'javbus', 'javdb', 'missav', '91porn', '禁漫', 'nhentai', 'po18',
  '紳士漫畫', '绅士漫画', '老色逼', '黄色仓库'
];

/**
 * 英文强信号：必须整词匹配。
 * 这里踩过坑：第一版用了 includes('jav')，结果 `javascript` 命中，
 * 一口气把 21 个正经书源判进了成人出口（世界名著网、鬼吹灯都在里面）。
 * 英文一律走词边界，宁可漏判也不误判。
 */
const ADULT_EN_RE = /\b(jav|porn|nsfw|xxx|hentai|onlyfans|fansly|r18|milf|camgirl|erotic|lewd|pussy|cock|adult\s*video|a片)\b/i;

/** 从 URL 里取主机名，取不到就返回空串。 */
function hostnameOf(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    return new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 判断一个主机名是不是成人站（按域名片段匹配，前后允许 . 或结束）。 */
export function isAdultHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return false;
  // 只认「某一级标签正好等于」：missavv.com 不该因为包含 missav 就被判成人，
  // 反过来 missav.com / cdn.missav.com 都能中。
  const labels = h.split('.');
  return ADULT_HOSTS.some((frag) => labels.includes(frag));
}

/** 判断一段文本（名称/分组）里有没有成人硬信号。 */
export function looksAdult(text) {
  const s = String(text || '');
  if (!s) return false;
  const lower = s.toLowerCase();
  for (const word of ADULT_CJK) if (lower.includes(word)) return true;
  if (ADULT_EN_RE.test(s)) return true;
  return false;
}

/** 收集注册项里所有 URL，用于域名判定。 */
export function urlsOf(entry = {}) {
  const raw = entry.raw && typeof entry.raw === 'object' ? entry.raw : {};
  return [
    entry.url,
    entry.origin,
    raw.bookSourceUrl,
    raw.rssSourceUrl,
    raw.rssUrl,
    raw.sourceUrl,
    raw.api
  ].filter((x) => typeof x === 'string' && x.trim());
}

/**
 * 分类依据只认三样，顺序即优先级：
 *   1. 域名（最可信，命中即成人）
 *   2. 名称/分组里的中文强词（次可信）
 *   3. 脚本源头部 4KB 注释里的整词英文信号（最后兜底）
 * 注释里出现「不支持 H 站」这种否定句也会命中——这是刻意的：宁可多藏一个源。
 */
export function signalsOf(entry = {}) {
  const raw = entry.raw;
  const parts = [entry.name, entry.group, entry.id];
  if (raw && typeof raw === 'object') {
    parts.push(raw.bookSourceName, raw.rssSourceName, raw.sourceName, raw.name, raw.bookSourceGroup);
  } else if (typeof raw === 'string') {
    parts.push(String(raw).slice(0, 4096));
  }
  return parts.filter(Boolean).map(String).join('\n');
}

/** 纯函数版分类：覆盖表 > 显式 channel > 域名 > 名称信号 > 模块频道 > 纯净。 */
export function classifyChannel(entry = {}, { overrides = {}, moduleChannel = '', force = false } = {}) {
  // 人工覆盖必须压过源里写死的 channel：否则管理台改判后，一同步/重导入又被旧值顶回去。
  const id = entry.id ? String(entry.id) : '';
  if (id && overrides[id]) return normalizeChannel(overrides[id]);
  const declared = entry.channel ? normalizeChannel(entry.channel) : '';
  // 显式 adult 永远保留；但显式 pure 不能压过硬信号。
  // 导入器会给所有新源先打一个 pure 默认章，如果这里让 pure 优先，
  // 「🔞禁漫」「黄色仓库」这类源会直接漏进纯净 T4。
  if (declared === CHANNEL.ADULT) return CHANNEL.ADULT;
  if (urlsOf(entry).some((u) => isAdultHost(hostnameOf(u)))) return CHANNEL.ADULT;
  if (looksAdult(signalsOf(entry))) return CHANNEL.ADULT;
  if (declared) return declared;
  if (moduleChannel) return normalizeChannel(moduleChannel);
  return CHANNEL.PURE;
}

/**
 * 频道服务：持出口开关、覆盖表、统计，给注册表/网关/T4/管理台共用一份真相。
 * 圣人出口开关由模块宿主写入（圣人模块启用=开），也可以在 config/channels.json 里强制关。
 * 注意：内部 channel id 仍是 `adult`，判定词也保留真实内容信号，只有展示名换成「圣人」。
 */
export class ChannelService {
  constructor({ configDir = 'config', logger = null } = {}) {
    this.configDir = configDir;
    this.logger = logger;
    this.file = path.join(configDir, 'channels.json');
    this.state = {
      // 纯净出口默认常开且不允许关：关了等于整个服务没源可用
      pure: { enabled: true, label: '纯净' },
      adult: { enabled: false, label: '圣人', locked: false, reason: '未启用圣人模块' },
      overrides: {},
      extraHosts: [],
      extraWords: []
    };
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.state = {
        ...this.state,
        ...raw,
        pure: { ...this.state.pure, ...(raw.pure || {}), enabled: true },
        adult: { ...this.state.adult, ...(raw.adult || {}) },
        overrides: raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {}
      };
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger?.warn('读取频道配置失败，按默认纯净模式运行', { err: err.message });
    }
    return this;
  }

  async save() {
    await fs.mkdir(this.configDir, { recursive: true });
    await writeJsonAtomic(this.file, this.state);
  }

  /** 打开/关闭圣人出口。reason 会原样展示在管理台，方便排查「为什么 403」。 */
  async setAdult(enabled, reason = '') {
    this.state.adult.enabled = Boolean(enabled);
    this.state.adult.reason = reason || (enabled ? '已启用' : '未启用');
    await this.save();
    this.logger?.info(`圣人出口${enabled ? '已打开' : '已关闭'}`, { reason: this.state.adult.reason });
    return this.state.adult;
  }

  isOpen(channel) {
    const ch = normalizeChannel(channel);
    if (ch === CHANNEL.PURE) return true;
    return Boolean(this.state.adult.enabled);
  }

  /** 出口闸门：圣人出口没开时抛 403，让壳子和用户看到明确原因。 */
  assertOpen(channel) {
    const ch = normalizeChannel(channel);
    if (this.isOpen(ch)) return true;
    throw new AppError(
      ErrorCode.FORBIDDEN,
      `圣人出口未启用：${this.state.adult.reason || '请先在管理台启用圣人模块'}`,
      403
    );
  }

  /** 给注册项打频道（幂等）。 */
  attach(entry, { moduleChannel = '', force = false } = {}) {
    if (!entry) return entry;
    entry.channel = classifyChannel(entry, { overrides: this.state.overrides, moduleChannel, force });
    return entry;
  }

  /** 规则改了就重判一遍：只重判「没有人工覆盖、也不是模块装进来的」源。 */
  async reclassify(registry) {
    let changed = 0;
    for (const entry of registry.list()) {
      if (entry.module) continue;
      if (this.state.overrides[entry.id]) {
        if (entry.channel !== this.state.overrides[entry.id]) {
          entry.channel = this.state.overrides[entry.id];
          changed += 1;
        }
        continue;
      }
      const before = entry.channel;
      this.attach(entry, { force: true });
      if (entry.channel !== before) changed += 1;
    }
    if (changed) await registry.save();
    return changed;
  }

  async override(sourceId, channel) {
    const id = String(sourceId || '').trim();
    if (!id) throw new AppError(ErrorCode.BAD_REQUEST, '缺少源 id', 400);
    const ch = normalizeChannel(channel, '');
    if (!ch) throw new AppError(ErrorCode.BAD_REQUEST, '频道只能是 pure 或 adult', 400);
    this.state.overrides[id] = ch;
    await this.save();
    return { id, channel: ch };
  }

  async clearOverride(sourceId) {
    delete this.state.overrides[String(sourceId || '').trim()];
    await this.save();
  }

  /** 过滤出口。channel=all 只在管理台用，不做闸门（它自己要看到全部）。 */
  filter(entries, channel) {
    const ch = String(channel || '').toLowerCase();
    if (!ch || ch === 'all') return entries;
    const want = normalizeChannel(ch, '');
    if (!want) return entries;
    return entries.filter((e) => normalizeChannel(e.channel) === want);
  }

  stats(entries = []) {
    const out = { pure: 0, adult: 0, total: entries.length, enabled: { pure: true, adult: Boolean(this.state.adult.enabled) } };
    for (const e of entries) {
      // 没打过章的源（老数据、外部临时条目）当场判一次，别把成人源算进纯净数
      const ch = e.channel ? normalizeChannel(e.channel) : classifyChannel(e, { overrides: this.state.overrides });
      out[ch] += 1;
    }
    return out;
  }

  /** 管理台/接口用的快照。 */
  snapshot() {
    return {
      pure: { ...this.state.pure, enabled: true },
      adult: { ...this.state.adult },
      overrides: { ...this.state.overrides }
    };
  }
}
