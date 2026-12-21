import test from 'node:test';
import assert from 'node:assert/strict';
import { JsonRuleAdapter } from '../src/adapters/json-rule/index.js';
import { expandPayload } from '../src/core/registry.js';
import {
  isJsonRule,
  parseClasses,
  parseFilters,
  extractAll,
  parseJsonRuleText,
  buildCategoryUrl,
  parseHeaders,
  normalizeRule,
  extractLabeledMeta,
  selectNodes
} from '../src/adapters/json-rule/rules.js';

const RULE = {
  站名: '测试采集',
  主页url: 'https://example.com',
  编码: 'UTF-8',
  分类: '电影$1#剧集$2',
  分类url: '/list/{cateId}-{catePg}.html;;mrc',
  数组: '<li>&&</li>',
  标题: 'title="&&"',
  图片: 'data-original="&&"',
  副标题: 'note">&&<',
  链接: 'href="&&"',
  搜索url: '/search?wd={wd}&page={pg}',
  搜索模式: '1',
  线路数组: '<div class="line"*&&</div>',
  线路标题: 'data-name="&&"',
  播放列表: '<a&&</a>',
  播放标题: 'title="&&"',
  播放链接: 'href="&&"'
};

const HOME = `<!doctype html><html><body>
<ul>
<li><a href="/v/1.html" title="剧一"><img data-original="/1.jpg"><span class="note">更新至1集</span></a></li>
<li><a href="/v/2.html" title="剧二"><img data-original="/2.jpg"><span class="note">完结</span></a></li>
</ul></body></html>`;

const DETAIL = `<!doctype html><html><body>
<h1>剧一</h1>
<div class="line" data-name="线路一">
<a href="/p/1.html" title="第1集"></a><a href="/p/2.html" title="第2集"></a>
</div>
<div class="line" data-name="线路二">
<a href="/p/3.html" title="第1集"></a>
</div>
</body></html>`;

test('采集规则 JSON：识别与宽松解析', () => {
  assert.equal(isJsonRule(RULE), true);
  const parsed = parseJsonRuleText(`// 注释\n{"站名":"甲","数组":"<li>&&</li>",}`);
  assert.equal(parsed.站名, '甲');
});

test('采集规则 JSON：切片、通配与替换', () => {
  assert.deepEqual(extractAll('<li>甲</li><li>乙</li>', '<li>&&</li>'), ['甲', '乙']);
  assert.deepEqual(extractAll('<a href="x">标题</a>', 'href="*">&&<'), ['标题']);
  assert.deepEqual(extractAll('<p>广告内容</p><p>正片</p>', '<p>&&</p>[不包含:广告]'), ['正片']);
});

test('采集规则 JSON：分类与 URL 模板', () => {
  assert.deepEqual(parseClasses(RULE), [
    { id: '1', name: '电影' },
    { id: '2', name: '剧集' }
  ]);
  assert.equal(
    buildCategoryUrl(RULE, { id: 2, page: 3, filters: { by: 'time' } }),
    '/list/2-3.html'
  );
});

test('采集规则 JSON：首页列表与详情线路', async () => {
  const adapter = new JsonRuleAdapter({ id: 'test-rule', name: '测试采集', engine: 'json-rule', raw: RULE }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({ text: url.includes('/v/1') ? DETAIL : HOME, url, buffer: Buffer.from('') })
  };
  const home = await adapter.home();
  assert.equal(home.items.length, 2);
  assert.equal(home.items[0].title, '剧一');
  assert.equal(home.items[0].cover, 'https://example.com/1.jpg');

  const detail = await adapter.detail({ url: 'https://example.com/v/1.html' });
  assert.equal(detail.title, '剧一');
  assert.equal(detail.lines.length, 2);
  assert.equal(detail.lines[0].name, '线路一');
  assert.deepEqual(detail.lines[0].episodes.map((e) => e.url), [
    'https://example.com/p/1.html',
    'https://example.com/p/2.html'
  ]);
});

