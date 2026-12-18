/**
 * 出站 SSRF 防线：字符串黑名单不够，必须看 DNS 解析结果。
 * 用注入的 lookup 复现 localtest.me / metadata.google.internal 这类别名。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateHost, isPrivateAddress, assertPublicUrl } from '../src/core/http.js';

test('内网地址识别覆盖 IPv4 / IPv6 / 保留段', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.1.1', '198.18.0.1', '224.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(isPrivateAddress('fd00::1'), true);
  assert.equal(isPrivateAddress('fe80::1'), true);
  assert.equal(isPrivateAddress('::ffff:127.0.0.1'), true);
});

test('私有域名/保留域名直接拒绝', () => {
  assert.equal(isPrivateHost('localhost'), true);
  assert.equal(isPrivateHost('metadata.google.internal'), true);
  assert.equal(isPrivateHost('printer.local'), true);
  assert.equal(isPrivateHost('example.com'), false);
});

test('DNS 解析到内网时拒绝，解析到公网时放行', async () => {
  const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];
  await assert.rejects(
    () => assertPublicUrl('http://localtest.me/x', { lookup: privateLookup }),
    /拒绝访问内网地址/
  );
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const u = await assertPublicUrl('https://example.com/a', { lookup: publicLookup });
  assert.equal(u.hostname, 'example.com');
});

test('非 http(s) 和直接内网 IP 都被拒绝', async () => {
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), /http\/https/);
  await assert.rejects(() => assertPublicUrl('http://169.254.169.254/latest/meta-data'), /拒绝访问内网地址/);
});

/**
 * 管理页 CSP：页面本身是内联脚本拼出来的，不能靠“关掉脚本检查”省事。
 * 这里守住两条线：脚本必须带 nonce；页面里不能再出现 javascript: 伪链接。
 */
import fs from 'node:fs';
const adminPage = fs.readFileSync(new URL('../src/server/admin/page.html', import.meta.url), 'utf8');
const adminJs = fs.readFileSync(new URL('../src/server/admin.js', import.meta.url), 'utf8');
const appJs = fs.readFileSync(new URL('../src/server/app.js', import.meta.url), 'utf8');

test('管理页不再使用 javascript: 伪链接', () => {
  assert.doesNotMatch(adminPage, /javascript:/i);
});

test('管理页脚本走 nonce CSP，脚本侧不放开 unsafe-inline', () => {
  assert.match(appJs, /content-security-policy/);
  assert.match(appJs, /script-src 'nonce-/);
  assert.match(adminJs, /<script nonce="\$\{esc\(nonce\)\}">/);
  assert.doesNotMatch(appJs, /script-src[^\n]*unsafe-inline/);
});
