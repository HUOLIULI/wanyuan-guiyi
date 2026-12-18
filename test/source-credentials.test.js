import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialStore } from '../src/core/credentials.js';
import { loginHosts, headerWithCookie, headerWithCustom, headersFromInput, hasLoginCookie } from '../src/adapters/legado/login.js';
import { mergeHeaders, headerObject } from '../src/core/headers.js';
import { canUseCredentials, canUseHeaderCredentials } from '../src/core/credentials.js';

test('请求头凭证覆盖 TVBox / Drpy / Python，密码登录仍只给 Legado', () => {
  assert.equal(canUseHeaderCredentials('legado'), true);
  assert.equal(canUseHeaderCredentials('tvbox-json'), true);
  assert.equal(canUseHeaderCredentials('drpy3'), true);
  assert.equal(canUseHeaderCredentials('tvbox-py'), true);
  assert.equal(canUseHeaderCredentials('catvod'), false);
  assert.equal(canUseHeaderCredentials(''), false);
  assert.equal(canUseCredentials('tvbox-json'), false);
  assert.equal(canUseCredentials('legado'), true);
});

test('凭证落盘加密，meta 不返回明文密码', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wy-cred-'));
  const store = CredentialStore.for(dir);
  store.set('s1', { email: 'me@example.com', password: 'secret-pass', deviceId: 'dev1' });
  const raw = fs.readFileSync(path.join(dir, 'credentials.json'), 'utf8');
  assert.equal(raw.includes('secret-pass'), false);
  const hit = store.get('s1');
  assert.equal(hit.email, 'me@example.com');
  assert.equal(hit.password, 'secret-pass');
  const meta = store.meta('s1');
  assert.equal(meta.hasPassword, true);
  assert.equal(meta.email, undefined);
  assert.match(meta.emailMasked, /@example\.com$/);
  store.remove('s1');
  assert.equal(store.get('s1'), null);
});

test('登录线路优先 v4/v2，不等登录页 503 的 v5', () => {
  const raw = { jsLib: "host = ['https://v5.langge.uk','https://v4.langge.uk','https://v2.langge.uk']" };
  assert.deepEqual(loginHosts(raw), ['https://v4.langge.uk', 'https://v2.langge.uk', 'https://v5.langge.uk']);
});

test('Cookie 写回时不覆盖源里的 UA，也不叠加旧 token', () => {
  const header = '{"User-Agent":"UA","Cookie":"qttoken=old; deviceId=old; foo=1"}';
  const next = JSON.parse(headerWithCookie(header, 'newkey', 'dev2'));
  assert.equal(next['User-Agent'], 'UA');
  assert.match(next.Cookie, /qttoken=newkey/);
  assert.match(next.Cookie, /deviceId=dev2/);
  assert.match(next.Cookie, /foo=1/);
  assert.equal(/qttoken=old/.test(next.Cookie), false);
  assert.equal(hasLoginCookie(next), true);
});

test('邮箱密码登录：换到 key 后用 user_api 验证', async () => {
  const http = await import('node:http');
  const { passwordLogin } = await import('../src/adapters/legado/login.js');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/login_api') {
        const d = JSON.parse(body || '{}');
        res.end(JSON.stringify(d.register_email === 'me@example.com' && d.password === 'ok' ? { code: 0, key: 'tok-1' } : { code: 1, msg: '密码错误' }));
      } else if (req.url === '/user_api') {
        res.end(JSON.stringify(/qttoken=tok-1/.test(req.headers.cookie || '') ? { id: 7, email: 'me@example.com', nickname: '我' } : { id: 0, msg: '未登录' }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const out = await passwordLogin({ jsLib: `host = ['http://127.0.0.1:${port}']` }, {
      email: 'me@example.com',
      password: 'ok',
      deviceId: 'dev1'
    });
    assert.equal(out.key, 'tok-1');
    assert.equal(out.user.nickname, '我');
  } finally {
    server.close();
  }
});

test('适配器启动时用已保存凭证自动登录并写回 Cookie', async () => {
  const http = await import('node:http');
  const { LegadoAdapter } = await import('../src/adapters/legado/index.js');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/login_api') res.end(JSON.stringify({ code: 0, key: 'tok-auto' }));
      else if (req.url === '/user_api') res.end(JSON.stringify({ id: 1, email: 'a@b.c', nickname: 'n' }));
      else res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wy-auto-'));
  CredentialStore.for(dir).set('t', { email: 'a@b.c', password: 'p', deviceId: 'd' });
  const raw = {
    bookSourceName: 't',
    bookSourceUrl: `http://127.0.0.1:${port}`,
    bookSourceType: 0,
    loginUrl: 'x',
    jsLib: `host = ['http://127.0.0.1:${port}']`,
    searchUrl: '',
    ruleSearch: {},
    ruleBookInfo: {},
    ruleToc: {},
    ruleContent: {}
  };
  const adapter = new LegadoAdapter(
    { id: 't', name: 't', engine: 'legado', mediaType: 'novel', raw },
    { config: { configDir: dir } }
  );
  try {
    await adapter.init();
    assert.match(adapter.src.header.Cookie, /qttoken=tok-auto/);
    assert.equal(CredentialStore.for(dir).get('t').token, 'tok-auto');
  } finally {
    server.close();
  }
});


test('密码登录策略：只对 Legado 书源开放', () => {
  assert.equal(canUseCredentials('legado'), true);
  assert.equal(canUseCredentials('legado-rss'), true);
  assert.equal(canUseCredentials('tvbox-json'), false);
  assert.equal(canUseCredentials('tvbox-py'), false);
  assert.equal(canUseCredentials('drpy3'), false);
  assert.equal(canUseCredentials('catvod'), false);
});

test('Legado 自定义 Cookie：解析后覆盖，不丢 UA', () => {
  const custom = headersFromInput('Cookie: sid=abc; theme=dark\nAuthorization: Bearer xyz');
  assert.equal(custom.Cookie, 'sid=abc; theme=dark');
  assert.equal(custom.Authorization, 'Bearer xyz');
  const next = JSON.parse(headerWithCustom('{"User-Agent":"UA","Cookie":"old=1"}', custom));
  assert.equal(next['User-Agent'], 'UA');
  assert.equal(next.Cookie, 'sid=abc; theme=dark');
  assert.equal(next.Authorization, 'Bearer xyz');
  assert.deepEqual(headersFromInput('qttoken=1; deviceId=2'), { Cookie: 'qttoken=1; deviceId=2' });
});

test('请求头合并工具：JSON / 对象 / Cookie 大小写归一', () => {
  const merged = mergeHeaders('{"User-Agent":"UA","cookie":"old=1"}', { Cookie: 'sid=new', Authorization: 'Bearer t' }, { Referer: 'https://a.test' });
  assert.equal(merged['User-Agent'], 'UA');
  assert.equal(merged.Cookie, 'sid=new');
  assert.equal(merged.cookie, undefined);
  assert.equal(merged.Authorization, 'Bearer t');
  assert.equal(merged.Referer, 'https://a.test');
  assert.deepEqual(headerObject('not-json'), {});
});
