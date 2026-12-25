/**
 * 音乐开放 API 的纯逻辑层：action 白名单、scheme/HTTP 链接生成、错误分类、限流键。
 *
 * 单独放 core 是为了：
 *   1) 不依赖任何 HTTP 框架/音乐模块，单测可以直接覆盖；
 *   2) 管理台分片只需要拼 URL，也能与服务端共用同一份参数口径。
 *
 * 注意：本文件不发请求、不读文件，所有 IO 都在 server/music-open.js。
 */
import crypto from 'node:crypto';
import { AppError, ErrorCode } from './errors.js';

export const MUSIC_SCHEME = 'wanyuan';
export const MUSIC_OPEN_PREFIX = '/api/v1/music/open';
export const MUSIC_LAUNCH_PATH = '/music/launch';

/** 开放接口动作；url 是 play 的语义别名（第三方播放器常叫 playUrl/url）。 */
export const MUSIC_OPEN_ACTIONS = Object.freeze([
  'search',
  'play',
  'url',
  'lyric',
  'playlist',
  'rank',
  'links'
]);

/** 会进 scheme/HTTP query 的参数；其它内部字段（如 token 由调用方显式传入）也在白名单内。 */
const URL_PARAMS = Object.freeze([
  'q',
  'keywords',
  'id',
  'source',
  'name',
  'title',
  'artist',
  'album',
  'duration',
  'extra',
  'page',
  'limit',
  'sources',
  'refresh',
  'token',
  'pwd'
]);

export const MUSIC_OPEN_ERROR_CODES = Object.freeze({
  PARAM_INVALID: 'MUSIC_PARAM_INVALID',
  UNAVAILABLE: 'MUSIC_SOURCE_UNAVAILABLE',
  TIMEOUT: 'MUSIC_TIMEOUT',
  NO_COPYRIGHT: 'MUSIC_NO_COPYRIGHT',
  NOT_FOUND: 'MUSIC_NOT_FOUND',
  RATE_LIMITED: 'MUSIC_RATE_LIMITED',
  // 加密/DRM 容器（如 QQ 的 .mgg/.mflac/.qmc*、酷我 .kwm）：只识别、不破解、不做解密播放。
  ENCRYPTED_CONTAINER: 'MUSIC_ENCRYPTED_CONTAINER',
  // 明文但编码/容器无法被当前解码器播放（与版权、加密区分，便于客户端换源而非重试解密）。
  UNSUPPORTED_FORMAT: 'MUSIC_UNSUPPORTED_FORMAT',
  UNAUTHORIZED: ErrorCode.UNAUTHORIZED,
  FORBIDDEN: ErrorCode.FORBIDDEN
});

