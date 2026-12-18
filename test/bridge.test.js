import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createBridge, proxyUpgrade } from '../src/kernel/bridge.js';

/** 起一个假子服务：根路径 404（没有首页），/api/status 401（要鉴权）。 */
function fakeUpstream(rootStatus) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/status')) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('Unauthorized');
      return;
    }
    res.writeHead(rootStatus, { 'content-type': 'text/plain' });
    res.end('nope');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

/** 把桥挂到一个真端口上，像 app.js 那样按前缀分发。 */
function hostBridge(bridge, prefix) {
  const server = http.createServer((req, res) => {
    const rest = req.url.slice(prefix.length) || '/';
    bridge(req, res, rest.split('?')[0]);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('桥接：模块根路径 404 换成人话说明页，接口 401 原样透传', async () => {
  const up = await fakeUpstream(404);
  const bridge = createBridge({ port: up.address().port, prefix: '/m/music', name: '音乐同步' });
  const shell = await hostBridge(bridge, '/m/music');
  const base = `http://127.0.0.1:${shell.address().port}`;

  const root = await fetch(`${base}/m/music/`);
  const html = await root.text();
  assert.equal(root.status, 200);
  assert.match(html, /音乐同步 已在运行/);
  assert.match(html, /没有首页/);
  assert.match(html, /<meta charset="utf-8">/);

  const api = await fetch(`${base}/m/music/api/status`);
  assert.equal(api.status, 401);

  await new Promise((r) => shell.close(r));
  await new Promise((r) => up.close(r));
});

test('桥接：根路径正常返回的模块不被改写', async () => {
  const up = await fakeUpstream(200);
  const bridge = createBridge({ port: up.address().port, prefix: '/m/danmu', name: '弹幕' });
  const shell = await hostBridge(bridge, '/m/danmu');
  const root = await fetch(`http://127.0.0.1:${shell.address().port}/m/danmu/`);
  assert.equal(root.status, 200);
  assert.equal(await root.text(), 'nope');
  await new Promise((r) => shell.close(r));
  await new Promise((r) => up.close(r));
});

test('桥接：声明 rewriteHtml 时把根路径改写到模块前缀，并补 base', async () => {
  const up = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>t</title></head><body><link href="/assets/a.css"><script>fetch("/api/list")</script><img src="//cdn.x/a.png"></body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const bridge = createBridge({ port: up.address().port, prefix: '/m/jdd', rewriteHtml: true });
  const shell = await hostBridge(bridge, '/m/jdd');
  const html = await (await fetch(`http://127.0.0.1:${shell.address().port}/m/jdd/`)).text();

  assert.match(html, /<base href="\/m\/jdd\/">/);
  assert.match(html, /href="\/m\/jdd\/assets\/a\.css"/);
  assert.match(html, /fetch\("\/m\/jdd\/api\/list"\)/);
  assert.match(html, /src="\/\/cdn\.x\/a\.png"/, '协议相对地址不能被改写');

  await new Promise((r) => shell.close(r));
  await new Promise((r) => up.close(r));
});

test('桥接：没声明 rewriteHtml 的模块保持原样', async () => {
  const up = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<a href="/x">x</a>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const bridge = createBridge({ port: up.address().port, prefix: '/m/music' });
  const shell = await hostBridge(bridge, '/m/music');
  const html = await (await fetch(`http://127.0.0.1:${shell.address().port}/m/music/`)).text();
  assert.match(html, /href="\/x"/);
  await new Promise((r) => shell.close(r));
  await new Promise((r) => up.close(r));
});

test('桥接：子服务的 301/302 带上模块前缀，别把浏览器甩出 /m/<id>/', async () => {
  const up = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.url.startsWith('/admin')) {
        res.writeHead(301, { location: '/admin/dashboard' });
        res.end();
        return;
      }
      res.writeHead(302, { location: `http://127.0.0.1:${s.address().port}/login` });
      res.end();
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const bridge = createBridge({ port: up.address().port, prefix: '/m/music', name: '音乐同步' });
  const shell = await hostBridge(bridge, '/m/music');
  const base = `http://127.0.0.1:${shell.address().port}`;

  const a = await fetch(`${base}/m/music/admin`, { redirect: 'manual' });
  assert.equal(a.status, 301);
  assert.equal(a.headers.get('location'), '/m/music/admin/dashboard');

  const b = await fetch(`${base}/m/music/other`, { redirect: 'manual' });
  assert.equal(b.headers.get('location'), '/m/music/login');

  await new Promise((r) => shell.close(r));
  await new Promise((r) => up.close(r));
});

test('桥接：外站 302 保留绝对地址，别把音频/图床改成本地路径', async () => {
  const up = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      res.writeHead(302, { location: 'https://cdn.example.com/a.mp3?x=1&y=2' });
      res.end();
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const bridge = createBridge({ port: up.address().port, prefix: '/m/music' });
  const shell = await hostBridge(bridge, '/m/music');
  const r = await fetch(`http://127.0.0.1:${shell.address().port}/m/music/stream`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://cdn.example.com/a.mp3?x=1&y=2');
  await new Promise((r2) => shell.close(r2));
  await new Promise((r2) => up.close(r2));
});

test('桥接：路由抹掉末尾斜杠时，带 query 的目录请求仍按原路径转发', async () => {
  // 复现聚多多前端：`/__jdd/frame/duanju/?t=1`。路由层把 rest 归一成不带斜杠，
  // 上游 express 收到 `/__jdd/frame/duanju?t=1` 会匹配不到目录首页而 404。
  const up = http.createServer((req, res) => {
    if (req.url === '/__jdd/frame/duanju/?t=1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html>frame-index</html>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('no');
  });
  await new Promise((resolve) => up.listen(0, '127.0.0.1', resolve));

  const bridge = createBridge({ port: up.address().port, prefix: '', name: '聚多多' });
  const shell = http.createServer((req, res) => {
    // 故意模拟真实路由：rest 去掉 query 和末尾斜杠
    bridge(req, res, req.url.split('?')[0].replace(/\/$/, ''));
  });
  await new Promise((resolve) => shell.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${shell.address().port}`;

  const res = await fetch(`${base}/__jdd/frame/duanju/?t=1`, { headers: { accept: 'text/html', connection: 'close' } });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /frame-index/);

  await res.body?.cancel().catch(() => {});
  shell.closeAllConnections?.();
  up.closeAllConnections?.();
  up.close();
  shell.close();
});

test('模块 WebSocket：port 传函数时能解析当前端口并完成握手透传', async () => {
  // 复现 supervisor 自动重启换端口：桥每次请求取 portOf()，不能在模块启动时把端口闭包死。
  const sockets = new Set();
  const track = (server) => server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  const up = http.createServer((req, res) => {
    res.writeHead(200);
    res.end('http');
  });
  track(up);
  up.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.write('module-ws-ok');
  });
  await new Promise((resolve) => up.listen(0, '127.0.0.1', resolve));

  const shell = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  track(shell);
  shell.on('upgrade', proxyUpgrade({ port: () => up.address().port, name: '音乐同步' }));
  await new Promise((resolve) => shell.listen(0, '127.0.0.1', resolve));

  const client = net.connect(shell.address().port, '127.0.0.1');
  sockets.add(client);
  const chunks = [];
  const handshake = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket 握手超时')), 3000);
    client.on('data', (buf) => {
      chunks.push(buf);
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.includes('module-ws-ok')) {
        clearTimeout(timer);
        resolve(text);
      }
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    client.write(
      'GET /m/music/socket?token=secret HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${shell.address().port}\r\n` +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
  });

  assert.match(handshake, /101 Switching Protocols/);
  assert.match(handshake, /module-ws-ok/);
  // 升级连接不属于普通 HTTP 连接，closeAllConnections 不会收它；显式销毁，避免测试进程挂住。
  for (const socket of sockets) socket.destroy();
  shell.close();
  up.close();
});
