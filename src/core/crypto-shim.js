/** CryptoJS 兼容子集（AES/DES/MD5/SHA/编码），供 Legado JS 与 drpy 沙箱共用。 */
import crypto from 'node:crypto';

export function makeCryptoJs() {
  const enc = {
    Utf8: { parse: (s) => Buffer.from(String(s), 'utf8'), stringify: (b) => Buffer.from(b).toString('utf8') },
    Base64: { parse: (s) => Buffer.from(String(s), 'base64'), stringify: (b) => Buffer.from(b).toString('base64') },
    Hex: { parse: (s) => Buffer.from(String(s), 'hex'), stringify: (b) => Buffer.from(b).toString('hex') },
    Latin1: { parse: (s) => Buffer.from(String(s), 'latin1'), stringify: (b) => Buffer.from(b).toString('latin1') }
  };
  const mode = { ECB: 'ecb', CBC: 'cbc', CFB: 'cfb', OFB: 'ofb', CTR: 'ctr' };
  const pad = { Pkcs7: 'pkcs7', NoPadding: 'none', ZeroPadding: 'zero' };
  const toBuf = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8'));

  function normalizeKey(key, algo) {
    const need = algo.includes('256') ? 32 : algo.includes('192') ? 24 : 16;
    const b = toBuf(key);
    if (b.length === need) return b;
    return Buffer.concat([b, Buffer.alloc(need)]).subarray(0, need);
  }

  function cipher(method) {
    return {
      encrypt(message, key, cfg = {}) {
        const algo = method === 'AES' ? `aes-${(normalizeKey(key, 'aes-128')).length * 8}-${cfg.mode || 'cbc'}` : String(method).toLowerCase();
        const c = crypto.createCipheriv(algo, normalizeKey(key, algo), cfg.iv ? toBuf(cfg.iv) : null);
        c.setAutoPadding((cfg.padding || 'pkcs7') !== 'none');
        return { toString: () => Buffer.concat([c.update(toBuf(message)), c.final()]).toString('base64') };
      },
      decrypt(cipherText, key, cfg = {}) {
        const algo = method === 'AES' ? `aes-${(normalizeKey(key, 'aes-128')).length * 8}-${cfg.mode || 'cbc'}` : String(method).toLowerCase();
        const d = crypto.createDecipheriv(algo, normalizeKey(key, algo), cfg.iv ? toBuf(cfg.iv) : null);
        d.setAutoPadding((cfg.padding || 'pkcs7') !== 'none');
        const input = Buffer.from(String(cipherText), 'base64');
        return { toString: () => Buffer.concat([d.update(input), d.final()]).toString('utf8') };
      }
    };
  }

  return {
    enc,
    mode,
    pad,
    AES: cipher('AES'),
    DES: cipher('DES'),
    MD5: (s) => ({ toString: () => crypto.createHash('md5').update(String(s)).digest('hex') }),
    SHA1: (s) => ({ toString: () => crypto.createHash('sha1').update(String(s)).digest('hex') }),
    SHA256: (s) => ({ toString: () => crypto.createHash('sha256').update(String(s)).digest('hex') }),
    HmacSHA256: (s, key) => ({
      toString: () => crypto.createHmac('sha256', String(key)).update(String(s)).digest('hex')
    }),
    lib: { WordArray: { random: (n) => crypto.randomBytes(n) } }
  };
}

export const md5 = (s) => crypto.createHash('md5').update(String(s)).digest('hex');
export const base64Encode = (s) => Buffer.from(String(s), 'utf8').toString('base64');
export const base64Decode = (s) => Buffer.from(String(s), 'base64').toString('utf8');
