/**
 * V0.5：删掉从未存在的影视参数级自愈死分支，禁止以后用假实现“恢复能力”。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, out = []) {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, item.name);
    if (item.isDirectory()) walk(p, out);
    else if (item.name.endsWith('.js')) out.push(p);
  }
  return out;
}

test('巡检不再引用不存在的 repair-tvbox，也不留 autoHeal/healLimit 死配置', () => {
  const sources = walk(path.join(ROOT, 'src'));
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /repair-tvbox|\bselfHeal\b|\bautoHeal\b|\bhealLimit\b/, path.relative(ROOT, file));
  }
  const patrol = fs.readFileSync(path.join(ROOT, 'src/patrol/index.js'), 'utf8');
  assert.doesNotMatch(patrol, /summary\.healed|healedList|selfHealed/);
  assert.match(fs.readFileSync(path.join(ROOT, 'KNOWN-GAPS.md'), 'utf8'), /2\.5 影视参数级自愈/);
});
