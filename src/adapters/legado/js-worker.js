/**
 * JS 规则 worker：
 *  - mode=legado：Legado @js: 规则（同步语义 + java.ajax 同步桥）
 *  - mode=drpy2：drpy2 传统源的 二级/JS 规则（request/pdfh/pdfa/pd/VOD 环境）
 */
import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';
import crypto from 'node:crypto';
import iconv from 'iconv-lite';
import * as cheerio from 'cheerio';
import { makeCryptoJs } from '../../core/crypto-shim.js';

const ctrl = new Int32Array(workerData.sab, 0, 4);
const data = new Uint8Array(workerData.sab, 16);
const MAX = data.length;

function httpSync(url, opts = {}) {
  const payload = Buffer.from(
    JSON.stringify({
      url,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: typeof opts.body === 'string' ? opts.body : undefined,
      timeout: opts.timeout || 30_000
    }),
    'utf8'
  );
  if (payload.length > MAX) throw new Error('JS 请求体过大');
  data.set(payload.subarray(0, MAX), 0);
  Atomics.store(ctrl, 1, payload.length);
  Atomics.store(ctrl, 0, 1);
  parentPort.postMessage({ type: 'http' });
  const wait = Atomics.wait(ctrl, 0, 1, 20_000);
  if (wait === 'timed-out') throw new Error('request 超时');
  const len = Atomics.load(ctrl, 1);
  const status = Atomics.load(ctrl, 2);
  const body = Buffer.from(data.subarray(0, len)).toString('utf8');
  if (status === 599) throw new Error(body.replace(/^ERR:/, ''));
  return body;
}

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(String(s), 'base64').toString('utf8');

function formatTime(ts, fmt) {
  const d = new Date(Number(ts) || ts);
  const p = (n) => String(n).padStart(2, '0');
  return fmt
    .replace(/yyyy/g, d.getFullYear())
    .replace(/MM/g, p(d.getMonth() + 1))
    .replace(/dd/g, p(d.getDate()))
    .replace(/HH/g, p(d.getHours()))
    .replace(/mm/g, p(d.getMinutes()))
    .replace(/ss/g, p(d.getSeconds()));
}

function commonGlobals(context) {
  return {
    result: wrapResult(context.result),
    baseUrl: context.baseUrl || '',
    book: context.book || {},
    source: context.source || {},
    page: context.page,
    key: context.key,
    JSON,
    Math,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Object,
    RegExp,
    parseInt,
    parseFloat,
    isNaN,
    decodeURIComponent,
    encodeURIComponent,
    decodeURI,
    encodeURI,
    atob: unb64,
    btoa: b64,
    Buffer,
    URL,
    URLSearchParams,
    CryptoJS: makeCryptoJs(),
    console: { log: (...a) => console.error('[js]', ...a), error: (...a) => console.error('[js]', ...a) }
  };
}

/* ---------------- Legado（Rhino + Java）兼容层 ---------------- */

const CHARSET_ALIAS = {
  'utf-8': 'utf8',
  utf8: 'utf8',
  gbk: 'gbk',
  gb2312: 'gbk',
  gb18030: 'gb18030',
  big5: 'big5',
  'iso-8859-1': 'latin1',
  latin1: 'latin1'
};

function charsetOf(name) {
  return CHARSET_ALIAS[String(name || 'utf8').toLowerCase()] || 'utf8';
}

class JavaString {
  constructor(value = '', charset = 'UTF-8') {
    // Java 的 new String(byte[], charset) 是「解码」，书源里解密正文全靠这个
    if (Array.isArray(value) || ArrayBuffer.isView(value)) {
      this.value = iconv.decode(Buffer.from(value), charsetOf(charset));
    } else {
      this.value = String(value);
    }
  }
  getBytes(charset = 'UTF-8') {
    return [...iconv.encode(this.value, charsetOf(charset))];
  }
  toString() {
    return this.value;
  }
  valueOf() {
    return this.value;
  }
  [Symbol.toPrimitive]() {
    return this.value;
  }
  length() {
    return this.value.length;
  }
  equals(other) {
    return this.value === String(other);
  }
  contains(other) {
    return this.value.includes(String(other));
  }
  replace(a, b) {
    return new JavaString(this.value.split(String(a)).join(String(b)));
  }
  trim() {
    return new JavaString(this.value.trim());
  }
  toLowerCase() {
    return new JavaString(this.value.toLowerCase());
  }
  toUpperCase() {
    return new JavaString(this.value.toUpperCase());
  }
  substring(a, b) {
    return new JavaString(this.value.slice(a, b));
  }
}

const URLEncoder = {
  encode(value, charset = 'UTF-8') {
    const bytes = iconv.encode(String(value), charsetOf(charset));
    let out = '';
    for (const b of bytes) {
      if (/[A-Za-z0-9_.\-*]/.test(String.fromCharCode(b))) out += String.fromCharCode(b);
      else out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
    return out;
  }
};

const URLDecoder = {
  decode(value, charset = 'UTF-8') {
    const bytes = [];
    const s = String(value);
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '%' && /^[0-9a-f]{2}$/i.test(s.slice(i + 1, i + 3))) {
        bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 2;
      } else if (s[i] === '+') bytes.push(0x20);
      else bytes.push(...iconv.encode(s[i], 'utf8'));
    }
    return iconv.decode(Buffer.from(bytes), charsetOf(charset));
  }
};

/**
 * Base64 容错解码：先去 JSON 转义、去空白、补 padding、兼容 URL-safe。
 *
 * 必须处理 JSON 转义：不少站把密文塞进 `params = '…'` 时会把 base64 里的
 * `+` `/` `=` 转义成 `\u002b` `\/` `\u003d`，直接扔给 base64 解码器会少掉字符，
 * 结果就是一串长度不对的密文（`wrong final block length`）。
 */
function decodeB64(text, encoding = 'base64') {
  let s = String(text || '');
  // \uXXXX（\u002b 之类）
  s = s.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
  // \/ \" \' 这类单字符转义
  s = s.replace(/\\([^u])/g, '$1');
  // 去掉剩余非 base64 字符（空白、引号、反斜杠）
  s = s.replace(/[^A-Za-z0-9+/=_-]/g, '');
  if (encoding === 'base64url' || /[-_]/.test(s)) s = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4;
  if (pad === 2) s += '==';
  else if (pad === 3) s += '=';
  else if (pad === 1) s = s.slice(0, -1);
  try {
    return Buffer.from(s, 'base64');
  } catch {
    return Buffer.alloc(0);
  }
}

/** Java byte[] 的 JS 表示：普通数组、TypedArray、Buffer、JavaString 都要能转回字节。 */
function toBytes(value) {
  if (!value) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (Array.isArray(value)) return Buffer.from(value.map((v) => Number(v) & 0xff));
  if (value instanceof JavaString) return Buffer.from(value.getBytes());
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return Buffer.from([]);
}

/**
 * javax.crypto.Cipher 的最小兼容层（AES / DES / 3DES，CBC·ECB·CTR·GCM）。
 *
 * 一大批书源/漫画源把正文用 AES-CBC 加密后塞在页面里，解密步骤固定是
 * `Base64.getDecoder().decode()` → `Arrays.copyOfRange()` 切 IV 和密文 →
 * `Cipher.doFinal()`。缺这几步整个正文规则就报错，源看起来像坏的。
 */
