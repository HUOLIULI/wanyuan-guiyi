import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClassScan } from '../src/classescan/index.js';

const mk = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wy-class-'));
  return new ClassScan({ configDir: path.join(dir, 'config'), gateway: null });
};

test('没扫过的源：分类原样下发，不猜', () => {
  const cs = mk();
  const classes = [{ id: '1', name: '电影' }, { id: '2', name: '剧集' }];
  assert.equal(cs.filter('nope', classes), classes);
});

test('扫描结果为 0 的分类被去掉，-1（探测失败）保留', () => {
  const cs = mk();
  cs.state.sources.s1 = {
    at: Date.now(),
    rows: [
      { id: '1', name: '空壳', count: 0 },
      { id: '2', name: '有片', count: 20 },
      { id: '3', name: '没测出来', count: -1 }
    ]
  };
  assert.deepEqual(cs.filter('s1', [{ id: '1' }, { id: '2' }, { id: '3' }]).map((x) => x.id), ['2', '3']);
});

test('全被滤掉时退回原样：扫描本身可能有问题', () => {
  const cs = mk();
  cs.state.sources.s1 = { at: Date.now(), rows: [{ id: '1', count: 0 }, { id: '2', count: 0 }] };
  const classes = [{ id: '1' }, { id: '2' }];
  assert.deepEqual(cs.filter('s1', classes), classes);
});

test('过期结果不再生效', () => {
  const cs = mk();
  cs.conf.ttlDays = 1;
  cs.state.sources.s1 = { at: Date.now() - 2 * 86_400_000, rows: [{ id: '1', count: 0 }] };
  const classes = [{ id: '1' }, { id: '2' }];
  assert.equal(cs.filter('s1', classes), classes);
});
