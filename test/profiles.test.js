import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileStore, applyProfileScope, profilePathAllowed, profileAllowsEntry } from '../src/server/profiles.js';

async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wy-profile-'));
  const store = await new ProfileStore({ configDir: dir }).load();
  return { dir, store };
}

test('配置档：明文令牌只返回一次，列表不泄漏 hash', async () => {
  const { dir, store } = await tempStore();
  const { profile, token } = await store.create({ name: '客厅电视', scope: { group: 'film', only: 'trusted' } });
  assert.match(token, /^wy_pf_/);
  assert.equal(profile.name, '客厅电视');
  assert.equal(profile.scope.group, 'film');
  assert.equal(profile.tokenHash, undefined);
  assert.ok(profile.tokenPreview.includes('…'));
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].tokenHash, undefined);
  const raw = await fs.readFile(path.join(dir, 'profiles.json'), 'utf8');
  assert.equal(raw.includes(token), false, '落盘文件不能出现明文令牌');
  await fs.rm(dir, { recursive: true, force: true });
});

test('配置档：命中令牌可鉴权，轮换后旧令牌立即失效', async () => {
  const { dir, store } = await tempStore();
  const { profile, token } = await store.create({ name: '手机' });
  assert.equal(store.authenticate(token)?.id, profile.id);
  assert.equal(store.authenticate('wy_pf_wrong'), null);
  const pub = store.authenticate(store.publicTokenValue());
  assert.equal(pub?.public, true);
  assert.equal(pub?.id, 'public');
  const rotated = await store.rotate(profile.id);
  assert.equal(store.authenticate(token), null);
  assert.equal(store.authenticate(rotated.token)?.id, profile.id);
  await store.update(profile.id, { enabled: false });
  assert.equal(store.authenticate(rotated.token), null);
  await store.update(profile.id, { enabled: true, name: '手机 2' });
  assert.equal(store.authenticate(rotated.token)?.name, '手机 2');
  await fs.rm(dir, { recursive: true, force: true });
});

test('配置档：重启后凭据与范围仍在', async () => {
  const { dir, store } = await tempStore();
  const { profile, token } = await store.create({ name: '平板', scope: { board: 'tvbox', mediaType: 'video', live: false } });
  const reloaded = await new ProfileStore({ configDir: dir }).load();
  const hit = reloaded.authenticate(token);
  assert.equal(hit?.id, profile.id);
  assert.deepEqual(hit.scope, { board: 'tvbox', group: '', mediaType: 'video', sources: [], only: 'trusted', live: false });
  await new Promise((r) => setTimeout(r, 30));
  await fs.rm(dir, { recursive: true, force: true });
});

test('配置档：只读路径白名单，不包含管理 API 与写操作', () => {
  assert.equal(profilePathAllowed('GET', '/t4.json'), true);
  assert.equal(profilePathAllowed('GET', '/t4/pure.json'), true);
  assert.equal(profilePathAllowed('GET', '/t4/abc12345'), true);
  assert.equal(profilePathAllowed('GET', '/export/t4.json'), true);
  assert.equal(profilePathAllowed('GET', '/proxy/wy_pf_x/a.m3u8'), true);
  assert.equal(profilePathAllowed('HEAD', '/novel/wy_pf_x/abc'), true);
  assert.equal(profilePathAllowed('GET', '/tv/all.txt'), true);
  assert.equal(profilePathAllowed('GET', '/api/v1/sources'), false);
  assert.equal(profilePathAllowed('POST', '/t4.json'), false);
  assert.equal(profilePathAllowed('GET', '/api/v1/t4.json'), true);
  assert.equal(profilePathAllowed('GET', '/t4-adult.json'), false);
  assert.equal(profilePathAllowed('GET', '/api/v1/sources'), false);
  assert.equal(profilePathAllowed('GET', '/api/wy_pb_x/key', { public: true }), true);
  assert.equal(profilePathAllowed('GET', '/api/wy_pf_x/key', { public: false }), true);
  assert.equal(profilePathAllowed('GET', '/json/all.json'), true);
  assert.equal(profilePathAllowed('GET', '/json/abc12345.json'), true);
  assert.equal(profilePathAllowed('GET', '/export/tvbox.json'), true);
  assert.equal(profilePathAllowed('GET', '/export/legado.json'), true);
  assert.equal(profilePathAllowed('GET', '/api.php/provide/vod'), true);
  assert.equal(profilePathAllowed('GET', '/api.php/provide/vod/wy_pf_x'), true);
  assert.equal(profilePathAllowed('POST', '/api.php/provide/vod/wy_pf_x'), false);
});