class JavaCipher {
  constructor(transform) {
    this.transform = String(transform || 'AES/CBC/PKCS5Padding');
    this.key = Buffer.alloc(0);
    this.iv = null;
    this.mode = 0;
  }

  init(mode, key, iv) {
    this.mode = Number(mode) || 0;
    this.key = toBytes(key?.key ?? key);
    if (iv) this.iv = toBytes(iv?.iv ?? iv);
    return this;
  }

  #spec({ autoPadding = true } = {}) {
    const [algoRaw = 'AES', modeRaw = 'CBC', padRaw = 'PKCS5Padding'] =
      this.transform.split('/');
    const algo = String(algoRaw).toUpperCase();
    const mode = String(modeRaw).toUpperCase();
    const bits = this.key.length * 8;
    let name;
    if (algo === 'AES') name = ['aes-128', 'aes-192', 'aes-256'].includes(`aes-${bits}`) ? `aes-${bits}` : 'aes-128';
    else if (algo === 'DES') name = 'des';
    else if (algo === 'DESEDE' || algo === 'DESEDE_' || algo === 'TRIPLEDES') name = 'des-ede3';
    else name = algo.toLowerCase();
    const suffix = mode === 'ECB' ? 'ecb' : mode === 'CTR' ? 'ctr' : mode === 'GCM' ? 'gcm' : mode === 'CFB' ? 'cfb' : 'cbc';
    return {
      name: `${name}-${suffix}`,
      iv: suffix === 'ecb' ? null : this.iv || Buffer.alloc(name === 'aes-128' || name === 'aes-192' || name === 'aes-256' ? 16 : 8),
      autoPadding: autoPadding && !/NoPadding/i.test(padRaw)
    };
  }

  doFinal(input) {
    const spec = this.#spec();
    const data = toBytes(input);
    try {
      if (this.mode === 1) {
        const c = crypto.createCipheriv(spec.name, this.key, spec.iv);
        c.setAutoPadding(spec.autoPadding);
        return [...Buffer.concat([c.update(data), c.final()])];
      }
      const d = crypto.createDecipheriv(spec.name, this.key, spec.iv);
      d.setAutoPadding(spec.autoPadding);
      return [...Buffer.concat([d.update(data), d.final()])];
    } catch (err) {
      // 密钥长度/IV 对不上时不要抛给规则层，回空串让上层的 try 自己兜
      throw new Error(`Cipher.doFinal 失败（${this.transform}）：${err.message}`);
    }
  }

  update(input) {
    const spec = this.#spec();
    const data = toBytes(input);
    if (this.mode === 1) {
      const c = crypto.createCipheriv(spec.name, this.key, spec.iv);
      c.setAutoPadding(spec.autoPadding);
      return [...c.update(data)];
    }
    const d = crypto.createDecipheriv(spec.name, this.key, spec.iv);
    d.setAutoPadding(spec.autoPadding);
    return [...d.update(data)];
  }

  getAlgorithm() {
    return this.transform.split('/')[0];
  }

  getBlockSize() {
    return 16;
  }
}

function buildJavax() {
  return {
    crypto: {
      Cipher: {
        ENCRYPT_MODE: 1,
        DECRYPT_MODE: 2,
        getInstance: (transform) => new JavaCipher(transform)
      },
      spec: {
        SecretKeySpec: class SecretKeySpec {
          constructor(bytes, algo) {
            this.key = toBytes(bytes);
            this.algo = String(algo || '');
          }
          getAlgorithm() {
            return this.algo;
          }
          getEncoded() {
            return [...this.key];
          }
        },
        IvParameterSpec: class IvParameterSpec {
          constructor(bytes) {
            this.iv = toBytes(bytes);
          }
          getIV() {
            return [...this.iv];
          }
        },
        GCMParameterSpec: class GCMParameterSpec {
          constructor(tagBits, bytes) {
            this.iv = toBytes(bytes);
            this.tagBits = tagBits;
          }
          getIV() {
            return [...this.iv];
          }
        }
      }
    }
  };
}

