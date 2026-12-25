import test from 'node:test';
import assert from 'node:assert/strict';
import { retryDelayMs, inBackoff, noteRefresh, refreshSummary, MAX_HISTORY } from '../src/core/refresh-history.js';

test('失败退避：12h 起步，翻倍到 72h 封顶', () => {
  assert.equal(retryDelayMs(1), 12 * 3600 * 1000);
  assert.equal(retryDelayMs(2), 24 * 3600 * 1000);
  assert.equal(retryDelayMs(3), 48 * 3600 * 1000);
  assert.equal(retryDelayMs(4), 72 * 3600 * 1000);
  assert.equal(retryDelayMs(99), 72 * 3600 * 1000);
});

test('刷新记录：只留最近 3 次，成功清零退避，失败累计', () => {
  const rec = {};
  const base = 1_700_000_000_000;
  noteRefresh(rec, { at: base, ok: true, lines: 25 });
  assert.equal(rec.failCount, 0);
  assert.equal(rec.history.at(-1).result, 'changed');
  assert.equal(rec.history.at(-1).lines, 25);

  noteRefresh(rec, { at: base + 1, ok: false, error: '上游超时' });
  assert.equal(rec.failCount, 1);
  assert.equal(rec.nextRetryAt, base + 1 + retryDelayMs(1));
  assert.equal(inBackoff(rec, base + 2), true);
  assert.equal(inBackoff(rec, base + 1 + retryDelayMs(1)), false);

  noteRefresh(rec, { at: base + 2, ok: false, error: '又超时' });
  assert.equal(rec.failCount, 2);
  noteRefresh(rec, { at: base + 3, ok: false, error: '第三次' });
  noteRefresh(rec, { at: base + 4, ok: false, error: '第四次' });
  assert.equal(rec.history.length, MAX_HISTORY);
  assert.deepEqual(rec.history.map((x) => x.error), ['又超时', '第三次', '第四次']);

  noteRefresh(rec, { at: base + 5, ok: true, unchanged: true, lines: 25 });
  assert.equal(rec.failCount, 0);
  assert.equal(rec.nextRetryAt, 0);
  assert.equal(rec.history.at(-1).result, 'unchanged');
  assert.equal(refreshSummary(rec, base + 6).backoff, false);
});

test('刷新记录：错误信息截断，不把整页 HTML 写进状态文件', () => {
  const rec = {};
  noteRefresh(rec, { ok: false, error: 'x'.repeat(1000) });
  assert.equal(rec.history[0].error.length, 300);
});
