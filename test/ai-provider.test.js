import test from 'node:test';
import assert from 'node:assert/strict';
import { chatJson, chatJsonResult } from '../src/ai/provider.js';

const settings = {
  enabled: true,
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  model: 'test-model',
  timeout: 5_000,
  temperature: 0.2
};

test('测试连接能拿到 HTTP 状态和响应片段', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('invalid api key', { status: 401 });
  try {
    const out = await chatJsonResult([{ role: 'user', content: 'hi' }], { settings });
    assert.equal(out.data, null);
    assert.equal(out.status, 401);
    assert.match(out.error, /HTTP 401/);
    assert.match(out.error, /invalid api key/);
  } finally {
    globalThis.fetch = original;
  }
});

test('测试连接能区分“不是 JSON”和“模型没内容”', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response('<html>gateway</html>', { status: 200 });
    let out = await chatJsonResult([{ role: 'user', content: 'hi' }], { settings });
    assert.match(out.error, /接口返回的不是 JSON/);

    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), { status: 200 });
    out = await chatJsonResult([{ role: 'user', content: 'hi' }], { settings });
    assert.match(out.error, /模型没有返回内容/);
  } finally {
    globalThis.fetch = original;
  }
});

test('网络错误保留底层错误码', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  try {
    const out = await chatJsonResult([{ role: 'user', content: 'hi' }], { settings });
    assert.equal(out.data, null);
    assert.equal(out.status, 0);
    assert.match(out.error, /ECONNREFUSED/);
  } finally {
    globalThis.fetch = original;
  }
});

test('正常 JSON 仍走原 chatJson 返回对象', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '```json\n{"ok":true}\n```' } }]
  }), { status: 200 });
  try {
    const out = await chatJson([{ role: 'user', content: 'hi' }], { settings });
    assert.deepEqual(out, { ok: true });
  } finally {
    globalThis.fetch = original;
  }
});
