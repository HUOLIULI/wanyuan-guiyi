#!/usr/bin/env node
/**
 * 自更新独立进程入口。由服务在「准备重启」时拉起，参数只有 job.json 路径。
 * 不依赖服务是否还活着，也不导入正在被替换的模块。
 */
import fs from 'node:fs/promises';
import { applyStagedUpdate } from '../src/server/update-apply.js';

const file = process.argv[2];
if (!file) {
  console.error('用法：node scripts/apply-update.mjs <job.json>');
  process.exit(2);
}

try {
  const job = JSON.parse(await fs.readFile(file, 'utf8'));
  const result = await applyStagedUpdate(job);
  if (!result.ok) console.error(result.error || '更新失败');
} catch (err) {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
}