function buildPackages() {
  const javaLang = {
    String: JavaString,
    Integer: { parseInt: (v) => parseInt(String(v), 10), valueOf: (v) => parseInt(String(v), 10) },
    Long: { parseLong: (v) => Number(v) },
    Double: { parseDouble: (v) => Number(v) },
    Boolean: { parseBoolean: (v) => String(v) === 'true' },
    StringBuilder: class {
      constructor(v = '') {
        this.buf = String(v);
      }
      append(v) {
        this.buf += String(v);
        return this;
      }
      toString() {
        return this.buf;
      }
    }
  };
  const javaNet = { URLEncoder, URLDecoder };
  const javaUtil = {
    Base64: {
      getEncoder: () => ({
        encodeToString: (bytes) => toBytes(bytes).toString('base64'),
        encode: (bytes) => [...toBytes(bytes).toString('base64')].map((c) => c.charCodeAt(0))
      }),
      getUrlEncoder: () => ({
        encodeToString: (bytes) => toBytes(bytes).toString('base64url'),
        encode: (bytes) => [...Buffer.from(toBytes(bytes).toString('base64url'))]
      }),
      getDecoder: () => ({ decode: (s) => [...decodeB64(String(s), 'base64')] }),
      getUrlDecoder: () => ({ decode: (s) => [...decodeB64(String(s), 'base64url')] }),
      getMimeDecoder: () => ({ decode: (s) => [...decodeB64(String(s), 'base64')] })
    },
    // 加密正文的标准套路：copyOfRange 切 IV / 密文，缺了整条规则就废
    Arrays: {
      copyOfRange: (src, from, to) => {
        const arr = [...toBytes(src)];
        return arr.slice(Number(from) || 0, to === undefined ? arr.length : Number(to));
      },
      copyOf: (src, len) => {
        const arr = [...toBytes(src)];
        const out = arr.slice(0, Number(len) || 0);
        while (out.length < (Number(len) || 0)) out.push(0);
        return out;
      },
      fill: (arr, value) => {
        arr.fill(Number(value) & 0xff);
        return arr;
      },
      sort: (arr) => [...arr].sort((a, b) => a - b),
      equals: (a, b) => Buffer.from(toBytes(a)).equals(Buffer.from(toBytes(b))),
      asList: (...items) => (Array.isArray(items[0]) ? [...items[0]] : items),
      toString: (arr) => `[${[...toBytes(arr)].join(', ')}]`
    },
    HashMap: class HashMap extends Map {
      put(k, v) { this.set(String(k), v); return this; }
      getString(k) { const v = this.get(String(k)); return v === undefined ? '' : String(v); }
      containsKey(k) { return this.has(String(k)); }
      keySet() { return [...this.keys()]; }
      values() { return [...this.values()]; }
      entrySet() { return [...this.entries()].map(([k, v]) => ({ getKey: () => k, getValue: () => v })); }
      isEmpty() { return this.size === 0; }
    },
    ArrayList: class ArrayList extends Array {
      add(v) { this.push(v); return true; }
      get(i) { return this[Number(i)]; }
      get size() { return this.length; }
      isEmpty() { return this.length === 0; }
    }
  };
  const javaSecurity = {
    MessageDigest: {
      getInstance: (algo) => {
        const name = String(algo || 'MD5').toLowerCase().replace('-', '');
        const hash = crypto.createHash(name === 'sha1' ? 'sha1' : name === 'sha256' ? 'sha256' : name === 'sha512' ? 'sha512' : 'md5');
        return {
          update: (v) => {
            hash.update(toBytes(v));
            return undefined;
          },
          digest: () => [...hash.digest()],
          digestHex: () => hash.digest('hex')
        };
      }
    },
    SecureRandom: class SecureRandom {
      nextBytes(arr) {
        const rnd = crypto.randomBytes(arr.length);
        for (let i = 0; i < arr.length; i += 1) arr[i] = rnd[i];
        return arr;
      }
    }
  };
  const javaCrypto = {
    Mac: {
      getInstance: (algo) => {
        const name = String(algo || 'HmacSHA256').toLowerCase().replace(/^hmac/, '');
        let key = Buffer.alloc(0);
        const chunks = [];
        return {
          init: (spec) => {
            key = toBytes(spec?.key ?? spec);
            return undefined;
          },
          update: (v) => {
            chunks.push(toBytes(v));
            return undefined;
          },
          doFinal: () => crypto.createHmac(name, key).update(Buffer.concat(chunks)).digest('hex'),
          doFinalBytes: () => [...crypto.createHmac(name, key).update(Buffer.concat(chunks)).digest()]
        };
      }
    }
  };
  // jsLib 里常见但之前没实现的几个：缺一个，整段书源公共函数库就初始化失败，
  // 后面的章节列表/解密全废。实测红袖招（244KB jsLib）就卡在 BigInteger 和 JavaImporter 上
  javaLang.Thread = { sleep: (ms) => undefined, currentTimeMillis: () => Date.now() };
  javaLang.System = { currentTimeMillis: () => Date.now(), arraycopy: () => undefined, getProperty: (k) => String(k) };
  javaLang.Runtime = { getRuntime: () => ({ availableProcessors: () => 4 }) };
  const javaMath = {
    BigInteger: class BigInteger {
      constructor(v = 0) {
        this.v = BigInt(String(v).trim() || '0');
      }
      add(o) { return new BigInteger(this.v + BigInteger.of(o).v); }
      subtract(o) { return new BigInteger(this.v - BigInteger.of(o).v); }
      multiply(o) { return new BigInteger(this.v * BigInteger.of(o).v); }
      divide(o) { return new BigInteger(this.v / BigInteger.of(o).v); }
      mod(o) { return new BigInteger(this.v % BigInteger.of(o).v); }
      pow(n) { return new BigInteger(this.v ** BigInt(Number(n) || 1)); }
      compareTo(o) { const x = BigInteger.of(o).v; return this.v === x ? 0 : this.v > x ? 1 : -1; }
      intValue() { return Number(this.v); }
      toString(radix) { return radix ? this.v.toString(Number(radix)) : this.v.toString(); }
      static valueOf(v) { return new BigInteger(v); }
      static of(v) { return v instanceof BigInteger ? v : new BigInteger(typeof v === 'object' && v !== null ? v.v : v); }
      static ONE = new BigInteger(1);
      static ZERO = new BigInteger(0);
    }
  };
  // 编码类：jsLib 常用 Charset.forName("GBK").name() 这类判断，实现成能跑通的最小壳
  const charset = (name) => ({ name: () => String(name), displayName: () => String(name), toString: () => String(name) });
  const javaNio = {
    charset: {
      Charset: { forName: (n) => charset(n), isSupported: () => true, defaultCharset: () => charset('UTF-8') },
      StandardCharsets: { UTF_8: charset('UTF-8'), US_ASCII: charset('US-ASCII'), ISO_8859_1: charset('ISO-8859-1') }
    },
    ByteBuffer: { allocate: (n) => ({ array: () => new Array(Number(n) || 0).fill(0) }) }
  };
  const java = {
    lang: javaLang,
    net: javaNet,
    util: javaUtil,
    security: javaSecurity,
    crypto: javaCrypto,
    math: javaMath,
    nio: javaNio
  };
  return {
    java,
    javax: buildJavax(),
    org: { jsoup: { Jsoup: buildJsoup() } },
    com: {},
    android: {}
  };
}

/**
 * org.jsoup 的最小兼容层。
 * 真实书源里大量规则长这样：`org.jsoup.Jsoup.parse(result).select('#info h1').text()`。
 * 这里用 cheerio 顶上，暴露 select/first/get/size/text/html/attr/outerHtml 这些最常用方法。
 */
function buildJsoup() {
  const parse = (html) => {
    const $ = cheerio.load(String(html ?? ''), { decodeEntities: false });
    return wrapNodes($, null);
  };
  return {
    parse,
    parseBodyFragment: parse,
    connect: (url) => ({
      timeout: () => ({ get: () => parse(httpSync(url)) }),
      get: () => parse(httpSync(url)),
      post: () => parse('')
    })
  };
}