const COPYRIGHT_RE = /版权|会员|付费|vip|无权限|无权(?:播放|访问)?|未授权|版权方|下架|not\s*(?:found|available).*(?:copyright|license|permission)|copyright|licensed?|permission\s+denied|forbidden/i;
const TIMEOUT_RE = /timeout|timed\s*out|abort|超时|upstream timeout|ETIMEDOUT/i;
const UNAVAILABLE_RE = /不可用|未在运行|连接失败|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|network|socket|upstream http|HTTP 5\d\d/i;
// 明确的加密容器信号：加密后缀、URL query 里的 format$mgg 等、DRM/解密文案。
// 注意 .m4a/.mp3/.flac 等是普通容器，不能因为“是音频后缀”就误判（m4a 也可能是明文 AAC）。
const ENCRYPTED_CONTAINER_RE = /(?:\.(?:mgg|mflac|qmc[a-z0-9]*|kwm)(?:[?#]|\b))|(?:format\$?(?:mgg|mflac|qmc[a-z0-9]*|kwm)\b)|加密(?:音频|音乐|文件|容器|格式|播放|解码)|drm\b|decrypt(?:ion|ed)?\b|encrypted\s+(?:audio|media|file|container|format)/i;
// 明文但当前解码链不支持的格式/容器；版权文案优先走 NO_COPYRIGHT，不在此重复归类。
const UNSUPPORTED_FORMAT_RE = /不支持[^，。；]{0,12}(?:格式|编码|容器|解码器|采样率)|无法(?:识别|解码)(?:该)?(?:音频|音乐|文件|容器|编码|数据|流)?|unsupported\s+(?:audio|media|sound|codec|format|container|file)|unknown\s+audio\s+format|invalid\s+data\s+found/i;
// 常见明文音频容器的魔数；用于字节级辅助判断（仅当调用方已显式提供字节）。
const AUDIO_MAGICS = [
  { name: 'id3', test: (b) => b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33 }, // ID3
  { name: 'mpeg-frame-sync', test: (b) => b[0] === 0xff && (b[1] & 0xe0) === 0xe0 }, // MPEG/ADTS 同步字
  { name: 'mp4/ftyp', test: (b) => b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70 }, // ftyp
  { name: 'ogg', test: (b) => b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53 }, // OggS
  { name: 'flac', test: (b) => b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43 }, // fLaC
  { name: 'riff/wave', test: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45 },
  { name: 'asf/wma', test: (b) => b[0] === 0x30 && b[1] === 0x26 && b[2] === 0xb2 && b[3] === 0x75 },
  { name: 'amr', test: (b) => b[0] === 0x23 && b[1] === 0x21 && b[2] === 0x41 && b[3] === 0x4d }, // #!AMR
  { name: 'ape', test: (b) => b[0] === 0x4d && b[1] === 0x41 && b[2] === 0x43 && b[3] === 0x20 } // MAC
];

export function isMusicOpenAction(action) {
  return MUSIC_OPEN_ACTIONS.includes(String(action || '').toLowerCase());
}

export function assertMusicOpenAction(action) {
  const a = String(action || '').toLowerCase();
  if (!isMusicOpenAction(a)) {
    throw new AppError(
      MUSIC_OPEN_ERROR_CODES.PARAM_INVALID,
      `不支持的音乐开放接口：${action || '(空)'}；可选 ${MUSIC_OPEN_ACTIONS.join(' / ')}`,
      400
    );
  }
  return a;
}

/** 把对象/URLSearchParams 收敛成可进 URL 的 query；数组按逗号拼接，extra 对象序列化。 */
export function normalizeMusicParams(input = {}) {
  const out = new URLSearchParams();
  const source = input instanceof URLSearchParams
    ? Object.fromEntries(input.entries())
    : (input && typeof input === 'object' ? input : {});
  for (const key of URL_PARAMS) {
    let value = source[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) value = value.filter((x) => x !== undefined && x !== null && x !== '').join(',');
    if (typeof value === 'object') {
      try {
        value = JSON.stringify(value);
      } catch {
        continue;
      }
    }
    const text = String(value).trim();
    if (text === '') continue;
    // 超长 extra 不允许把 URL 撑到上游/代理的请求行限制；JSON 已压缩，2000 字符足够。
    out.set(key, text.length > 4000 ? text.slice(0, 4000) : text);
  }
  return out;
}

function queryString(params) {
  const qs = normalizeMusicParams(params).toString();
  return qs ? `?${qs}` : '';
}

/**
 * 生成自定义协议链接：wanyuan://music/<action>?q=...
 * 手机上由系统注册的万源 App/快捷指令接管；桌面浏览器通常无法直接唤起（见交付边界）。
 */
export function buildMusicScheme(action, params = {}) {
  const a = assertMusicOpenAction(action);
  return `${MUSIC_SCHEME}://music/${a}${queryString(params)}`;
}

/** HTTP 等价的一键唤起页：/music/launch?action=...，页面再尝试跳自定义协议。 */
export function buildMusicLaunchUrl(baseUrl, action, params = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const a = assertMusicOpenAction(action);
  const qs = new URLSearchParams({ action: a });
  for (const [k, v] of normalizeMusicParams(params).entries()) qs.append(k, v);
  return `${base}${MUSIC_LAUNCH_PATH}?${qs.toString()}`;
}

/** 真正的开放 API 地址（第三方播放器/快捷指令调用）。 */
export function buildMusicApiUrl(baseUrl, action, params = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const a = assertMusicOpenAction(action);
  return `${base}${MUSIC_OPEN_PREFIX}/${a}${queryString(params)}`;
}

/** 一次给出三种地址，管理台与开放接口的 links action 共用。 */
export function buildMusicLinks(baseUrl, action, params = {}) {
  const a = assertMusicOpenAction(action);
  return {
    action: a,
    scheme: buildMusicScheme(a, params),
    launchUrl: buildMusicLaunchUrl(baseUrl, a, params),
    apiUrl: buildMusicApiUrl(baseUrl, a, params)
  };
}

/**
 * 字节级辅助：判断一段音频首块是否像“加密/未知高熵容器”。
 * 仅在调用方已经拿到响应字节（如下载代理嗅探）时使用；没有任何明文音频魔数、
 * 且 Shannon 熵很高（≥7.2）时才为 true。熵高不等于一定是 DRM（也可能是罕见编码），
 * 因此它只作为“与加密后缀/文案同时出现”的佐证，不单独作为版权或解密结论。
 */
export function isLikelyEncryptedAudioBytes(bytes, { minBytes = 256, entropyThreshold = 7.2 } = {}) {
  if (!bytes || bytes.length < minBytes) return false;
  const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(Buffer.from(bytes));
  if (AUDIO_MAGICS.some((m) => m.test(b))) return false;
  const freq = new Uint32Array(256);
  for (let i = 0; i < b.length; i += 1) freq[b[i]] += 1;
  let entropy = 0;
  for (let i = 0; i < 256; i += 1) {
    if (!freq[i]) continue;
    const p = freq[i] / b.length;
    entropy -= p * Math.log2(p);
  }
  return entropy >= entropyThreshold;
}

function textOf(input) {
  if (typeof input === 'string') return input;
  if (!input || typeof input !== 'object') return '';
  const parts = [];
  for (const key of ['message', 'msg', 'reason', 'text', 'url', 'directUrl', 'contentType', 'format']) {
    const v = input[key];
    if (typeof v === 'string' && v) parts.push(v);
  }
  const extra = input.extra;
  if (extra && typeof extra === 'object') {
    for (const key of ['message', 'msg', 'reason', 'url', 'directUrl', 'contentType', 'format']) {
      const v = extra[key];
      if (typeof v === 'string' && v) parts.push(v);
    }
  }
  return parts.join('\n');
}

/**
 * 识别“加密/DRM 容器”或“明文但无法解码的格式”。
 * 入参可以是字符串（错误文案/URL），或 {message,url,directUrl,contentType,bytes,extra,...}。
 * 返回 {kind:'encrypted'|'unsupported', marker, entropy?}；无明确信号返回 null。
 * 保守原则：普通 .mp3/.m4a/.flac 等明文后缀、以及没有加密佐证的高熵字节，都不判为加密。
 */
export function detectMusicContainerIssue(input = {}) {
  const text = textOf(input);
  const encrypted = text.match(ENCRYPTED_CONTAINER_RE);
  if (encrypted) {
    return { kind: 'encrypted', reason: 'encrypted-container-signal', marker: encrypted[0] };
  }
  if (input.bytes && isLikelyEncryptedAudioBytes(input.bytes)) {
    // 高熵字节本身不单独定罪：要求调用方显式声明加密，或文案里出现 DRM/解密/加密信号。
    if (input.encrypted === true || /加密|drm|decrypt/i.test(text)) {
      return { kind: 'encrypted', reason: 'high-entropy-unknown-bytes', marker: 'entropy>=7.2', entropy: 7.2 };
    }
  }
  // 版权文案（会员/下架/版权）优先归 MUSIC_NO_COPYRIGHT，避免把“无权限”误报成“格式不支持”。
  if (UNSUPPORTED_FORMAT_RE.test(text) && !COPYRIGHT_RE.test(text)) {
    const m = text.match(UNSUPPORTED_FORMAT_RE);
    return { kind: 'unsupported', reason: 'unsupported-format', marker: m ? m[0] : '' };
  }
  return null;
}

/**
 * 把音乐聚合层抛出的错误收敛成客户端可行动的分类。
 * 已经是 MUSIC_* 业务错误（含限流）或 401/403 鉴权错误时原样保留，不覆盖语义。
 */
export function classifyMusicError(err) {
  if (err instanceof AppError) {
    if (String(err.code || '').startsWith('MUSIC_')) return err;
    const msg = String(err.message || '');
    // safe-fetch 对非 2xx 统一包装成 502，但错误文案保留原始 HTTP 状态与上游提示。
    // 音乐源的 403/410 常表示版权/下架；若只看包装状态会被误判成笼统的源不可用。
    const embeddedStatus = Number(/HTTP\s+(403|410)\b/i.exec(msg)?.[1]) || 0;
    const rawStatus = Number(err.status) || 0;
    // safe-fetch 包装为 502；musicbox 适配层（src/server/music.js 的 boxFetch）把非 2xx 包装为 503。
    // 只要文案里保留了明确的上游 403/410，就以原始状态分类，不被包装层状态掩盖。
    const status = (rawStatus >= 500 && embeddedStatus) ? embeddedStatus : (rawStatus || embeddedStatus || 500);

    const container = detectMusicContainerIssue({
      message: msg,
      url: err.extra?.url || err.extra?.directUrl,
      directUrl: err.extra?.directUrl,
      contentType: err.extra?.contentType,
      bytes: err.extra?.bytes,
      encrypted: err.extra?.encrypted,
      extra: err.extra
    });
    if (container?.kind === 'encrypted') {
      return new AppError(
        MUSIC_OPEN_ERROR_CODES.ENCRYPTED_CONTAINER,
        `该音源返回加密/DRM 音频容器（信号：${container.marker || container.reason}）；`
        + '按合规边界不做解密，也不能作为可直接播放的地址，请改用其他合法音源：' + msg,
        415,
        err.extra
      );
    }
    if (container?.kind === 'unsupported' && (status === 415 || status >= 500)) {
      return new AppError(
        MUSIC_OPEN_ERROR_CODES.UNSUPPORTED_FORMAT,
        `当前音源的音频格式不被支持（${container.marker || container.reason}），请换其他音源：${msg}`,
        415,
        err.extra
      );
    }

    if (status === 400) {
      return new AppError(MUSIC_OPEN_ERROR_CODES.PARAM_INVALID, `参数错误：${msg}`, 400, err.extra);
    }
    if (status === 401) {
      return new AppError(MUSIC_OPEN_ERROR_CODES.UNAUTHORIZED, msg || '缺少或错误的访问令牌', 401, err.extra);
    }
    if (status === 403) {
      if (COPYRIGHT_RE.test(msg)) {
        return new AppError(MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT, `该曲目可能受版权/会员限制：${msg}`, 403, err.extra);
      }
      return new AppError(MUSIC_OPEN_ERROR_CODES.FORBIDDEN, msg || '当前令牌无权访问该音乐源', 403, err.extra);
    }
    if (status === 404) {
      if (COPYRIGHT_RE.test(msg)) {
        return new AppError(MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT, `该曲目可能无版权或已下架：${msg}`, 404, err.extra);
      }
      return new AppError(MUSIC_OPEN_ERROR_CODES.NOT_FOUND, msg || '没有匹配的歌曲/歌单/歌词', 404, err.extra);
    }
    if (status === 410) {
      if (COPYRIGHT_RE.test(msg)) {
        return new AppError(MUSIC_OPEN_ERROR_CODES.NO_COPYRIGHT, `该曲目可能无版权或已下架：${msg}`, 410, err.extra);
      }
      return new AppError(MUSIC_OPEN_ERROR_CODES.NOT_FOUND, msg || '资源已永久移除', 410, err.extra);
    }
    if (status === 408 || status === 504 || TIMEOUT_RE.test(msg) || err?.name === 'AbortError') {
      return new AppError(MUSIC_OPEN_ERROR_CODES.TIMEOUT, `音乐上游响应超时：${msg}`, 504, err.extra);
    }
    if (status === 429) {
      return new AppError(MUSIC_OPEN_ERROR_CODES.RATE_LIMITED, msg || '音乐接口限流', 429, err.extra);
    }
    if (status >= 500 || UNAVAILABLE_RE.test(msg)) {
      return new AppError(MUSIC_OPEN_ERROR_CODES.UNAVAILABLE, `音乐源暂时不可用：${msg}`, 503, err.extra);
    }
    return err;
  }

  const message = String(err?.message || err || '未知错误');
  const container = detectMusicContainerIssue(message);
  if (container?.kind === 'encrypted') {
    return new AppError(
      MUSIC_OPEN_ERROR_CODES.ENCRYPTED_CONTAINER,
      `该音源返回加密/DRM 音频容器（信号：${container.marker || container.reason}）；不做解密，请换其他合法音源：${message}`,
      415
    );
  }
  if (container?.kind === 'unsupported') {
    return new AppError(
      MUSIC_OPEN_ERROR_CODES.UNSUPPORTED_FORMAT,
      `当前音源的音频格式不被支持（${container.marker || container.reason}），请换其他音源：${message}`,
      415
    );
  }
  if (TIMEOUT_RE.test(message) || err?.name === 'AbortError') {
    return new AppError(MUSIC_OPEN_ERROR_CODES.TIMEOUT, `音乐上游响应超时：${message}`, 504);
  }
  if (UNAVAILABLE_RE.test(message)) {
    return new AppError(MUSIC_OPEN_ERROR_CODES.UNAVAILABLE, `音乐源暂时不可用：${message}`, 503);
  }
  return new AppError(MUSIC_OPEN_ERROR_CODES.UNAVAILABLE, `音乐服务异常：${message}`, 502);
}

/**
 * 限流键：主令牌/配置档令牌按令牌哈希（不把明文写进内存 Map 的 key），
 * 无令牌（开放部署）按来源 IP。反向代理后优先取 X-Forwarded-For 首段。
 */
export function musicRateKey(req = {}) {
  const auth = req.wyAuth;
  const token = auth?.token || '';
  if (token && (auth.kind === 'main' || auth.kind === 'profile')) {
    return `t:${crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16)}`;
  }
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
  return `ip:${ip.slice(0, 64)}`;
}
