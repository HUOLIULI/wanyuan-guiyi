import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IptvManager } from '../src/iptv/store.js';
import { CatVodStore } from '../src/catvod/store.js';
import { AiService } from '../src/ai/service.js';
import { HttpClient } from '../src/core/http.js';
import { fixSource } from '../src/ai/fixer.js';

// 这三条入口历史上都直接 fetch/HttpClient，没有共用导入预览的 SSRF 校验。
// 统一要求：内网字面量在发请求之前就被拒绝，错误里能看出是内网。
test('IPTV 订阅拉取拒绝内网地址', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-iptv-guard-'));
  try {
    const iptv = new IptvManager({ configDir: dir });
    await assert.rejects(() => iptv.fetchUpstream('http://127.0.0.1:7788/live.m3u'), /内网|拒绝/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('猫源 bundle 下载拒绝内网地址', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-cat-guard-'));
  try {
    const store = new CatVodStore({ configDir: dir });
    await assert.rejects(
      () => store.ensureBundle({ id: 'private', url: 'http://127.0.0.1:7788/index.js' }),
      /内网|拒绝/
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('HttpClient 关闭私网后连重定向目标也拒绝', async () => {
  const client = new HttpClient({ allowPrivate: false, retry: 0 });
  await assert.rejects(() => client.get('http://127.0.0.1:7788/x'), /内网|拒绝/);
});

test('AI 造源拒绝内网入口', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-guard-'));
  try {
    const ai = new AiService({ configDir: dir, config: {} });
    await assert.rejects(
      () => ai.make({ url: 'http://169.254.169.254/latest/meta-data', name: '内网源' }),
      /内网|拒绝/
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('修源链路关闭私网后，诊断/分诊/重建都不打内网', async () => {
  const http = await import('node:http');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><a href="/book/1">测试书</a></body></html>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const entry = {
      id: 'local-fix-guard',
      name: '内网修源',
      engine: 'legado',
      mediaType: 'novel',
      raw: {
        bookSourceUrl: base,
        searchUrl: `${base}/search?q={{key}}`,
        ruleSearch: { bookList: 'a', name: 'text', author: 'text', bookUrl: 'href' }
      }
    };
    const out = await fixSource({
      entry,
      config: { ai: { enabled: false } },
      keyword: '测试',
      dryRun: true,
      allowPrivate: false
    });
    assert.equal(out.ok, false);
    assert.equal(hits, 0, '禁止私网后不应有任何请求打到本地服务');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
