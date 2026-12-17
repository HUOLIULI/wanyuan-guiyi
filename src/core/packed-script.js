/**
 * drpy 脚本有可能是压缩包。
 *
 * 现状：vendor 里有 5 个源不是明文 JS，而是 `base64(gzip(js))`（以 H4sI 开头）。
 * 旧实现把整串 base64 丢进沙箱，第一行就 `Invalid or unexpected token`，
 * 源池里看着有源、体检必挂。这里统一拆包，拆不出来就明确标成加密包。
 */
import zlib from 'node:zlib';

const JS_HINT = /(var|let|const)\s+rule|function\s|=>|export\s+default|import\s|globalThis\.|@header/;
const B64 = /^[A-Za-z0-9+/=\s]+$/;

/** 判断脚本形态：plain / gzip-base64 / base64-binary / empty。不抛异常。 */
export function inspectScript(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { kind: 'empty', code: '', reason: '脚本为空' };
  if (JS_HINT.test(text)) return { kind: 'plain', code: text, reason: '' };
  if (text.length > 80 && B64.test(text)) {
    const buf = Buffer.from(text.replace(/\s+/g, ''), 'base64');
    if (buf[0] === 0x1f && buf[1] === 0x8b) return { kind: 'gzip-base64', code: '', reason: 'base64(gzip(js))' };
    return { kind: 'base64-binary', code: '', reason: 'base64 二进制包（加密或未知格式）' };
  }
  return { kind: 'plain', code: text, reason: '' };
}

/** 解出可执行 JS；拆不出来返回 null，由调用方决定报错文案。 */
export function unpackScript(raw) {
  const info = inspectScript(raw);
  if (info.kind === 'plain' || info.kind === 'empty') return { ...info, code: info.code };
  if (info.kind !== 'gzip-base64') return { ...info, code: '' };
  try {
    const code = zlib.gunzipSync(Buffer.from(String(raw).replace(/\s+/g, ''), 'base64')).toString('utf8');
    if (!JS_HINT.test(code)) return { ...info, code: '', reason: 'gzip 解出的内容不像 JS' };
    return { kind: 'gzip-base64', code, reason: '' };
  } catch (err) {
    return { ...info, code: '', reason: `gzip 解包失败：${err.message}` };
  }
}