test('采集规则 JSON：注册表展开为 json-rule 视频源', async () => {
  const { SourceRegistry } = await import('../src/core/registry.js');
  const registry = new SourceRegistry({ persist: false });
  const added = await registry.importPayload(RULE, { origin: 'test' });
  assert.equal(added.length, 1);
  assert.equal(added[0].engine, 'json-rule');
  assert.equal(added[0].mediaType, 'video');
  assert.equal(added[0].name, '测试采集');
});

const JSOUP_RULE = {
  title: '电影港',
  class_name: '电影&剧集',
  class_value: 'ys&ds',
  class_url: 'https://www.dygang.tv/{cateId}/index_{catePg}.htm[firstPage=https://www.dygang.tv/{cateId}/index.htm]',
  cat_is_jsoup: '1',
  cat_arr_rule: 'body&&table[width=388]',
  cat_title: 'img&&alt',
  cat_url: 'a&&href',
  cat_pic: 'img&&src',
  cat_prefix: 'https://www.dygang.tv',
  Coding_format: 'UTF-8',
  tab_arr_rule: '#dede_content',
  tab_title: 'strong&&Text',
  list_arr_rule: '#dede_content',
  epi_arr_rule: 'table&&[href*=magnet]',
  epi_title: 'a&&Text',
  epi_url: 'a&&href',
  epiurl_prefix: '',
  epi_reverse: '0'
};

const JSOUP_HOME = `<!doctype html><html><body>
<table width="388"><tr><td><a href="/ys/1.htm"><img src="/1.jpg" alt="影片一"></a></td></tr></table>
<table width="388"><tr><td><a href="/ys/2.htm"><img src="/2.jpg" alt="影片二"></a></td></tr></table>
</body></html>`;
const JSOUP_DETAIL = `<!doctype html><html><body><div id="dede_content">
<table><tr><a href="magnet:?xt=urn:btih:abc">影片一.mkv</a></tr></table>
</div></body></html>`;

test('采集规则 JSON：海阔英文 jsoup 规则', async () => {
  assert.equal(isJsonRule(JSOUP_RULE), true);
  const adapter = new JsonRuleAdapter({ id: 'jsoup-rule', name: '电影港', engine: 'json-rule', raw: JSOUP_RULE }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({ text: JSOUP_HOME, url, buffer: Buffer.from(JSOUP_HOME) })
  };
  const home = await adapter.home();
  assert.equal(home.items.length, 2);
  assert.equal(home.items[0].title, '影片一');
  assert.equal(home.items[0].id, 'https://www.dygang.tv/ys/1.htm');
  assert.equal(home.items[0].cover, 'https://www.dygang.tv/1.jpg');

  adapter.client = {
    request: async (url) => ({ text: JSOUP_DETAIL, url: 'https://www.dygang.tv/ys/1.htm', buffer: Buffer.from(JSOUP_DETAIL) })
  };
  const detail = await adapter.detail({ url: 'https://www.dygang.tv/ys/1.htm' });
  assert.equal(detail.lines[0].episodes[0].name, '影片一.mkv');
  assert.match(detail.lines[0].episodes[0].url, /^magnet:/);
});

const ZH_JSOUP_RULE = {
  规则名: '剧圈圈',
  首页推荐链接: 'https://example.com',
  网页编码格式: 'UTF-8',
  首页列表数组规则: '.home',
  首页片单列表数组规则: '.item',
  分类链接: 'https://example.com/list/{cateId}/{catePg}.html',
  分类名称: '电影&剧集',
  分类名称替换词: 'movie&tv',
  分类列表数组规则: '.list&&.item',
  分类片单标题: '.title&&Text',
  分类片单链接: 'a&&href',
  分类片单图片: 'img&&data-original',
  分类片单链接加前缀: 'https://example.com',
  线路列表数组规则: '.tabs&&.tab',
  线路标题: 'Text',
  播放列表数组规则: '.plays',
  选集列表数组规则: 'a',
  选集标题: 'a&&Text',
  选集链接: 'a&&href',
  选集链接加前缀: 'https://example.com'
};

