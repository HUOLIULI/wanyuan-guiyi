import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { inspectScript, unpackScript } from '../src/core/packed-script.js';
import { transformEsm } from '../src/adapters/drpy/sandbox.js';

test('base64(gzip(js)) 能还原成明文脚本', () => {
  const code = "var rule = { title: 'x', host: 'https://x' };";
  const packed = zlib.gzipSync(Buffer.from(code)).toString('base64');
  assert.equal(inspectScript(packed).kind, 'gzip-base64');
  assert.equal(unpackScript(packed).code, code);
});

test('加密二进制包不当成可执行脚本', () => {
  const packed = Buffer.alloc(120, 0x87).toString('base64');
  const out = unpackScript(packed);
  assert.equal(out.kind, 'base64-binary');
  assert.equal(out.code, '');
});

test('ESM 命名导出会挂到 module.exports 上', () => {
  const out = transformEsm(
    "import x from 'y';\nexport function home() { return 1; }\nexport const search = () => 2;\nexport { home as index };\n"
  );
  assert.ok(out.includes('function home()'));
  assert.ok(out.includes('const search ='));
  assert.ok(out.includes('module.exports["home"] = home'));
  assert.ok(out.includes('module.exports["index"] = home'));
});
