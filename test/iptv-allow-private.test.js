import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IptvManager } from '../src/iptv/store.js';

/**
 * 回归：本机/局域网 IPTV 订阅与 EPG 的私网放行必须走**显式开关**。
 *
 * 根因（V50 发现）：`src/index.js` 只把 allowPrivate 传给了 gateway/导入器/订阅，
 * `IptvManager` 构造不收这个参数，内部 `fetchUpstream` 调 `fetchText` 时也不带，
 * 于是 config 里明明写了 allowPrivate:true，局域网 txt/m3u 仍被 SSRF 拦成 403。
 * 反过来，默认（不配）必须继续拦。
 */

function fakeFetch(seen) {
  return async (url, opts = {}) => {
    seen.push({ url, allowPrivate: opts.allowPrivate });
    // 不真发请求：给一个空分组列表，让上层抛"没解析出频道"，我们只看透传参数
    return { status: 200, text: '', url };
  };
}

test('显式 allowPrivate=true：订阅上游拉取带 allowPrivate:true', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-iptv-ap-'));
  const seen = [];
  const m = new IptvManager({ configDir: path.join(dir, 'config'), fetch: fakeFetch(seen), allowPrivate: true });
  await assert.rejects(() => m.fetchUpstream('http://127.0.0.1:19999/list.txt'), /没解析出频道/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].allowPrivate, true, '显式开关必须透传到 fetchText');
  await fs.rm(dir, { recursive: true, force: true });
});

test('默认（不配）：订阅上游拉取不带 allowPrivate，保持 SSRF 拦截', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-iptv-ap2-'));
  const seen = [];
  const m = new IptvManager({ configDir: path.join(dir, 'config'), fetch: fakeFetch(seen) });
  await assert.rejects(() => m.fetchUpstream('http://127.0.0.1:19999/list.txt'), /没解析出频道/);
  assert.equal(seen[0].allowPrivate, undefined, '默认不得放行私网');
  await fs.rm(dir, { recursive: true, force: true });
});

test('EPG 继承 IptvManager 的显式开关（不再各自去猜配置）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-iptv-ap3-'));
  const on = new IptvManager({ configDir: path.join(dir, 'config'), fetch: fakeFetch([]), allowPrivate: true });
  assert.equal(on.epg.allowPrivate, true);
  const off = new IptvManager({ configDir: path.join(dir, 'config'), fetch: fakeFetch([]) });
  assert.equal(off.epg.allowPrivate, null, '未配置时保持 null，由 epg 兜底读配置后仍不放行');
  // 兜底解析在文件不存在时必须落到 false（SSRF 安全默认）
  assert.equal(await off.epg.resolveAllowPrivate(), false);
  await fs.rm(dir, { recursive: true, force: true });
});