function wrapNodes($, nodes) {
  const isDoc = nodes === null;
  const list = () => (isDoc ? $.root().children().toArray() : nodes);
  const firstNode = () => list()[0] || null;
  const sel = () => (isDoc ? $.root() : $(list()));
  const find = (selector) => {
    try {
      if (isDoc) return $(selector).toArray();
      const out = [];
      for (const node of nodes) out.push(...$(node).find(selector).toArray());
      return out;
    } catch {
      return [];
    }
  };
  // el.size 与 el.size() 两种写法都要能用（见 legacyList 说明）
  const sizeFn = () => {
    const fn = () => list().length;
    fn.valueOf = () => list().length;
    fn[Symbol.toPrimitive] = () => list().length;
    return fn;
  };
  const api = {
    __jsoup: true,
    select: (selector) => wrapNodes($, find(selector)),
    first: () => wrapNodes($, list().slice(0, 1)),
    last: () => wrapNodes($, list().slice(-1)),
    get: (i) => wrapNodes($, list()[Number(i)] ? [list()[Number(i)]] : []),
    eq: (i) => wrapNodes($, list()[Number(i)] ? [list()[Number(i)]] : []),
    size: sizeFn(),
    length: list().length,
    isEmpty: () => list().length === 0,
    text: (value) => {
      if (value !== undefined) {
        sel().text(String(value));
        return api;
      }
      return (isDoc ? $.root().text() : list().map((n) => $(n).text()).join(' ')).replace(/\s+/g, ' ').trim();
    },
    ownText: () => api.text(),
    html: (value) => {
      if (value !== undefined) {
        sel().html(String(value));
        return api;
      }
      return isDoc ? $.html() : list().map((n) => $(n).html() || '').join('\n');
    },
    outerHtml: () => (isDoc ? $.html() : list().map((n) => $.html(n) || '').join('\n')),
    attr: (name, value) => {
      if (value !== undefined) {
        sel().attr(String(name), String(value));
        return api;
      }
      return firstNode() ? $(firstNode()).attr(String(name)) || '' : '';
    },
    hasAttr: (name) => Boolean(firstNode() && $(firstNode()).attr(String(name)) !== undefined),
    removeAttr: (name) => {
      sel().removeAttr(String(name));
      return api;
    },
    absUrl: (name) => (firstNode() ? $(firstNode()).attr(String(name)) || '' : ''),
    tagName: () => (firstNode() ? firstNode().tagName || firstNode().name || '' : ''),
    val: () => (firstNode() ? $(firstNode()).val() || '' : ''),
    data: (key) => (firstNode() ? $(firstNode()).data(String(key)) ?? '' : ''),
    id: () => api.attr('id'),
    className: () => api.attr('class'),
    classNames: () => new Set(String(api.attr('class') || '').split(/\s+/).filter(Boolean)),
    hasClass: (cls) => sel().hasClass(String(cls)),
    addClass: (cls) => {
      sel().addClass(String(cls));
      return api;
    },
    removeClass: (cls) => {
      sel().removeClass(String(cls));
      return api;
    },

    /* ---- 变更（清理正文时常用） ---- */
    remove: () => {
      sel().remove();
      return api;
    },
    empty: () => {
      sel().empty();
      return api;
    },
    unwrap: () => {
      sel().unwrap?.() ?? sel().replaceWith((i, el) => $(el).contents());
      return api;
    },
    append: (v) => {
      sel().append(String(v));
      return api;
    },
    prepend: (v) => {
      sel().prepend(String(v));
      return api;
    },
    after: (v) => {
      sel().after(String(v));
      return api;
    },
    before: (v) => {
      sel().before(String(v));
      return api;
    },
    replaceWith: (v) => {
      sel().replaceWith(String(v));
      return api;
    },
    wrap: (v) => {
      sel().wrap(String(v));
      return api;
    },
    clone: () => wrapNodes($, list().map((n) => $(n).clone()[0]).filter(Boolean)),

    /* ---- 遍历 ---- */
    getElementsByTag: (tag) => wrapNodes($, find(String(tag))),
    getElementsByClass: (cls) => wrapNodes($, find(`.${String(cls).trim().replace(/\s+/g, '.')}`)),
    getElementById: (id) => wrapNodes($, find(`#${String(id).trim()}`)),
    child: (i) => wrapNodes($, list()[Number(i)] ? $(list()[Number(i)]).children().toArray() : []),
    children: () => wrapNodes($, list().flatMap((n) => $(n).children().toArray())),
    parent: () => wrapNodes($, list().map((n) => n.parent).filter(Boolean)),
    parents: () => wrapNodes($, list().flatMap((n) => $(n).parents().toArray())),
    next: () => wrapNodes($, list().map((n) => $(n).next()[0]).filter(Boolean)),
    prev: () => wrapNodes($, list().map((n) => $(n).prev()[0]).filter(Boolean)),
    nextAll: () => wrapNodes($, list().flatMap((n) => $(n).nextAll().toArray())),
    prevAll: () => wrapNodes($, list().flatMap((n) => $(n).prevAll().toArray())),
    siblings: () => wrapNodes($, list().flatMap((n) => $(n).siblings().toArray())),
    /* jsoup Element 的单元素导航（返回 Element 或 null） */
    firstElementChild: () => {
      const n = firstNode();
      const c = n ? $(n).children()[0] : null;
      return c ? wrapNodes($, [c]) : null;
    },
    lastElementChild: () => {
      const n = firstNode();
      const kids = n ? $(n).children().toArray() : [];
      return kids.length ? wrapNodes($, [kids[kids.length - 1]]) : null;
    },
    previousElementSibling: () => {
      const n = firstNode();
      const p = n ? $(n).prev()[0] : null;
      return p ? wrapNodes($, [p]) : null;
    },
    nextElementSibling: () => {
      const n = firstNode();
      const p = n ? $(n).next()[0] : null;
      return p ? wrapNodes($, [p]) : null;
    },
    siblingElements: () => wrapNodes($, list().flatMap((n) => $(n).siblings().toArray())),
    elementSiblingIndex: () => {
      const n = firstNode();
      if (!n || !n.parent) return 0;
      return $(n).parent().children().toArray().indexOf(n);
    },
    childrenSize: () => (firstNode() ? $(firstNode()).children().length : 0),
    childNode: (i) => {
      const n = firstNode();
      const c = n ? $(n).children()[Number(i)] : null;
      return c ? wrapNodes($, [c]) : null;
    },
    nodeName: () => api.tagName(),
    parentNode: () => {
      const n = firstNode();
      return n && n.parent ? wrapNodes($, [n.parent]) : null;
    },
    not: (selector) => wrapNodes($, list().filter((n) => !$(n).is(String(selector)))),
    filter: (selector) => wrapNodes($, list().filter((n) => $(n).is(String(selector)))),
    each: (fn) => {
      list().forEach((n, i) => fn.call(wrapNodes($, [n]), i, wrapNodes($, [n])));
      return api;
    },
    forEach: (fn) => api.each(fn),
    toArray: () => list().map((n) => wrapNodes($, [n])),
    indexOf: (el) => list().indexOf(el && el.__node ? el.__node : el),
    toString: () => (isDoc ? $.html() : list().map((n) => $.html(n) || '').join('\n'))
  };
  return api;
}

/**
 * Legado 的 List 在 JS 里「size」既被当属性写（`list.size`），也被当方法写（`list.size()`）。
 * 直接给数组挂一个函数，属性写法会拿到函数对象、参与比较变 NaN。用 Symbol.toPrimitive
 * 让它两边都成立：`list.size` 转数字、`list.size()` 调用取值。get/isEmpty 同理照搬。
 */
function legacyList(input) {
  const arr = Array.isArray(input) ? input : [];
  const size = () => arr.length;
  size.valueOf = () => arr.length;
  size[Symbol.toPrimitive] = () => arr.length;
  Object.defineProperty(arr, 'size', { value: size, enumerable: false, configurable: true });
  Object.defineProperty(arr, 'get', { value: (i) => arr[Number(i)], enumerable: false, configurable: true });
  Object.defineProperty(arr, 'isEmpty', { value: () => arr.length === 0, enumerable: false, configurable: true });
  return arr;
}

function wrapResult(input) {
  if (typeof input !== 'string') return input;
  if (!/<[a-z!/]/i.test(input)) return input;
  // 片段模式：root 的直接子节点就是这条规则命中的元素，attr/text 才不会落到 <html> 上
  const $ = cheerio.load(input, { decodeEntities: false }, false);
  const doc = wrapNodes($, null);
  const raw = input;
  // 这些是「在元素上做事」的方法，必须走 cheerio 包装
  const ELEMENT_METHODS = new Set([
    'size', 'attr', 'text', 'ownText', 'html', 'outerHtml', 'select', 'selectFirst',
    'get', 'first', 'last', 'each', 'has', 'is', 'next', 'prev', 'parent', 'children',
    'toString', 'valueOf', 'eq', 'find', 'filter', 'map', 'nodes', 'node'
  ]);
  return new Proxy(doc, {
    get(target, prop) {
      // 注意顺序：cheerio 的包装对象本身是数组，`prop in target` 会让
      // `result.indexOf(x)` 命中 Array.prototype.indexOf 并返回 -1。
      // 老书源的正文脚本正是靠 result.indexOf + substring 切正文，
      // 于是「页面明明有正文，解析出来 0 字」——所以字符串方法要先于 `in` 判定。
      if (typeof prop === 'string' && !ELEMENT_METHODS.has(prop)) {
        const rawValue = raw[prop];
        if (typeof rawValue === 'function') return rawValue.bind(raw);
        if (rawValue !== undefined) return rawValue;
      }
      if (prop in target) return typeof target[prop] === 'function' ? target[prop] : target[prop];
      if (prop === 'length') return Number(target.size());
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') return () => raw;
      const text = target.toString();
      const value = text[prop];
      return typeof value === 'function' ? value.bind(text) : value;
    }
  });
}

