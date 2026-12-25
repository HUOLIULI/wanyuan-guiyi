#!/usr/bin/env node
/**
 * 可重复验证：本机/局域网 IPTV 订阅的 allowPrivate 显式开关。
 *
 * 为什么要这个脚本：allowPrivate 在三轮里已经断过两次（导入器、EPG），
 * 每次都是「配置写了但没人透传」，靠读代码结论不可信。这里用真实入口打一遍：
 *   ① 默认（不配 allowPrivate）→ 加 http://127.0.0.1:<port>/list.txt 必须被 SSRF 拦；
 *   ② server.allowPrivate=true → 同一条地址必须成功入库并解析出频道；
 *   ③ 局域网地址（本机第二块回环 127.0.0.2）在开启后同样放行，未开启同样被拦。
 *
 * 用法：node scripts/verify-allow-private.mjs
 * 产物：audit-stage3/allow-private/{result.json,on.log,off.log,list.txt}
 */
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'audit-stage3/allow-private');
const UP_PORT = 18090;
const PORT_OFF = 7892;
const PORT_ON = 7893;
const TOKEN_OFF = 'apoff7892';
const TOKEN_ON = 'apon7893';

const LIST = `#EXTM3U
央视,#genre#\nCCTV1,http://up.example/cctv1.m3u8\nCCTV2,http://up.example/cctv2.m3u8\n`;
const LIST2 = `#EXTM3U
卫视,#genre#\n湖南卫视,http://up.example/hunan.m3u8\n`;

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitPort(port, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.status === 204 || res.status === 200) return true;
    } catch { /* not up yet */ }
    await wait(300);
  }
  return false;
}

async function prepareConfig(name, { allowPrivate }) {
  const dir = path.join(OUT, 'cfg', name);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  // 只写必要配置：iptv 打开，其余走默认；不复制仓库 config 避免带上真实源
  // 唯一真配置入口是 <configDir>/sources.json（src/index.js:71-72 读的就是它），
  // 不是 config.json。iptv.enabled 与 allowPrivate 都必须写在这里。
  await fs.writeFile(path.join(dir, 'sources.json'), JSON.stringify({
    version: 2,
    sources: [],
    iptv: { enabled: true },
    server: allowPrivate ? { allowPrivate: true } : {},
    ...(allowPrivate ? { allowPrivate: true } : {})
  }, null, 2));
  return dir;
}

function startInstance({ cfgDir, port, token, logFile }) {
  const log = spawn('bash', ['-lc',
    `cd ${JSON.stringify(ROOT)} && setsid env WANYUAN_CONFIG=${JSON.stringify(cfgDir)} WANYUAN_PORT=${port} WANYUAN_TOKEN=${token} node src/index.js serve > ${JSON.stringify(logFile)} 2>&1 < /dev/null &`
  ]);
  return log;
}

async function api(port, token, method, p, body) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-wanyuan-token': token, authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep text */ }
  return { status: res.status, json, text: text.slice(0, 800) };
}

async function main() {
  await fs.mkdir(OUT, { recursive: true });
  await fs.writeFile(path.join(OUT, 'list.txt'), LIST);
  await fs.writeFile(path.join(OUT, 'list2.txt'), LIST2);

  // 上游：本机静态 txt 服务，只绑 127.0.0.1（等同局域网私网地址）
  const up = http.createServer((req, res) => {
    const body = req.url.includes('list2') ? LIST2 : LIST;
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(body);
  });
  await new Promise((r) => up.listen(UP_PORT, '0.0.0.0', r));

  const result = { at: new Date().toISOString(), upstream: `http://127.0.0.1:${UP_PORT}/list.txt`, cases: [] };
  try {
    // ── 默认：必须拦 ──
    const cfgOff = await prepareConfig('off', { allowPrivate: false });
    startInstance({ cfgDir: cfgOff, port: PORT_OFF, token: TOKEN_OFF, logFile: path.join(OUT, 'off.log') });
    if (!(await waitPort(PORT_OFF))) throw new Error('默认实例没起来');
    const off = await api(PORT_OFF, TOKEN_OFF, 'POST', '/api/v1/iptv/sources', { url: `http://127.0.0.1:${UP_PORT}/list.txt` });
    result.cases.push({ case: '默认：本机 txt 订阅', expect: '被拦', status: off.status, body: off.json || off.text });
    const offList = await api(PORT_OFF, TOKEN_OFF, 'GET', '/api/v1/iptv/sources');
    result.cases.push({ case: '默认：源清单不应新增', count: (offList.json?.data || offList.json || []).length ?? null });

    // ── 显式开启：必须放行 ──
    const cfgOn = await prepareConfig('on', { allowPrivate: true });
    startInstance({ cfgDir: cfgOn, port: PORT_ON, token: TOKEN_ON, logFile: path.join(OUT, 'on.log') });
    if (!(await waitPort(PORT_ON))) throw new Error('开启实例没起来');
    const on = await api(PORT_ON, TOKEN_ON, 'POST', '/api/v1/iptv/sources', { url: `http://127.0.0.1:${UP_PORT}/list.txt` });
    result.cases.push({ case: '显式：本机 txt 订阅', expect: '成功入库', status: on.status, body: on.json || on.text });
    const onList = await api(PORT_ON, TOKEN_ON, 'GET', '/api/v1/iptv/sources');
    const items = onList.json?.data || onList.json || [];
    result.cases.push({ case: '显式：源清单条数', count: Array.isArray(items) ? items.length : null,
      channels: Array.isArray(items) ? (items[0]?.items?.length ?? null) : null });
    // 局域网第二块回环（模拟局域网 IP）
    const lan = await api(PORT_ON, TOKEN_ON, 'POST', '/api/v1/iptv/sources', { url: `http://127.0.0.2:${UP_PORT}/list2.txt` });
    result.cases.push({ case: '显式：127.0.0.2 订阅', expect: '成功入库', status: lan.status, body: lan.json || lan.text });
    const lanOff = await api(PORT_OFF, TOKEN_OFF, 'POST', '/api/v1/iptv/sources', { url: `http://127.0.0.2:${UP_PORT}/list2.txt` });
    result.cases.push({ case: '默认：127.0.0.2 订阅', expect: '被拦', status: lanOff.status, body: lanOff.json || lanOff.text });
  } finally {
    for (const port of [PORT_OFF, PORT_ON]) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null);
        if (res) await api(port, port === PORT_ON ? TOKEN_ON : TOKEN_OFF, 'POST', '/api/v1/shutdown', {}).catch(() => {});
      } catch { /* ignore */ }
    }
    up.close();
    await fs.writeFile(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  }
}

main().catch((err) => {
  console.error('FAILED', err?.stack || err);
  process.exit(1);
});
