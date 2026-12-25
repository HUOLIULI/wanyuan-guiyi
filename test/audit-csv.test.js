import test from 'node:test';
import assert from 'node:assert/strict';
import { auditToCsv } from '../src/core/audit.js';

test('审计 CSV 固定列并转义逗号/引号/换行', () => {
  const csv = auditToCsv([{ at: '2026-01-01T00:00:00Z', action: 'test', actor: 'admin', target: 'a,b', result: 'ok', detail: '他说"你好"\n第二行' }]);
  const lines = csv.trimEnd().split('\n');
  assert.equal(lines[0], 'at,action,actor,target,result,detail');
  assert.match(lines.join('\n'), /"a,b"/);
  assert.match(lines.join('\n'), /"他说""你好""/);
});
