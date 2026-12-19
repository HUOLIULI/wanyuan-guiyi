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
