import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AiService } from '../src/ai/service.js';

test('AI 状态只回显 Key 末四位', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-'));
  try {
    const ai = new AiService({
      configDir: dir,
      config: {
        ai: {
          enabled: true,
          baseUrl: 'https://example.com/v1',
          apiKey: 'sk-secret-1234',
          model: 'test-model'
        }
      }
    });
    await ai.load();
    const status = ai.status();
    assert.equal(status.llm.enabled, true);
    assert.equal(status.llm.hasKey, true);
    assert.equal(status.llm.keyHint, '****1234');
    assert.equal(status.llm.keySource, 'config');
    assert.equal(JSON.stringify(status).includes('sk-secret'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('短 Key 不把完整内容当末四位回显', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-short-'));
  try {
    const ai = new AiService({
      configDir: dir,
      config: { ai: { enabled: true, baseUrl: 'https://example.com/v1', apiKey: 'abc', model: 'test-model' } }
    });
    await ai.load();
    const status = ai.status();
    assert.equal(status.llm.hasKey, true);
    assert.equal(status.llm.keyHint, '****');
    assert.equal(JSON.stringify(status).includes('abc'), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('环境变量提供的 Key 会标记来源，不冒充已保存配置', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-env-'));
  const old = process.env.WANYUAN_AI_KEY;
  process.env.WANYUAN_AI_KEY = 'sk-env-5678';
  try {
    const ai = new AiService({
      configDir: dir,
      config: { ai: { enabled: true, baseUrl: 'https://example.com/v1', apiKey: '', model: 'test-model' } }
    });
    await ai.load();
    const status = ai.status();
    assert.equal(status.llm.enabled, true);
    assert.equal(status.llm.keyHint, '****5678');
    assert.equal(status.llm.keySource, 'env');
    assert.equal(JSON.stringify(status).includes('sk-env'), false);
  } finally {
    if (old === undefined) delete process.env.WANYUAN_AI_KEY;
    else process.env.WANYUAN_AI_KEY = old;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('有 Key 但 enabled=false 时明确标记停用', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-off-'));
  try {
    const ai = new AiService({
      configDir: dir,
      config: { ai: { enabled: false, baseUrl: 'https://example.com/v1', apiKey: 'sk-off-1234', model: 'test-model' } }
    });
    await ai.load();
    const status = ai.status();
    assert.equal(status.llm.enabled, false);
    assert.equal(status.llm.hasKey, true);
    assert.equal(status.llm.keySource, 'config');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('体检修复计划只入队 Legado 的规则可修源', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-ai-plan-'));
  try {
    const entries = [
      { id: 'toc', name: '目录坏', engine: 'legado', enabled: true },
      { id: 'content', name: '正文坏', engine: 'legado', enabled: true },
      { id: 'auth', name: '要登录', engine: 'legado', enabled: true },
      { id: 'drpy', name: '脚本源', engine: 'drpy3', enabled: true },
      { id: 'off', name: '已停用', engine: 'legado', enabled: false }
    ];
    const ai = new AiService({
      configDir: dir,
      registry: { get: (id) => entries.find((x) => x.id === id) || null, list: () => entries },
      config: {}
    });
    await ai.load();
    const result = await ai.queueFromHealth({
      rows: {
        toc: { ok: false, fail: ['toc'], chapters: 0, tocWhy: 'rule' },
        content: { ok: false, fail: ['content'], body: 0 },
        auth: { ok: false, fail: ['auth'], error: '401 token' },
        drpy: { ok: false, fail: ['content'], body: 0 },
        off: { ok: false, fail: ['detail'], detailFail: 1 }
      }
    });
    assert.equal(result.candidates, 2);
    assert.equal(result.added, 2);
    assert.deepEqual(Object.keys(result.byKind).sort(), ['content', 'toc']);
    const rows = ai.queue.list().rows;
    assert.deepEqual(rows.map((x) => x.id).sort(), ['content', 'toc']);
    assert.ok(rows.every((x) => x.evidence.includes('体检失败')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