function buildLegadoSandbox(context) {
  // source.getVariable / java.put 共用一份，调用方（引擎）负责持久化
  const vars = new Map(Object.entries(context.vars || {}));
  const state = {
    content: typeof context.result === 'string' ? context.result : toText(context.result),
    dirty: false
  };

  // 只建一次：以前 Packages / org / javax 各调一次 buildPackages()，
  // 每次都要重建 cheerio 包装和 HashMap 类，规则一多就是白花开销。
  const PKG = buildPackages();

  const java = {
    /* ---- 网络（同步桥） ---- */
    ajax: (input, extra) => {
      const { url, opts } = parseRequestArg(input, extra);
      return httpCached(url, opts);
    },
    ajaxAll: (urls) => (Array.isArray(urls) ? urls.map((u) => java.ajax(u)) : []),
    post: (url, body, headers) => httpSync(url, { method: 'POST', body: toBody(body), headers: normHeaders(headers) }),
    connect: (input, extra) => {
      const { url, opts } = parseRequestArg(input, extra);
      const text = httpSync(url, opts);
      return {
        url: () => opts.finalUrl || url,
        body: () => text,
        code: () => 200,
        headers: () => ({}),
        toString: () => text
      };
    },

    /* ---- 变量 ---- */
    get: (key) => (vars.has(String(key)) ? vars.get(String(key)) : ''),
    put: (key, value) => {
      vars.set(String(key), value);
      state.dirty = true;
      return value;
    },
    remove: (key) => {
      vars.delete(String(key));
      state.dirty = true;
    },

    /* ---- 规则求值（回到主线程用同一套引擎） ---- */
    getString: (rule, el) => evalRuleString(rule, el, context, state),
    getStringList: (rule, el, context2) => legacyList(evalRuleList(rule, el, context, state)),
    getElement: (rule, el) => {
      const list = evalRuleElements(rule, el, context, state);
      return list.length ? list[0] : null;
    },
    getElements: (rule, el) => {
      const list = evalRuleElements(rule, el, context, state);
      const html = list.join('\n');
      if (!html) return wrapNodes(cheerio.load('', { decodeEntities: false }, false), null);
      return wrapNodes(cheerio.load(html, { decodeEntities: false }, false), null);
    },
    setContent: (html) => {
      state.content = String(html ?? '');
      return state.content;
    },
    getContent: () => state.content,

    /* ---- WebView ---- */
    // Legado 里 java.webView(html, url) 会把页面丢进 WebView 执行 JS 再吐回 HTML。
    // 我们没有浏览器内核，退回原 html：只做 JS 渲染的源拿不到数据，但不会整条报错。
    webView: (html) => String(html ?? ''),
    webViewGetSource: (html) => String(html ?? ''),

    /* ---- 日志 ---- */
    log: (...args) => console.error('[legado-js]', ...args.map((a) => toText(a))),
    toast: () => {},
    longToast: () => {},
    toastLog: () => {},

    /* ---- 编码/摘要 ---- */
    base64Encode: b64,
    base64Decode: unb64,
    base64DecodeToByteArray: (v) => [...Buffer.from(String(v), 'base64')],
    md5Encode: (v) => crypto.createHash('md5').update(String(v)).digest('hex'),
    md5Encode16: (v) => crypto.createHash('md5').update(String(v)).digest('hex').slice(8, 24),
    sha1Encode: (v) => crypto.createHash('sha1').update(String(v)).digest('hex'),
    sha256Encode: (v) => crypto.createHash('sha256').update(String(v)).digest('hex'),
    hexEncodeToString: (v) => Buffer.from(String(v), 'utf8').toString('hex'),
    // 大灰狼这类聚合源把 `base64` 状态也交给 hexDecodeToString，名字是历史包袱。
    // 纯 hex 仍走原路，否则按 base64 解，避免把合法 payload 解成乱码。
    hexDecodeToString: (v) => {
      const text = String(v ?? '');
      if (text && text.length % 2 === 0 && /^[0-9a-f]+$/i.test(text)) {
        return Buffer.from(text, 'hex').toString('utf8');
      }
      return Buffer.from(text, 'base64').toString('utf8');
    },
    strToBytes: (v) => [...Buffer.from(String(v), 'utf8')],
    bytesToStr: (v) => Buffer.from(v || []).toString('utf8'),
    URLEncoder,
    URLDecoder,
    // Legado 里这两个是 URLEncoder.encode 的快捷别名，不少源直接写 java.encodeURI
    encodeURI: (v) => URLEncoder.encode(String(v ?? '')),
    encodeURIComponent: (v) => URLEncoder.encode(String(v ?? '')),
    decodeURI: (v) => URLDecoder.decode(String(v ?? '')),
    decodeURIComponent: (v) => URLDecoder.decode(String(v ?? '')),

    /* ---- 时间/文本 ---- */
    timeFormat: (ts, fmt = 'yyyy-MM-dd HH:mm') => formatTime(ts, fmt),
    toNumChapter,
    t2s: (v) => String(v ?? ''),
    s2t: (v) => String(v ?? ''),
    htmlFormat: (v) =>
      String(v ?? '')
        .split(/\r?\n/)
        .filter((x) => x.trim())
        .map((x) => `<p>${x.trim()}</p>`)
        .join('\n'),
    strFormat: (fmt, ...args) => {
      let i = 0;
      return String(fmt ?? '').replace(/%[sd]/g, () => String(args[i++] ?? ''));
    },
    randomUUID: () => crypto.randomUUID(),
    random: (n) => Math.random() * (Number(n) || 1),
    androidId: 'wanyuan',

    /* ---- Cookie ---- */
    getCookie: (url) => context.cookie || '',
    setCookie: () => {},

    /* ---- 加解密 ---- */
    aesBase64DecodeToString: (data, key, transformation, iv) =>
      safeDecrypt(data, key, transformation || 'AES/CBC/PKCS5Padding', iv, 'base64'),
    aesDecodeToString: (data, key, transformation, iv) =>
      safeDecrypt(data, key, transformation || 'AES/CBC/PKCS5Padding', iv, 'base64'),
    desBase64DecodeToString: (data, key, transformation, iv) =>
      safeDecrypt(data, key, transformation || 'DES/CBC/PKCS5Padding', iv, 'base64'),
    decryptStr: (data, key, transformation, iv) => safeDecrypt(data, key, transformation, iv, 'auto'),
    createSymmetricCrypto: (transformation, key, iv) => makeCrypto(transformation, key, iv),

    /* ---- 兼容 java.xxx 的形式 ---- */
    lang: PKG.java.lang,
    util: PKG.java.util,
    security: {
      MessageDigest: {
        getInstance: (algo) => {
          const name = String(algo || 'SHA-256').toLowerCase().replace(/[^a-z0-9]/g, '');
          return { digest: (v) => [...crypto.createHash(name).update(String(v)).digest()] };
        }
      }
    }
  };

  const source = {
    ...(context.source || {}),
    // 老版书源把这几项写成方法调用（新版是属性），不补就整条规则挂
    getKey: () => String(context.source?.bookSourceUrl || context.source?.id || ''),
    getBookSourceUrl: () => String(context.source?.bookSourceUrl || ''),
    getBookSourceName: () => String(context.source?.bookSourceName || context.source?.name || ''),
    getBookSourceKey: () => String(context.source?.bookSourceUrl || context.source?.id || ''),
    getBookSource: () => context.source || {},
    getTag: () => String(context.source?.group || ''),
    // `source.get(...)` 在书源里是两种用法混着写：多数是取网页（传 URL），
    // 也有一批源拿它读源变量（`source.get('dj_ok_line')`，等价 getVariable）。
    // 传进来的不是地址就当变量名，否则这类源一跑规则就报「非法 URL」。
    get: (url, headers) => {
      const arg = String(url ?? '').trim();
      if (arg && !/^https?:\/\//i.test(arg) && !arg.includes('/') && !arg.includes('.')) {
        return vars.get(arg) ?? '';
      }
      return httpSync(arg, { headers: normHeaders(headers) });
    },
    post: (url, body, headers) => httpSync(url, { method: 'POST', body: toBody(body), headers: normHeaders(headers) }),
    // Legado 无参返回的是「源变量 JSON 字符串」，不是对象：大量源写
    // `getArguments(source.getVariable(), 'server')`，给对象会在 JSON.parse 里炸掉，
    // 然后静默回落到默认线路。
    getVariable: (key) => (key === undefined ? Object.fromEntries(vars) : vars.get(String(key)) ?? ''),
    setVariable: (key, value) => {
      vars.set(String(key), value);
      state.dirty = true;
      return value;
    },
    getVariableMap: () => Object.fromEntries(vars),
    getLoginInfo: () => ({}),
    getLoginHeader: () => ({})
  };

  // Rhino 的 JavaImporter 是 `with(new JavaImporter(java.io, java.util)) {...}` 这种用法，
  // 拿不到就直接「JavaImporter is not defined」，整段 jsLib 报废。这里给一个按需取包的替身
  const javaImporter = function JavaImporter(...pkgs) {
    const bag = {};
    for (const pkg of pkgs) {
      const path = String(pkg?.__name || pkg || '').split('.');
      let cur = PKG;
      for (const seg of path) {
        if (cur && cur[seg]) cur = cur[seg];
        else { cur = null; break; }
      }
      if (cur && typeof cur === 'object') Object.assign(bag, cur);
    }
    return bag;
  };

  const baseBook = context.book && typeof context.book === 'object' ? context.book : {};
  const sandbox = {
    ...commonGlobals(context),
    // 老书源的写法里 `src` 就是上一步的结果（等价 result）。没有它，规则一上来就
    // 报「src is not defined」，整条详情直接挂——书海阁就是这么废的。
    src: wrapResult(context.result),
    // Legado 的 book 对象带 putVariable/getVariable（书级变量），不少源在
    // init/toc 里靠它跨步骤传值。我们落到源变量里，重启不丢。
    book: {
      ...baseBook,
      getVariable: (k) => (k === undefined ? Object.fromEntries(vars) : vars.get(String(k)) ?? ''),
      putVariable: (k, v) => {
        vars.set(String(k), v);
        state.dirty = true;
        return v;
      },
      // 书级阅读设置：我们没有「替换规则」这一层，脚本只是写开关，收下即可。
      setUseReplaceRule: () => {}
    },
    Packages: PKG,
    org: PKG.org,
    javax: PKG.javax,
    com: {},
    java,
    JavaImporter: javaImporter,
    source,
    // Legado 的 cache 分磁盘和内存两套，书源会混着用：
    // putMemory/getFromMemory 走内存，put/get 走磁盘。
    // 我们两套都落在源变量里，重启后不会丢，反而更省事。
    cache: (() => {
      const mem = new Map();
      const diskKey = (k) => `cache:${k}`;
      return {
        get: (k) => (vars.has(diskKey(k)) ? vars.get(diskKey(k)) : ''),
        put: (k, v) => vars.set(diskKey(k), v),
        delete: (k) => vars.delete(diskKey(k)),
        getFromMemory: (k) => (mem.has(String(k)) ? mem.get(String(k)) : ''),
        putMemory: (k, v) => {
          mem.set(String(k), v);
          return v;
        },
        deleteMemory: (k) => mem.delete(String(k)),
        getInt: (k) => Number(vars.get(diskKey(k))) || 0,
        putInt: (k, v) => vars.set(diskKey(k), Number(v) || 0),
        getLong: (k) => Number(vars.get(diskKey(k))) || 0,
        putLong: (k, v) => vars.set(diskKey(k), Number(v) || 0),
        getString: (k) => String(vars.get(diskKey(k)) ?? ''),
        putString: (k, v) => vars.set(diskKey(k), String(v ?? ''))
      };
    })(),
    // Legado 的 cookie 是 Java 侧实现，方法比 getCookie/setCookie 多；
    // 缺 removeCookie / getKey 会让整条 @js 规则直接抛错
    cookie: {
      getCookie: java.getCookie,
      setCookie: java.setCookie,
      removeCookie: () => {},
      getKey: (url) => {
        try {
          return new URL(String(url || context.source?.bookSourceUrl || '')).host;
        } catch {
          return '';
        }
      }
    },
    setTimeout: () => {
      throw new Error('Legado JS 规则不支持异步 setTimeout');
    }
  };
  sandbox.globalThis = sandbox;
  return {
    sandbox,
    // 返回值要跨线程 structured clone，class 实例的原型会丢（JavaString 会变成一个裸
    // {value:'…'}，调用方拿到 [object Object]）。这里先拆成原始字符串再送出去。
    post: (value) => ({
      value: value instanceof JavaString ? value.value : value,
      vars: state.dirty ? Object.fromEntries(vars) : null
    })
  };
}

