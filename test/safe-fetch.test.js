/**
 * 受控远程拉取：内网地址、非法协议和跨域重定向凭证都要在入口挡住。
 *
 * 不访问任何真实站点；私网用例在校验阶段就抛错，不会发出请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchText, safeRedirectHeaders } from '../src/core/safe-fetch.js';

test('安全拉取：内网地址直接拒绝，不发起请求', async () => {
  await assert.rejects(() => fetchText('http://127.0.0.1:7788/config'), /拒绝访问内网地址/);
  await assert.rejects(() => fetchText('http://localhost:7788/config'), /拒绝访问内网地址/);
  await assert.rejects(() => fetchText('http://169.254.169.254/latest/meta-data'), /拒绝访问内网地址/);
});

test('安全拉取：非 http/https 拒绝', async () => {
  await assert.rejects(() => fetchText('file:///etc/passwd'), /只允许/);
});

test('跨域重定向剥掉 Cookie/Authorization，同源保留', () => {
  const headers = {
    Cookie: 'sid=secret',
    Authorization: 'Bearer secret',
    'User-Agent': 'WanYuan',
    Accept: 'application/json',
    'X-Api-Key': 'secret'
  };
  const same = safeRedirectHeaders(headers, 'https://a.example.com/x', 'https://a.example.com/y');
  assert.deepEqual(same, headers);

  const cross = safeRedirectHeaders(headers, 'https://a.example.com/x', 'https://b.example.com/y');
  assert.equal(cross.Cookie, undefined);
  assert.equal(cross.Authorization, undefined);
  assert.equal(cross['X-Api-Key'], undefined);
  assert.equal(cross['User-Agent'], 'WanYuan');
  assert.equal(cross.Accept, 'application/json');
});
