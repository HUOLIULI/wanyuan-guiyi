/**
 * 种子清单：内置模板 + 清单文件解析 / 展开 / 导出。
 *
 * 定位：用户不用自己去找接口。两种用法
 *   1) 选一个模板、填一个域名 → 生成标准地址，直接丢进批量导入框；
 *   2) 拿一份「清单」（JSON 或纯地址列表）→ 一键展开成一批地址，先干跑看清楚再入库。
 *
 * 这里只做纯函数（不碰网络、不碰注册表），网络与入库交给 `server/routes/sources.js`。
 * 模板里不放任何具体第三方站点地址：只描述「形态」，站点由用户自己填，
 * 避免把不可验证的站点写进代码当「官方种子」。
 */

/** 单个模板的字段校验失败；路由层翻成 400。 */
export class SeedError extends Error {
  constructor(message, { field = '', index = -1 } = {}) {
    super(message);
    this.name = 'SeedError';
    this.field = field;
    this.index = index;
  }
}

const HOST_RE = /^[a-z0-9.-]+(:\d{1,5})?$/i;

/** 判断一个字符串是不是 http(s) 地址（种子清单只接受这两种协议）。 */
export function isHttpUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 归一化地址：去掉首尾空白、补协议、折叠多余斜杠。
 * 只做形态归一，不改路径大小写（站点路径常常大小写敏感）。
 */
export function normalizeUrl(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  const path = u.pathname.replace(/\/{2,}/g, '/');
  const search = u.search || '';
  const hash = u.hash || '';
  return `${u.protocol}//${u.host}${path}${search}${hash}`;
}

/** 去重键：协议 + 主机 + 路径 + 查询（忽略 hash，hash 不参与资源定位）。 */
export function urlKey(value) {
  const n = normalizeUrl(value);
  if (!n) return '';
  try {
    const u = new URL(n);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return '';
  }
}