/* ---------------- 规则求值桥（worker → 主线程引擎） ---------------- */

function evalRuleString(rule, el, context, state) {
  const text = String(rule ?? '');
  if (!text) return '';
  // JS 规则不能再回到 worker，直接拒绝，避免死锁
  if (/<js>|@js[:：]/.test(text)) return '';
  const html = el == null ? state.content : toText(el);
  try {
    return String(ruleBridge({ sourceId: context.sourceId, rule: text, html, baseUrl: context.baseUrl }, 'string') ?? '');
  } catch (err) {
    console.error('[ruleBridge]', err.message);
    return '';
  }
}

function evalRuleList(rule, el, context, state) {
  const text = String(rule ?? '');
  if (!text || /<js>|@js[:：]/.test(text)) return [];
  const html = el == null ? state.content : toText(el);
  try {
    const list = ruleBridge({ sourceId: context.sourceId, rule: text, html, baseUrl: context.baseUrl }, 'list');
    return Array.isArray(list) ? list.map((x) => String(x ?? '')) : [];
  } catch (err) {
    console.error('[ruleBridge:list]', err.message);
    return [];
  }
}

function evalRuleElements(rule, el, context, state) {
  const text = String(rule ?? '');
  if (!text || /<js>|@js[:：]/.test(text)) return [];
  const html = el == null ? state.content : toText(el);
  try {
    const list = ruleBridge({ sourceId: context.sourceId, rule: text, html, baseUrl: context.baseUrl }, 'elements');
    return Array.isArray(list) ? list.map((x) => String(x ?? '')).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function ruleBridge(payload, mode) {
  const bytes = Buffer.from(JSON.stringify({ ...payload, mode }), 'utf8');
  if (bytes.length > MAX) throw new Error('规则求值请求过大');
  data.set(bytes.subarray(0, MAX), 0);
  Atomics.store(ctrl, 1, bytes.length);
  Atomics.store(ctrl, 0, 1);
  parentPort.postMessage({ type: 'rule' });
  const wait = Atomics.wait(ctrl, 0, 1, 15_000);
  if (wait === 'timed-out') throw new Error('规则求值超时');
  const len = Atomics.load(ctrl, 1);
  const res = JSON.parse(Buffer.from(data.subarray(0, len)).toString('utf8'));
  if (!res.ok) throw new Error(res.error || '规则求值失败');
  return res.value;
}

/* ---------------- 通用工具 ---------------- */

/** "url,{json}" 或 (url, {headers/method/body}) 两种调用形式 */
function parseRequestArg(input, extra) {
  let url = '';
  let opts = {};
  if (input && typeof input === 'object') {
    opts = { ...input };
    url = opts.url || opts.URL || '';
    delete opts.url;
    delete opts.URL;
  } else {
    const text = String(input ?? '');
    const brace = text.indexOf(',{');
    if (brace > 0) {
      url = text.slice(0, brace).trim();
      try {
        opts = JSON.parse(text.slice(brace + 1));
      } catch {
        opts = {};
      }
    } else {
      url = text.trim();
    }
  }
  if (extra && typeof extra === 'object') opts = { ...opts, ...extra, headers: normHeaders({ ...(opts.headers || {}), ...(extra.headers || {}) }) };
  else if (typeof extra === 'string' && extra.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(extra);
      opts = { ...opts, ...parsed };
    } catch {
      /* ignore */
    }
  }
  const out = {
    headers: normHeaders(opts.headers),
    timeout: opts.timeout,
    method: String(opts.method || (opts.body ? 'POST' : 'GET')).toUpperCase(),
    body: toBody(opts.body)
  };
  return { url, opts: out };
}

/**
 * java.ajax 的进程内缓存。不少书源正文规则会去拉整本 txt 再按段落切，
 * 每章都重下一次既慢又容易被站点限速；同一个 worker 内按 URL 复用即可。
 */
const AJAX_CACHE = new Map();
const AJAX_TTL = 5 * 60_000;
const AJAX_MAX = 40;

function httpCached(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const cacheable = method === 'GET' && !opts.headers?.Range;
  const key = cacheable ? `${method} ${url}` : '';
  if (key) {
    const hit = AJAX_CACHE.get(key);
    if (hit && Date.now() - hit.at < AJAX_TTL) return hit.text;
  }
  const text = httpSync(url, opts);
  if (key && typeof text === 'string') {
    AJAX_CACHE.set(key, { text, at: Date.now() });
    while (AJAX_CACHE.size > AJAX_MAX) AJAX_CACHE.delete(AJAX_CACHE.keys().next().value);
  }
  return text;
}

function normHeaders(headers) {
  if (!headers) return {};
  if (typeof headers === 'string') {
    const out = {};
    for (const line of headers.split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  }
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k] = String(v);
  return out;
}

function toBody(body) {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

function toText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value.outerHtml === 'function') return value.outerHtml();
  if (typeof value.toString === 'function' && value.__jsoup) return value.toString();
  try {
    return String(value);
  } catch {
    return '';
  }
}

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNITS = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };

