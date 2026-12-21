/**
 * 分类字典：全局唯一一份。
 *
 * 合并进来的东西原本各有各的叫法——「接口」按文件夹分（听书/漫画/短剧/电台/影视/直播/网页/音源），
 * 「聚多多」按功能分，仓库拉来的源干脆没有分类。三套口径叠在一起就是「分类很杂」。
 *
 * 这里只认两件事：
 *   1. **源的一级分类（category）** 就是用户找内容时的第一反应：我要看片 / 听书 / 看漫画 / 听歌 / 看电视 / 读订阅 / 圣人。
 *      包、模块、引擎都只是来源，不参与一级分类。
 *   2. **模块的分组（group）** 是系统视角：内核、内容源、增强服务、设备插件、圣人专区。
 *
 * 一个源只属于一个 category、一个 pack；一个模块只属于一个 group。
 */
export const CATEGORIES = [
  { id: 'film', label: '影视 · 短剧', short: '影视', order: 10, media: ['video'], desc: 'CMS / T4 视频源，电影剧集与短剧同一类' },
  { id: 'book', label: '小说 · 书籍', short: '书籍', order: 15, media: ['novel', 'book'], desc: 'Legado 书源，文字阅读' },
  { id: 'audio', label: '听书 · 电台', short: '听书', order: 20, media: ['audio'], desc: '有声书与电台，都是「听」' },
  { id: 'comic', label: '漫画', short: '漫画', order: 30, media: ['comic'], desc: '图片型目录源' },
  { id: 'live', label: '直播', short: '直播', order: 40, media: ['live'], desc: 'IPTV / 直播列表' },
  { id: 'web', label: '网页 · 订阅', short: '网页', order: 50, media: ['web', 'rss'], desc: '网页规则源与 RSS 订阅' },
  { id: 'music', label: '音源', short: '音源', order: 60, media: ['music'], desc: '音乐脚本源与音源接口' },
  { id: 'adult', label: '圣人专区', short: '圣人', order: 90, media: ['video', 'comic'], desc: '只在圣人出口出现' }
];

export const MODULE_GROUPS = [
  { id: 'core', label: '内核', order: 10, desc: '拆不掉的部分：套件本体、源管理双出口' },
  { id: 'sources', label: '内容源', order: 20, desc: '按分类组织的源包' },
  { id: 'service', label: '增强服务', order: 30, desc: '独立子进程，通过 /m/<id>/ 接入' },
  // 下面三组只是「逻辑归组」：页面收成短剧/音乐/播放三块，
  // 底层仍保留独立模块和各自的上游仓库，不能为了少几张卡把进程硬并了。
  { id: 'drama', label: '短剧增强', order: 31, desc: '聚多多与红果网关，按主用/兜底分工' },
  { id: 'music', label: '音乐增强', order: 32, desc: 'LX 曲库与多平台音乐解析，前端统一入口' },
  { id: 'playback', label: '播放增强', order: 33, desc: '弹幕等旁路能力，挂了不影响主播放' },
  { id: 'plugin', label: '设备插件', order: 40, desc: '架构相关，只在对应设备上可用' },
  { id: 'adult', label: '圣人专区', short: '圣人', order: 90, desc: '默认关闭，出口独立' }
];

/** 来源包的显示名。包 id 是稳定的英文，页面不能直接把它甩给用户看。 */
export const PACK_LABELS = {
  tingshu: '听书',
  diantai: '电台',
  manhua: '漫画',
  duanju: '短剧',
  yingshi: '影视 · 常规',
  'yingshi-h': '影视 · H版',
  zhibo: '直播',
  wangye: '网页',
  yinyuan: '音源',
  repo: '源仓库',
  jdd: '聚多多',
  danmu: '弹幕',
  music: '音乐同步',
  adult: '圣人源'
};

export function packLabel(id) {
  return PACK_LABELS[String(id || '')] || String(id || '未标来源');
}

const CAT_BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));
const GROUP_BY_ID = new Map(MODULE_GROUPS.map((g) => [g.id, g]));

export function categoryOf(id) {
  return CAT_BY_ID.get(String(id || '')) || null;
}

/** 只接受分类字典里的 id；写错返回空串，出口不因错参数变成空配置。 */
export function categoryIdOf(raw) {
  const id = String(raw || '').trim().toLowerCase();
  return CAT_BY_ID.has(id) ? id : '';
}

export function groupOf(id) {
  return GROUP_BY_ID.get(String(id || '')) || null;
}

/** 分类 id → 显示名；不认识的原样返回，别把用户的旧数据吞掉。 */
export function categoryLabel(id) {
  return CAT_BY_ID.get(String(id || ''))?.label || String(id || '');
}

/** 表格里用的短名：类型列很窄，「影视 · 短剧 · video」会折成三行。 */
export function categoryShort(id) {
  return CAT_BY_ID.get(String(id || ''))?.short || categoryLabel(id);
}

/** 按媒体类型兜一个一级分类：仓库拉来的源没有包路径，只能靠 mediaType 归。 */
export function categoryFromMedia(mediaType) {
  const m = String(mediaType || '').toLowerCase();
  for (const cat of CATEGORIES) if (cat.media.includes(m)) return cat.id;
  return 'film';
}

/**
 * 从源文件路径推「包 + 分类」。
 * 只认 `collections/<一级目录>/<二级目录?>` 这个结构，推不出来返回空，让调用方走 mediaType 兜底。
 */
export const PACK_BY_DIR = {
  听书: { pack: 'tingshu', category: 'audio' },
  电台: { pack: 'diantai', category: 'audio' },
  漫画: { pack: 'manhua', category: 'comic' },
  短剧: { pack: 'duanju', category: 'film' },
  直播: { pack: 'zhibo', category: 'live' },
  网页: { pack: 'wangye', category: 'web' },
  音源: { pack: 'yinyuan', category: 'music' }
};

export function packFromOrigin(origin = '') {
  const text = String(origin).replace(/\\/g, '/');
  const i = text.indexOf('collections/');
  if (i < 0) return null;
  const rest = text.slice(i + 'collections/'.length).split('/').filter(Boolean);
  const top = rest[0];
  if (!top) return null;
  if (top === '影视') {
    const second = rest[1] || '';
    if (second === 'H版' || second === 'H版/') return { pack: 'yingshi-h', category: 'adult' };
    return { pack: 'yingshi', category: 'film' };
  }
  return PACK_BY_DIR[top] || null;
}