/** 只取主机名（模板 build 用；非法返回空）。 */
function hostOf(value) {
  let raw = String(value || '').trim();
  if (!raw) return { error: 'empty' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { error: 'invalid' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'invalid' };
  if (!HOST_RE.test(u.host)) return { error: 'invalid' };
  // 带路径的「域名」是用户粘错了：报错而不是悄悄截掉后半截，也不静默改成默认路径。
  if (u.pathname && u.pathname !== '/') return { error: 'path' };
  return { url: u };
}

function needHost(params, field = 'host') {
  const got = hostOf(params[field]);
  if (got.error === 'empty') throw new SeedError('域名不能为空', { field });
  if (got.error === 'path') throw new SeedError('域名只填主机名（例如 example.com），路径请填到「接口路径」', { field });
  if (got.error) throw new SeedError('域名不合法，只填主机名（例如 example.com）', { field });
  return `${got.url.protocol}//${got.url.host}`;
}

function needUrl(params, field = 'url') {
  const n = normalizeUrl(params[field]);
  if (!n) throw new SeedError('地址不能为空或不是 http(s) 地址', { field });
  return n;
}

function joinPath(base, path, fallback) {
  const p = String(path || '').trim() || fallback;
  return `${base}${p.startsWith('/') ? '' : '/'}${p}`;
}

/**
 * 内置模板清单。
 * kind=url：生成**一条**地址；kind=text：生成**多行文本**（交给批量预览原样解析）。
 * params[].pattern 是给前端做即时校验用的，后端仍以 build() 为准。
 */
export const SEED_TEMPLATES = [
  {
    id: 'maccms.api',
    label: '苹果CMS / MacCMS v10 接口',
    kind: 'url',
    category: '影视',
    desc: '填站点域名，生成标准的 /api.php/provide/vod/ JSON 接口地址。',
    params: [
      { key: 'host', label: '站点域名', required: true, placeholder: 'example.com', hint: '只填域名，不要带 http:// 和路径' },
      { key: 'path', label: '接口路径', required: false, placeholder: '/api.php/provide/vod/', hint: '不填用 MacCMS v10 默认路径' }
    ],
    build: (params) => {
      const base = needHost(params);
      // 只允许 http(s) 走安全出口：内网地址由 server 层 safe-fetch 再拦一次。
      return { urls: [joinPath(base, params.path, '/api.php/provide/vod/')] };
    }
  },
  {
    id: 'legado.subscribe',
    label: '阅读（Legado）订阅地址',
    kind: 'url',
    category: '阅读',
    desc: '书源 / 订阅链接，导入后按 Legado 规则适配器识别。',
    params: [{ key: 'url', label: '订阅地址', required: true, placeholder: 'https://example.com/subscribe.json' }],
    build: (params) => ({ urls: [needUrl(params)] })
  },
  {
    id: 'tvbox.config',
    label: 'TVBox 配置地址',
    kind: 'url',
    category: '影视',
    desc: 'TVBox 的 JSON 配置地址，导入时会展开成多条站点源。',
    params: [{ key: 'url', label: '配置地址', required: true, placeholder: 'https://example.com/tvbox.json' }],
    build: (params) => ({ urls: [needUrl(params)] })
  },
  {
    id: 'catvod.host',
    label: 'CatVod 宿主（猫源）',
    kind: 'url',
    category: '影视',
    desc: '猫源宿主的 bundle 地址（js/json），导入后拉它的站点表。',
    params: [{ key: 'url', label: '宿主地址', required: true, placeholder: 'https://example.com/spider.js' }],
    build: (params) => ({ urls: [needUrl(params)] })
  },
  {
    id: 'iptv.m3u',
    label: 'IPTV 播放列表',
    kind: 'url',
    category: '直播',
    desc: 'm3u / m3u8 频道列表地址（也接受 txt 列表）。',
    params: [{ key: 'url', label: '列表地址', required: true, placeholder: 'https://example.com/live.m3u' }],
    build: (params) => ({ urls: [needUrl(params)] })
  },
  {
    id: 'py.source',
    label: 'Python 源脚本',
    kind: 'url',
    category: '影视',
    desc: '单文件 Python 源地址，按 engine=python 登记。',
    params: [{ key: 'url', label: '脚本地址', required: true, placeholder: 'https://example.com/source.py' }],
    build: (params) => ({ urls: [needUrl(params)] })
  },
  {
    id: 'url.raw',
    label: '任意地址（单条）',
    kind: 'url',
    category: '其他',
    desc: '原样传一条地址，引擎交给注册表识别。',
    params: [{ key: 'url', label: '地址', required: true, placeholder: 'https://example.com/anything' }],
    build: (params) => ({ urls: [needUrl(params)] })
  },
  {
    id: 'url.batch',
    label: '地址清单（多行）',
    kind: 'text',
    category: '其他',
    desc: '一行一条地址，支持「名称,地址」写法，原样交给批量预览。',
    params: [
      { key: 'text', label: '地址清单', required: true, multiline: true, placeholder: 'https://a.com/api.php/provide/vod/\n片名源,https://b.com/api.php/provide/vod/' }
    ],
    build: (params) => {
      const lines = String(params.text || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const bad = lines.filter((l) => {
        const target = l.includes(',') ? l.split(',').pop().trim() : l;
        return !isHttpUrl(target);
      });
      if (!lines.length) throw new SeedError('至少要有一行地址', { field: 'text' });
      if (bad.length) throw new SeedError(`有 ${bad.length} 行不是 http(s) 地址：${bad[0].slice(0, 80)}`, { field: 'text' });
      return { text: lines.join('\n') };
    }
  }
];

/** 按 id 取模板（未知 id 抛 SeedError，路由层翻 400）。 */
export function templateOf(id) {
  const found = SEED_TEMPLATES.find((t) => t.id === id);
  if (!found) throw new SeedError(`未知模板：${String(id || '（空）')}`, { field: 'template' });
  return found;
}

/** 只暴露前端需要的字段（build 是函数，不能进 JSON 响应）。 */
export function templateCards() {
  return SEED_TEMPLATES.map((t) => ({
    id: t.id,
    label: t.label,
    kind: t.kind,
    category: t.category,
    desc: t.desc,
    params: t.params
  }));
}

/** 用模板 + 参数生成载荷：{urls} 或 {text}。参数非法抛 SeedError。 */
export function buildFromTemplate(id, params = {}) {
  const tpl = templateOf(id);
  const out = tpl.build(params || {});
  if (out.urls) {
    const urls = out.urls.map(normalizeUrl).filter(Boolean);
    if (!urls.length) throw new SeedError('生成的地址不合法', { field: 'url' });
    return { template: tpl.id, urls };
  }
  return { template: tpl.id, text: String(out.text || '') };
}

/**
 * 按地址形态猜模板（导出 / 导入清单时用）。
 * 猜不准就退回 url.raw —— 猜错要能无损还原，不能凭猜测改用户地址。
 */
export function inferTemplate(url) {
  const n = normalizeUrl(url);
  if (!n) return { template: 'url.raw', params: { url: String(url || '') } };
  const u = new URL(n);
  const p = u.pathname.toLowerCase();
  if (/\.m3u8?$/.test(p)) return { template: 'iptv.m3u', params: { url: n } };
  if (/\.py$/.test(p)) return { template: 'py.source', params: { url: n } };
  if (p.includes('/api.php') || p.includes('provide/vod')) {
    // 主机 + 路径拆开，回填模板时能逐字还原（含非默认路径）。
    const host = `${u.protocol}//${u.host}`;
    const path = n.slice(host.length) || '/api.php/provide/vod/';
    return { template: 'maccms.api', params: { host: u.host, path } };
  }
  if (/(subscribe|book-source|booksource)/.test(p)) return { template: 'legado.subscribe', params: { url: n } };
  return { template: 'url.raw', params: { url: n } };
}

/**
 * 解析清单文本，三种形态都吃：
 *   1) JSON：{name?, items:[{template, params} | "url"]}
 *   2) 纯地址：一行一条（可带「名称,地址」）
 *   3) Markdown 列表：`- 名称: 地址` / `* 地址`
 */
export function parseSeedList(input) {
  const text = String(input || '').trim();
  if (!text) throw new SeedError('清单是空的', { field: 'text' });

  if (text.startsWith('{') || text.startsWith('[')) {
    let json;
    try {
      json = JSON.parse(text);
    } catch (err) {
      throw new SeedError(`清单 JSON 解析失败：${err.message}`, { field: 'text' });
    }
    const raw = Array.isArray(json) ? json : json.items;
    if (!Array.isArray(raw)) throw new SeedError('清单 JSON 需要 items 数组', { field: 'text' });
    const items = raw.map((it, index) => {
      if (typeof it === 'string') {
        const guess = inferTemplate(it);
        return { index, template: guess.template, params: guess.params, name: '' };
      }
      if (!it || typeof it !== 'object') throw new SeedError('清单条目必须是地址字符串或对象', { index });
      const template = it.template || 'url.raw';
      const params = it.params && typeof it.params === 'object' ? it.params : it.url ? { url: it.url } : {};
      return { index, template, params, name: String(it.name || '') };
    });
    return { name: String(Array.isArray(json) ? '' : json.name || ''), items };
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
  if (!lines.length) throw new SeedError('清单里没有有效条目', { field: 'text' });

  const items = [];
  lines.forEach((line, index) => {
    let name = '';
    let target = line;
    const stripped = line.replace(/^[-*+]\s+/, '');
    const colon = stripped.match(/^(.+?)[：:]\s*(\S+)$/);
    const comma = stripped.match(/^(.+?)[,，]\s*(\S+)$/);
    if (colon && isHttpUrl(colon[2])) {
      name = colon[1].trim();
      target = colon[2].trim();
    } else if (comma && isHttpUrl(comma[2])) {
      name = comma[1].trim();
      target = comma[2].trim();
    } else {
      target = stripped;
    }
    const guess = inferTemplate(target);
    items.push({ index, template: guess.template, params: guess.params, name });
  });
  return { name: '', items };
}

/**
 * 展开清单：逐条按模板生成载荷，拆成 urls / text 两类，并给出重复与错误。
 * 单条出错不影响其它条（清单里有一条写错不该整批失败）。
 */
export function expandSeedList(list) {
  const urls = [];
  const texts = [];
  const errors = [];
  const seen = new Map();
  const duplicates = [];

  for (const item of list.items || []) {
    let built;
    try {
      built = buildFromTemplate(item.template, item.params);
    } catch (err) {
      errors.push({ index: item.index, template: item.template, reason: err.message });
      continue;
    }
    if (built.text) {
      texts.push(built.text);
      continue;
    }
    for (const url of built.urls) {
      const key = urlKey(url);
      if (!key) {
        errors.push({ index: item.index, template: item.template, reason: `地址不合法：${url}` });
        continue;
      }
      if (seen.has(key)) {
        duplicates.push({ index: item.index, url, sameAs: seen.get(key) });
        continue;
      }
      seen.set(key, item.index);
      urls.push(item.name ? `${item.name},${url}` : url);
    }
  }

  return {
    urls,
    texts,
    errors,
    duplicates,
    // 清单里可能既有单条地址又有整块文本：拼成一份批量文本交给预览。
    text: [...urls, ...texts].join('\n'),
    summary: {
      total: list.items?.length || 0,
      expanded: urls.length + texts.length,
      duplicates: duplicates.length,
      errors: errors.length
    }
  };
}

/** 把一批源条目导出成清单（种子清单可分享、可再导入）。 */
export function exportSeedList(entries, { name = '万源归一 源清单' } = {}) {
  const items = [];
  for (const e of entries || []) {
    const target = String(e.fromUrl || e.url || e.api || '').trim();
    if (!target || !isHttpUrl(target)) continue;
    const guess = inferTemplate(target);
    items.push({ template: guess.template, params: guess.params, name: e.name || '' });
  }
  return { version: 1, kind: 'wanyuan-seed-list', name, generatedAt: new Date().toISOString(), items };
}