function cnToNumber(text) {
  let total = 0;
  let section = 0;
  let number = 0;
  for (const ch of String(text)) {
    if (ch in CN_DIGITS) {
      number = CN_DIGITS[ch];
    } else if (ch in CN_UNITS) {
      const unit = CN_UNITS[ch];
      if (unit >= 10000) {
        section = (section + number) * unit;
        total += section;
        section = 0;
      } else {
        section += (number || 1) * unit;
      }
      number = 0;
    }
  }
  return total + section + number;
}

/** 章节标题 → 序号，排序用（"第12章" / "第十二回" 都认） */
function toNumChapter(value) {
  const text = String(value ?? '');
  const digits = /(\d+)/.exec(text);
  if (digits) return parseInt(digits[1], 10);
  const cn = /([零〇一二两三四五六七八九十百千万亿]+)/.exec(text);
  if (cn) return cnToNumber(cn[1]);
  return 0;
}

/* ---------------- 加解密 ---------------- */

function cipherOf(transformation, key) {
  const parts = String(transformation || 'AES/CBC/PKCS5Padding').toUpperCase().split('/');
  let algo = (parts[0] || 'AES').toLowerCase();
  const mode = (parts[1] || 'CBC').toLowerCase();
  if (algo === 'aes') {
    const bits = key.length >= 32 ? 256 : key.length >= 24 ? 192 : 128;
    algo = `aes-${bits}-${mode === 'ecb' ? 'ecb' : 'cbc'}`;
  } else if (algo === 'des') {
    algo = `des-${mode === 'ecb' ? 'ecb' : 'cbc'}`;
  } else if (algo === 'desede' || algo === 'tripledes') {
    algo = `des-ede3-${mode === 'ecb' ? 'ecb' : 'cbc'}`;
  } else {
    algo = `${algo}-${mode}`;
  }
  return { algo, ecb: mode === 'ecb' };
}