test('配置档：逐源集合去重、持久化，并能挡住集合外源', async () => {
  const { dir, store } = await tempStore();
  const { profile, token } = await store.create({ name: '只给两台', scope: { sources: ['film-a', 'film-b', 'film-a', ''] } });
  assert.deepEqual(profile.scope.sources, ['film-a', 'film-b']);
  const hit = store.authenticate(token);
  assert.deepEqual(hit.scope.sources, ['film-a', 'film-b']);
  assert.equal(profileAllowsEntry(hit, { id: 'film-a', channel: 'pure' }), true);
  assert.equal(profileAllowsEntry(hit, { id: 'film-c', channel: 'pure' }), false);
  await store.update(profile.id, { scope: { ...profile.scope, sources: ['film-c'] } });
  assert.deepEqual(store.authenticate(token).scope.sources, ['film-c']);
  await fs.rm(dir, { recursive: true, force: true });
});

test('配置档：范围谓词拒绝成人源，防止猜 key 绕过出口闸门', () => {
  assert.equal(profileAllowsEntry({ scope: {} }, { channel: 'adult' }), false);
  assert.equal(profileAllowsEntry({ scope: {} }, { channel: 'pure' }), true);
});

test('配置档：范围写进 query，并压掉扩大范围的参数', () => {
  const url = new URL('http://x/t4.json?quality=all&all=1&includeDisabled=1&channel=adult&only=ok');
  applyProfileScope(url, {
    scope: { board: 'legado', group: 'novel', mediaType: 'novel', only: 'trusted', live: true }
  });
  assert.equal(url.searchParams.get('channel'), 'pure');
  assert.equal(url.searchParams.get('board'), 'legado');
  assert.equal(url.searchParams.get('group'), 'novel');
  assert.equal(url.searchParams.get('mediaType'), 'novel');
  assert.equal(url.searchParams.get('quality'), null);
  assert.equal(url.searchParams.get('all'), null);
  assert.equal(url.searchParams.get('includeDisabled'), null);
  assert.equal(url.searchParams.get('only'), null);

  const ok = new URL('http://x/t4.json');
  applyProfileScope(ok, { scope: { only: 'ok' } });
  assert.equal(ok.searchParams.get('only'), 'ok');
});

test('配置档：主令牌全权限，配置档令牌只解析为 profile', async () => {
  const { dir, store } = await tempStore();
  const { profile, token } = await store.create({ name: '电视' });
  const { resolveRequestAuth } = await import('../src/server/app.js');
  const ctx = { config: { token: 'main-token' }, profiles: store };
  const req = { headers: {} };
  const main = resolveRequestAuth(ctx, req, new URL('http://x/t4.json?token=main-token'));
  assert.equal(main.kind, 'main');
  const pf = resolveRequestAuth(ctx, req, new URL(`http://x/t4.json?token=${encodeURIComponent(token)}`));
  assert.equal(pf.kind, 'profile');
  assert.equal(pf.profile.id, profile.id);
  const none = resolveRequestAuth(ctx, req, new URL('http://x/t4.json?token=bad'));
  assert.equal(none.kind, 'none');
  await new Promise((r) => setTimeout(r, 30));
  await fs.rm(dir, { recursive: true, force: true });
});
