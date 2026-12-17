/**
 * 分类体系的护栏测试。
 *
 * 分类一旦松掉，页面马上回到「一锅粥」：影视包里冒出书源、子服务接口落到「未分类」、
 * 旧数据里的自定义分类把新的字典顶掉。这里把三条口径钉死：
 *   1. 字典 id 唯一、顺序稳定；
 *   2. 包路径 → 分类的映射只认 collections 下的固定目录；
 *   3. manifest 不写 group/category 时，默认推导也要落在字典里。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { CATEGORIES, MODULE_GROUPS, categoryFromMedia, packFromOrigin, categoryLabel, packLabel } from '../src/core/taxonomy.js';
import { normalizeManifest } from '../src/kernel/manifest.js';
import { buildT4Config } from '../src/server/t4.js';
import { normalizeGroupFields } from '../src/core/registry.js';

test('分类字典：id 唯一，顺序严格递增', () => {
  const ids = CATEGORIES.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
  const orders = CATEGORIES.map((c) => c.order);
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b));
  // 成人永远排在最后：它在页面上是独立出口，不该混在内容分类中间
  assert.equal(CATEGORIES[CATEGORIES.length - 1].id, 'adult');
});

test('媒体类型兜底：novel 归书籍、video 归影视、未知也给出合法分类', () => {
  assert.equal(categoryFromMedia('novel'), 'book');
  assert.equal(categoryFromMedia('video'), 'film');
  assert.equal(categoryFromMedia('comic'), 'comic');
  assert.equal(categoryFromMedia(''), 'film');
  assert.ok(CATEGORIES.some((c) => c.id === categoryFromMedia('whatever')));
});

test('包路径映射：影视分常规/H版，未知目录不瞎猜', () => {
  assert.deepEqual(packFromOrigin('/x/vendor/collections/短剧/a.json'), { pack: 'duanju', category: 'film' });
  assert.deepEqual(packFromOrigin('/x/vendor/collections/影视/常规/a.js'), { pack: 'yingshi', category: 'film' });
  assert.deepEqual(packFromOrigin('/x/vendor/collections/影视/H版/a.js'), { pack: 'yingshi-h', category: 'adult' });
  assert.equal(packFromOrigin('/x/vendor/collections/不存在/a.js'), null);
  assert.equal(packFromOrigin('repo:up-1'), null);
});

test('清单默认值：系统内核→core、服务→service、二进制→plugin、成人→adult', () => {
  const dir = path.resolve('/tmp/mod');
  const g = (raw) => normalizeManifest({ id: 'x-mod', ...raw }, { dir }).group;
  assert.equal(g({ system: true }), 'core');
  // service/binary 必须带 service 段（校验在 group 推导之后），这里给最小合法段
  assert.equal(g({ kind: 'service', service: { entry: 'index.js', port: 7799 } }), 'service');
  assert.equal(g({ kind: 'binary', service: { bin: 'app', port: 7798 } }), 'plugin');
  assert.equal(g({ channel: 'adult' }), 'adult');
  assert.equal(g({}), 'sources');
  assert.ok(MODULE_GROUPS.some((x) => x.id === g({})));
});

test('源包分类：写了不认识的分类直接报错，不静默落回默认值', () => {
  const dir = path.resolve('/tmp/mod');
  assert.throws(
    () => normalizeManifest({ id: 'x-pack', packs: [{ id: 'p1', path: './p', category: '乱七八糟' }] }, { dir }),
    /不在字典里/
  );
  const ok = normalizeManifest({ id: 'x-pack', packs: [{ id: 'p1', path: './p', category: 'comic' }] }, { dir });
  assert.equal(ok.packs[0].category, 'comic');
  assert.equal(categoryLabel('comic'), '漫画');
});

test('出口按分类取配置：只出这一类，别的分类一条都不给', () => {
  const entries = [
    { id: 'a', name: '书源甲', engine: 'legado', mediaType: 'novel', group: 'book', enabled: true, raw: {} },
    { id: 'b', name: '影视乙', engine: 'tvbox-json', mediaType: 'video', group: 'film', enabled: true, url: 'http://x/api.php/provide/vod' },
    { id: 'c', name: '漫画丙', engine: 'legado', mediaType: 'comic', group: 'comic', enabled: true, raw: {} }
  ];
  const registry = {
    list: ({ group, channel } = {}) =>
      entries.filter((e) => (!group || e.group === group) && (!channel || channel === 'all' || (e.channel || 'pure') === channel))
  };
  const all = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788' });
  assert.equal(all.sites.length, 3);
  const book = buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788', group: 'book' });
  assert.deepEqual(book.sites.map((x) => x.name.replace('【书】', '')), ['书源甲[书]']);
  assert.equal(buildT4Config({ registry, baseUrl: 'http://127.0.0.1:7788', group: 'comic' }).sites.length, 1);
});

test('分类归位：书源自带的 bookSourceGroup 不当分类，退成 userGroup', () => {
  const entry = normalizeGroupFields({ group: '玄幻', mediaType: 'novel' });
  assert.equal(entry.group, 'book');
  assert.equal(entry.userGroup, '玄幻');
});

test('分类归位：字典内的分类原样保留，没有分类按媒体兜底', () => {
  assert.equal(normalizeGroupFields({ group: 'comic', mediaType: 'novel' }).group, 'comic');
  assert.equal(normalizeGroupFields({ mediaType: 'comic' }).group, 'comic');
  assert.equal(normalizeGroupFields({ channel: 'adult', mediaType: 'video' }).group, 'adult');
  assert.equal(normalizeGroupFields({}).group, 'film');
});

test('聚多多封面：自带 /media 代理改回主端口，别把回环地址丢给手机', async () => {
  const { mediaURL } = await import('../src/server/routes/jdd.js');
  assert.equal(mediaURL('/media?url=https%3A%2F%2Fx%2Fa.jpg', 'http://192.168.1.9:7788'), 'http://192.168.1.9:7788/m/jdd/media?url=https%3A%2F%2Fx%2Fa.jpg');
  assert.equal(mediaURL('http://127.0.0.1:7790/media?url=https%3A%2F%2Fx%2Fa.jpg', 'http://192.168.1.9:7788'), 'http://192.168.1.9:7788/m/jdd/media?url=https%3A%2F%2Fx%2Fa.jpg');
  assert.equal(mediaURL('https://pic.cdn.drama.9ddm.com/a.jpg', 'http://h:7788'), 'https://pic.cdn.drama.9ddm.com/a.jpg');
  assert.equal(mediaURL('', 'http://h:7788'), '');
});

test('术语：adult 只改展示名，分类 id 和接口约定不变', () => {
  const adult = CATEGORIES.find((c) => c.id === 'adult');
  assert.equal(adult.label, '圣人专区');
  assert.equal(adult.short, '圣人');
  assert.equal(packLabel('adult'), '圣人源');
  assert.equal(categoryLabel('book'), '小说 · 书籍');
});