function safeDecrypt(data, key, transformation, iv, encoding) {
  try {
    const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(String(key ?? ''), 'utf8');
    const { algo, ecb } = cipherOf(transformation, keyBuf);
    let input;
    if (encoding === 'hex' || (encoding === 'auto' && /^[0-9a-f]+$/i.test(String(data)) && String(data).length % 2 === 0)) {
      input = Buffer.from(String(data), 'hex');
    } else {
      input = Buffer.from(String(data ?? ''), 'base64');
    }
    const ivBuf = ecb ? null : Buffer.from(String(iv ?? ''), 'utf8');
    const decipher = crypto.createDecipheriv(algo, keyBuf, ivBuf);
    return Buffer.concat([decipher.update(input), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function makeCrypto(transformation, key, iv) {
  const keyBuf = Buffer.from(String(key ?? ''), 'utf8');
  const { algo, ecb } = cipherOf(transformation, keyBuf);
  const ivBuf = ecb ? null : Buffer.from(String(iv ?? ''), 'utf8');
  const encrypt = (data) => {
    const cipher = crypto.createCipheriv(algo, keyBuf, ivBuf);
    return Buffer.concat([cipher.update(String(data), 'utf8'), cipher.final()]);
  };
  return {
    encryptHex: (data) => encrypt(data).toString('hex'),
    encryptBase64: (data) => encrypt(data).toString('base64'),
    decryptStr: (data, isHex) => safeDecrypt(data, key, transformation, iv, isHex ? 'hex' : 'base64'),
    decryptHex: (data) => safeDecrypt(data, key, transformation, iv, 'hex'),
    decryptBase64: (data) => safeDecrypt(data, key, transformation, iv, 'base64')
  };
}

/* ---------------- drpy2 兼容环境 ---------------- */

function load$(html) {
  return cheerio.load(String(html || ''), { decodeEntities: false }, false);
}

function pdfa(html, rule) {
  const $ = load$(html);
  const seg = String(rule).split('&&');
  const selector = seg[0].trim();
  let nodes = [];
  try {
    nodes = $(selector).toArray();
  } catch {
    nodes = [];
  }
  return nodes.map((n) => {
    if (seg[1] && /^(Text|text)$/.test(seg[1].trim())) return $(n).text().trim();
    if (seg[1] && /^(Html|html)$/.test(seg[1].trim())) return $(n).html() || '';
    if (seg[1]) return ($(n).attr(seg[1].trim()) || '').trim();
    return $.html(n) || '';
  });
}

function pdfh(html, rule) {
  const arr = pdfa(html, rule);
  return arr.length ? arr[0] : '';
}

function pd(html, rule) {
  const fields = String(rule)
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  const out = {};
  fields.forEach((f, i) => {
    out[i] = pdfh(html, f);
  });
  return out;
}

function buildDrpy2Sandbox(context) {
  const VOD = context.vod || {};
  const fetchParams = { headers: { ...(context.headers || {}) } };
  const request = (url, opts = {}) => {
    const method = (opts.method || 'GET').toUpperCase();
    const headers = { ...fetchParams.headers, ...(opts.headers || {}) };
    const body = typeof opts.body === 'string' ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined;
    return httpSync(url, { method, headers, body, timeout: opts.timeout });
  };
  const joinUrl = (base, url) => {
    try {
      return new URL(url, base).toString();
    } catch {
      return url;
    }
  };
  const jsp = { pdfh, pdfa, pd };
  const sandbox = {
    ...commonGlobals(context),
    input: context.result,
    VOD,
    MY_URL: context.baseUrl || '',
    HOST: context.host || '',
    fetch_params: fetchParams,
    request,
    http: request,
    pdfh,
    pdfa,
    pd,
    jsp,
    joinUrl,
    urljoin: joinUrl,
    urlDeal: (u) => u,
    MOBILE_UA:
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36',
    PC_UA:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    print: (...a) => console.error('[drpy2]', ...a),
    log: (...a) => console.error('[drpy2]', ...a),
    setTimeout: () => {
      throw new Error('drpy2 规则不支持异步 setTimeout');
    }
  };
  sandbox.globalThis = sandbox;
  return {
    sandbox,
    post: (value) => ({ value, vod: sandbox.VOD })
  };
}

parentPort.on('message', (msg) => {
  if (msg.type !== 'eval') return;
  const mode = msg.mode || 'legado';
  const { sandbox, post } = mode === 'drpy2' ? buildDrpy2Sandbox(msg.context) : buildLegadoSandbox(msg.context);
  try {
    const filename = `${mode}-rule-${msg.id}.js`;
    // Legado 的 js 规则两种写法都常见：表达式 `(function(){...})()`，或带 return 的语句块
    let script;
    try {
      script = new vm.Script(msg.code, { filename });
    } catch (err) {
      if (!/return/i.test(msg.code)) throw err;
      script = new vm.Script(`(function(){\n${msg.code}\n})()`, { filename });
    }
    // jsLib 是书源的公共函数库（wltUrl / kbTrim 之类），Legado 会注入到每次脚本求值的全局里。
    // 用同一个 context 先跑 jsLib 再跑规则，函数声明才能被规则看见。
    const context = vm.createContext(sandbox);
    const lib = mode === 'legado' ? msg.context?.source?.jsLib : '';
    if (lib) {
      try {
        const libCode = String(lib).replace(/^\s*<js>/, '').replace(/<\/js>\s*$/, '');
        vm.runInContext(libCode, context, { timeout: 2000, filename: 'jsLib.js' });
      } catch (err) {
        console.error('[jsLib] 初始化失败：', err?.message || err);
      }
    }
    const value = script.runInContext(context, { timeout: msg.timeout || 8000 });
    parentPort.postMessage({ type: 'result', id: msg.id, ok: true, value: serialize(post(value)) });
  } catch (err) {
    // 报错只给一句「Invalid or unexpected token」，源码里几百条规则根本找不到是哪条。
    // 把出错那段的前 120 字带上，修源的人一眼就知道该改哪。
    const rawCode = typeof msg.code === 'string' ? msg.code : '';
    const head = rawCode.replace(/^\s*<js>/, '').replace(/^\s*@js:\s*/, '').replace(/\s+/g, ' ').slice(0, 120);
    const where = head ? `｜规则：${head}` : '';
    parentPort.postMessage({ type: 'result', id: msg.id, ok: false, error: String(err?.message || err) + where });
  }
});

/**
 * 把返回值洗成能跨线程序列化的普通数据。
 *
 * 坑在这儿：jsoup/cheerio 包装对象的属性全是函数，`JSON.stringify` 会把它们全丢掉，
 * 只剩 `{"__jsoup":true,"length":1}`。而 Legado 的 `<js>` 章节规则恰恰是
 * `org.jsoup.Jsoup.parse(html).select("a")` 这种写法，回来就是一个包装对象集合。
 * 旧版直接 stringify，结果章节名变成这串 JSON、章节地址变成 baseUrl + 这串 JSON，
 * 真机上表现为漫画 124 章点开全 404（日志里那串 `%7B%22__jsoup%22...`）。
 *
 * 所以包装对象一律先 `toString()`（= outerHtml），再往下递归。
 */
function deepPlain(v, depth = 0) {
  if (depth > 8) return '';
  if (v === undefined || v === null) return '';
  const t = typeof v;
  if (t === 'string') return v;
  if (t === 'number' || t === 'boolean' || t === 'bigint') return v;
  if (t === 'function') return '';
  if (Array.isArray(v)) return v.map((x) => deepPlain(x, depth + 1));
  if (v.__jsoup || v.__node !== undefined) {
    return typeof v.toString === 'function' ? v.toString() : '';
  }
  const out = {};
  for (const [k, val] of Object.entries(v)) out[k] = deepPlain(val, depth + 1);
  return out;
}

function serialize(v) {
  if (v === undefined || v === null) return '';
  const t = typeof v;
  if (t === 'string' || t === 'number' || t === 'boolean') return String(v);
  try {
    return deepPlain(v);
  } catch {
    try {
      return JSON.parse(JSON.stringify(v));
    } catch {
      return String(v);
    }
  }
}