const ZH_JSOUP_HOME = `<!doctype html><html><body><div class="home">
<div class="item"><a href="/v/1.html" title="甲"><img data-original="/1.jpg"></a></div>
<div class="item"><a href="/v/2.html" title="乙"><img data-original="/2.jpg"></a></div>
</div></body></html>`;
const ZH_JSOUP_DETAIL = `<!doctype html><html><body>
<div class="tabs"><div class="tab">线路一</div></div>
<div class="plays"><a href="/p/1.html">第1集</a></div>
</body></html>`;

test('采集规则 JSON：海阔中文 jsoup 规则', async () => {
  assert.equal(isJsonRule(ZH_JSOUP_RULE), true);
  const adapter = new JsonRuleAdapter({ id: 'zh-jsoup', name: '剧圈圈', engine: 'json-rule', raw: ZH_JSOUP_RULE }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({ text: ZH_JSOUP_HOME, url, buffer: Buffer.from(ZH_JSOUP_HOME) })
  };
  const home = await adapter.home();
  assert.equal(home.items.length, 2);
  assert.equal(home.items[0].title, '甲');
  assert.equal(home.items[0].id, 'https://example.com/v/1.html');

  adapter.client = {
    request: async () => ({ text: ZH_JSOUP_DETAIL, url: 'https://example.com/v/1.html', buffer: Buffer.from(ZH_JSOUP_DETAIL) })
  };
  const detail = await adapter.detail({ url: 'https://example.com/v/1.html' });
  assert.equal(detail.lines[0].name, '线路一');
  assert.equal(detail.lines[0].episodes[0].name, '第1集');
  assert.equal(detail.lines[0].episodes[0].url, 'https://example.com/p/1.html');
});

test('宽松 JSON：容忍字符串里的裸换行与尾逗号', () => {
  const parsed = parseJsonRuleText('{"url":"https://a/b  \n","name":"甲",}');
  assert.equal(parsed.name, '甲');
  assert.equal(parsed.url, 'https://a/b  ');
});

test('采集规则 JSON：jsoup 索引选择器', () => {
  const html = '<div class="box"><span>一</span><span>二</span><span>三</span></div>';
  assert.deepEqual(selectNodes(html, '.box&&span,2&&Text'), ['二']);
  assert.deepEqual(selectNodes(html, '.box&&span&&Text'), ['一', '二', '三']);
});

test('采集规则 JSON：注册表展开为影视源', async () => {
  const entries = await expandPayload(ZH_JSOUP_RULE, { origin: 'test.json' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].engine, 'json-rule');
  assert.equal(entries[0].mediaType, 'video');
  assert.match(entries[0].id, /^json-rule-/);
});

test('采集规则 JSON：请求头不被二次拼接', () => {
  assert.equal(parseHeaders('User-Agent$MOBILE_UA')['User-Agent'].includes('Android'), true);
  assert.equal(parseHeaders('MOBILE_UA')['User-Agent'].includes('Android'), true);
  const rule = normalizeRule({ title: '甲', class_url: 'https://a/{cateId}', Headers: 'User-Agent$MOBILE_UA' });
  assert.equal(rule['请求头'], 'User-Agent$MOBILE_UA');
});

test('采集规则 JSON：列表与选集链接前后缀', async () => {
  const rule = {
    ...RULE,
    链接前缀: 'https://cdn.example.com',
    播放前缀: 'https://player.example.com'
  };
  const adapter = new JsonRuleAdapter({ id: 'prefix-rule', name: '前后缀', engine: 'json-rule', raw: rule }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({ text: url.includes('/v/1') ? DETAIL : HOME, url, buffer: Buffer.from('') })
  };
  const home = await adapter.home();
  assert.equal(home.items[0].id, 'https://cdn.example.com/v/1.html');
  const detail = await adapter.detail({ url: 'https://example.com/v/1.html' });
  assert.equal(detail.lines[0].episodes[0].url, 'https://player.example.com/p/1.html');
});

