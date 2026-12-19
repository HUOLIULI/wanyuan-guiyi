import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveUrl as resolveTextUrl } from '../src/core/text.js';
import { resolveUrl as resolveHttpUrl } from '../src/core/http.js';

test('URL 归一：上游丢失协议冒号时不拼成 hosthttps//', () => {
  const base = 'https://m.libahao2.com/book/12233247_4187/';
  assert.equal(
    resolveTextUrl(base, 'https//m.libahao2.com/data/image/4187.jpg'),
    'https://m.libahao2.com/data/image/4187.jpg'
  );
  assert.equal(resolveHttpUrl(base, 'https//m.libahao2.com/data/image/4187.jpg'), 'https://m.libahao2.com/data/image/4187.jpg');
  assert.equal(resolveTextUrl(base, 'http:/cdn.example.com/a.jpg'), 'http://cdn.example.com/a.jpg');
  assert.equal(resolveTextUrl(base, 'https://cdn.example.com/a.jpg'), 'https://cdn.example.com/a.jpg');
  assert.equal(resolveTextUrl(base, '/img/a.jpg'), 'https://m.libahao2.com/img/a.jpg');
  assert.equal(
    resolveTextUrl(base, 'https://m.libahao2.comhttps//m.libahao2.com/data/image/4187.jpg'),
    'https://m.libahao2.com/data/image/4187.jpg'
  );
  assert.equal(
    resolveHttpUrl(base, 'https://m.libahao2.comhttps//m.libahao2.com/data/image/4187.jpg'),
    'https://m.libahao2.com/data/image/4187.jpg'
  );
});
