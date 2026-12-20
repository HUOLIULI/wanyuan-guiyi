import test from 'node:test';
import assert from 'node:assert/strict';
import { aiSettings, chatJson, chatJsonResult } from '../src/ai/provider.js';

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

test('正常 JSON 仍走原 chatJson 返回对象，并带网关可识别的 UA', async () => {
  const original = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = init;
    return new Response(JSON.stringify({
      choices: [{ message: { content: '```json\n{"ok":true}\n```' } }]
    }), { status: 200 });
  };
  try {
    const out = await chatJson([{ role: 'user', content: 'hi' }], { settings });
    assert.deepEqual(out, { ok: true });
    assert.match(seen.headers['User-Agent'], /Mozilla\/5\.0/);
    assert.equal(seen.headers.Authorization, 'Bearer sk-test');
  } finally {
    globalThis.fetch = original;
  }
});

test('临时 Key / 私有网关走环境变量时优先于已保存配置', () => {
  const old = {
    key: process.env.WANYUAN_AI_KEY,
    base: process.env.WANYUAN_AI_BASE,
    model: process.env.WANYUAN_AI_MODEL
  };
  process.env.WANYUAN_AI_KEY = 'sk-temp-env';
  process.env.WANYUAN_AI_BASE = 'https://private.example.com/v1';
  process.env.WANYUAN_AI_MODEL = 'private-model';
  try {
    const cfg = aiSettings({ ai: { enabled: true, apiKey: 'sk-saved', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' } });
    assert.equal(cfg.apiKey, 'sk-temp-env');
    assert.equal(cfg.baseUrl, 'https://private.example.com/v1');
    assert.equal(cfg.model, 'private-model');
  } finally {
    for (const [k, v] of [['WANYUAN_AI_KEY', old.key], ['WANYUAN_AI_BASE', old.base], ['WANYUAN_AI_MODEL', old.model]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