test('采集规则 JSON：详情标签兜底只取有效字段', () => {
  const html = '<div>主 演 甲 乙 导 演 丙 年 代 2026 产 地 泰国 类 别 电视剧 简 介 一段剧情。</div>';
  assert.equal(extractLabeledMeta(html, '主演'), '甲 乙');
  assert.equal(extractLabeledMeta(html, '年代'), '2026');
  assert.equal(extractLabeledMeta(html, '地区'), '泰国');
  assert.equal(extractLabeledMeta(html, '类型'), '电视剧');
  assert.equal(extractLabeledMeta(html, '简介'), '一段剧情。');
});

test('采集规则 JSON：分类与搜索按页模板给出下一页', async () => {
  const rule = {
    ...RULE,
    搜索数组: '<li>&&</li>',
    搜索标题: 'title="&&"',
    搜索链接: 'href="&&"'
  };
  const adapter = new JsonRuleAdapter({ id: 'page-rule', name: '分页', engine: 'json-rule', raw: rule }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({ text: HOME, url, buffer: Buffer.from('') })
  };
  const category = await adapter.category({ id: '1', page: 2 });
  assert.equal(category.pageCount, 3);
  const search = await adapter.search({ keyword: '剧', page: 1 });
  assert.equal(search.pageCount, 2);
});

test('采集规则 JSON：中文规则首页开关与起始页', () => {
  const rule = normalizeRule({
    规则名: '甲',
    分类链接: 'https://a/{cateId}/{catePg}.html',
    是否开启获取首页数据: '否',
    分类起始页码: '2'
  });
  assert.equal(rule['首页'], '0');
  assert.equal(rule['起始页'], '2');
});

test('采集规则 JSON：中文筛选字段映射', () => {
  const rule = normalizeRule({
    规则名: '甲',
    分类链接: 'https://a/{cateId}/{catePg}.html',
    筛选类型名称: '电影&剧集',
    筛选类型替换词: 'movie&tv',
    筛选排序名称: '时间&人气',
    筛选排序替换词: 'time&hits'
  });
  const filters = parseFilters(rule);
  assert.deepEqual(filters.find((one) => one.id === 'type').values, [
    { id: 'movie', name: '电影' },
    { id: 'tv', name: '剧集' }
  ]);
  assert.deepEqual(filters.find((one) => one.id === 'by').values.map((one) => one.id), ['time', 'hits']);
});

test('采集规则 JSON：播放二次截取与相对跳转地址', async () => {
  const rule = {
    ...RULE,
    跳转播放链接: 'var now="&&"',
    播放二次截取: 'id="player"&&</script>'
  };
  const adapter = new JsonRuleAdapter({ id: 'play-rule', name: '播放', engine: 'json-rule', raw: rule }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({
      text: `<script>var now="https://bad.example/x.m3u8"</script><div id="player"><script>var now="/cdn/real.m3u8"</script></div>`,
      url,
      buffer: Buffer.from('')
    })
  };
  const play = await adapter.play({ id: 'https://example.com/p/1.html' });
  assert.equal(play.url, 'https://example.com/cdn/real.m3u8');
  assert.equal(play.parse, 0);
});

test('采集规则 JSON：搜索模式 0 直接读 JSON 列表', async () => {
  const rule = {
    ...RULE,
    搜索url: 'https://api.example.com/search?wd={wd}',
    搜索截取模式: '0',
    搜索数组: 'data.list',
    搜索标题: 'name',
    搜索链接: 'url',
    搜索图片: 'pic',
    搜索副标题: 'note'
  };
  const adapter = new JsonRuleAdapter({ id: 'json-search', name: 'JSON搜索', engine: 'json-rule', raw: rule }, {});
  await adapter.init();
  adapter.client = {
    request: async (url) => ({
      text: JSON.stringify({ data: { list: [{ name: '剧一', url: '/v/1.html', pic: '/1.jpg', note: '更新至1集' }] } }),
      url,
      buffer: Buffer.from('')
    })
  };
  const res = await adapter.search({ keyword: '剧', page: 1 });
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].title, '剧一');
  assert.equal(res.items[0].id, 'https://example.com/v/1.html');
  assert.equal(res.items[0].cover, 'https://example.com/1.jpg');
});
