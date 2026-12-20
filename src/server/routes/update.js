/** 内置音乐音源管理 + 本体自更新接口。 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJsonBody } from '../http.js';
import { AppError, ErrorCode } from '../../core/errors.js';

function manager(ctx, key, name) {
  const m = ctx?.[key];
  if (!m) throw new AppError(ErrorCode.UNSUPPORTED, `${name}未启用`, 503);
  return m;
}

export function registerUpdateRoutes(router, ctx) {
  // ---------------- 音乐音源 ----------------
  router.get('/api/v1/music/sources', async () => {
    const m = manager(ctx, 'musicSources', '音乐音源管理');
    return { sources: await m.list(), checkedAt: m.state.checkedAt || '' };
  });

  router.post('/api/v1/music/sources/check', async (req) => {
    const m = manager(ctx, 'musicSources', '音乐音源管理');
    const body = (await readJsonBody(req)) || {};
    return m.check(body.id ? String(body.id) : '');
  });

  router.post('/api/v1/music/sources/:id/update', async (req, url, params) => {
    const m = manager(ctx, 'musicSources', '音乐音源管理');
    return m.update(String(params.id || ''));
  });

  router.post('/api/v1/music/sources/:id/rollback', async (req, url, params) => {
    const m = manager(ctx, 'musicSources', '音乐音源管理');
    return m.rollback(String(params.id || ''));
  });

  router.patch('/api/v1/music/sources/:id', async (req, url, params) => {
    const m = manager(ctx, 'musicSources', '音乐音源管理');
    const body = (await readJsonBody(req)) || {};
    if (typeof body.enabled !== 'boolean') throw new AppError(ErrorCode.BAD_REQUEST, 'enabled 必须是布尔值', 400);
    return m.setEnabled(String(params.id || ''), body.enabled);
  });

  // ---------------- 本体自更新 ----------------
  router.get('/api/v1/system/update', async () => {
    const m = manager(ctx, 'selfUpdate', '自更新');
    return m.summary();
  });

  router.post('/api/v1/system/update/check', async () => {
    const m = manager(ctx, 'selfUpdate', '自更新');
    return m.check();
  });

  router.post('/api/v1/system/update/apply', async () => {
    const m = manager(ctx, 'selfUpdate', '自更新');
    return m.apply();
  });

  router.patch('/api/v1/system/update/options', async (req) => {
    const m = manager(ctx, 'selfUpdate', '自更新');
    const body = (await readJsonBody(req)) || {};
    return m.setOptions({
      autoCheck: typeof body.autoCheck === 'boolean' ? body.autoCheck : undefined,
      autoApply: typeof body.autoApply === 'boolean' ? body.autoApply : undefined
    });
  });

  router.get('/api/v1/system/update/log', async (req, url) => {
    const m = manager(ctx, 'selfUpdate', '自更新');
    const q = new URL(url, 'http://local');
    const lines = Math.min(400, Math.max(20, Number(q.searchParams.get('lines')) || 120));
    const file = path.join(m.updateRoot, 'update.log');
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    return { file: '.runtime/updates/update.log', lines: text ? text.trim().split('\n').slice(-lines) : [] };
  });
}
