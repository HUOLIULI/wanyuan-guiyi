import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { BuiltinSkills } from '../src/ai/builtin-skills.js';
import { makeDrpySource } from '../src/ai/drpy-maker.js';

test('内置 drpy-node-coder 技能可被项目加载，并带参考文档', async () => {
  const skills = new BuiltinSkills();
  await skills.load();
  const item = skills.get('drpy-node-coder');
  assert.ok(item, '应内置 drpy-node-coder');
  assert.match(item.content, /总控工作流|建源/);
  assert.ok(item.refsCount >= 10, `参考文档数量异常：${item.refsCount}`);
  assert.match(skills.guide('drpy-node-coder'), /L3|证据/);
  const listed = skills.list()[0];
  assert.equal(listed.content, undefined, '列表接口不应带整份原文');
  assert.ok(listed.preview.length > 100);
});

test('技能引导的 drpy3 造源：模型代码必须通过真实搜索/详情/播放', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url.startsWith('/search')) {
      res.end('<ul class="list"><li class="item"><a href="/detail/1">测试片一</a></li><li class="item"><a href="/detail/2">测试片二</a></li></ul>');
      return;
    }
    if (req.url === '/detail/1') {
      res.end(`<h1>测试片一</h1><div class="desc">简介</div><a class="ep" href="${base}/video/1.m3u8">第1集</a>`);
      return;
    }
    if (req.url === '/video/1.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U');
      return;
    }
    res.end('<form action="/search"><input name="wd"/></form><ul class="list"><li class="item"><a href="/detail/1">测试片一</a></li><li class="item"><a href="/detail/2">测试片二</a></li></ul>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const code = `export default {
  meta: { title: '本地技能源', host: '${base}' },
  rule: {},
  async home() {
    const html = await req('${base}/');
    const names = pdfa(html, 'li.item a&&Text');
    const links = pdfa(html, 'li.item a&&href');
    return { class: [{ type_id: '1', type_name: '电影' }], list: names.map((name, i) => ({ vod_id: links[i], vod_name: name })) };
  },
  async category(tid, pg) { return { list: [], page: Number(pg), pagecount: 1 }; },
  async search(wd, quick, pg) {
    const html = await req('${base}/search?wd=' + encodeURIComponent(wd));
    const names = pdfa(html, 'li.item a&&Text');
    const links = pdfa(html, 'li.item a&&href');
    return { list: names.map((name, i) => ({ vod_id: links[i], vod_name: name })) };
  },
  async detail(id) {
    const html = await req(id);
    return { list: [{ vod_id: id, vod_name: pdfh(html, 'h1&&Text') || '测试片一', vod_content: '简介', vod_play_from: '线路', vod_play_url: '第1集$${base}/video/1.m3u8' }] };
  },
  async play(flag, id) { return { parse: 0, url: id }; }
}`;
    const made = await makeDrpySource({
      url: `${base}/`,
      keyword: '测试',
      config: { ai: { enabled: true, apiKey: 'sk-test', baseUrl: 'https://example.com/v1', model: 'test' } },
      chat: async () => ({ data: { title: '本地技能源', host: base, code, notes: 'L3 测试' }, error: '' })
    });
    assert.equal(made.ok, true, made.reason);
    assert.equal(made.report.probe.status, 'alive');
    assert.ok(made.report.probe.searchCount > 0);
    assert.ok(made.report.probe.detail.lines > 0);
    assert.match(made.report.probe.detail.playUrl, /video\/1\.m3u8/);
    assert.equal(made.skill.id, 'drpy-node-coder');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
