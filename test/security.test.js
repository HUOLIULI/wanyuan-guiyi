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
