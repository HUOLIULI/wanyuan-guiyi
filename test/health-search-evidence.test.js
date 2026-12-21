import test from 'node:test';
import assert from 'node:assert/strict';
import { catSearchMissingIds } from '../src/server/health.js';

test('猫源搜索 0 条/报错/无样本进 searchOff，能搜到的不进', () => {
  const off = catSearchMissingIds({
    'cat-zero': { engine: 'catvod', search: 0, searchTried: [{ kw: '剧透', total: 0 }] },
    'cat-error': { engine: 'catvod', search: 0, searchError: 'timeout', searchTried: [] },
    'cat-hit': { engine: 'catvod', search: 12, searchTried: [{ kw: '剧透', total: 12 }] },
    'cat-hit-late': { engine: 'catvod', search: 0, searchTried: [{ kw: 'a', total: 0 }, { kw: 'b', total: 3 }] },
    'cat-untested': { engine: 'catvod', search: -1 },
    'legado-zero': { engine: 'legado', search: 0 }
  });
  assert.deepEqual([...off].sort(), ['cat-error', 'cat-untested', 'cat-zero']);
});
