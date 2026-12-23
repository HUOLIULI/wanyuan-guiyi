/**
 * 受控远程拉取：内网地址、非法协议和跨域重定向凭证都要在入口挡住。
 *
 * 不访问任何真实站点；私网用例在校验阶段就抛错，不会发出请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchText, safeRedirectHeaders } from '../src/core/safe-fetch.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

test('安全拉取：内网地址直接拒绝，不发起请求', async () => {
  await assert.rejects(() => fetchText('http://127.0.0.1:7788/config'), /拒绝访问内网地址/);
  await assert.rejects(() => fetchText('http://localhost:7788/config'), /拒绝访问内网地址/);
  await assert.rejects(() => fetchText('http://169.254.169.254/latest/meta-data'), /拒绝访问内网地址/);
});

test('安全拉取：重定向到 169.254/127.0.0.1 在第二跳被拦，不发出请求', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
  };
  await assert.rejects(
    () => fetchText('https://public.example.com/config', { fetchImpl, lookup: publicLookup }),
    /拒绝访问内网地址/
  );
  assert.equal(calls.length, 1, '只允许发出第一跳，30x 目标必须在校验阶段被拦');
});

test('安全拉取：响应体超过 maxBytes 立即失败', async () => {
  const chunk = new Uint8Array(8);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.close();
    }
  });
  await assert.rejects(
    () => fetchText('https://public.example.com/big', {
      fetchImpl: async () => new Response(body, { status: 200 }),
      lookup: publicLookup,
      maxBytes: 10
    }),
    /上限/
  );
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
