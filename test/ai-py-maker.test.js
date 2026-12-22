import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makePySource } from '../src/ai/py-maker.js';

test('T4 Python 造源：BaseSpider 代码必须通过真实搜索/详情/播放', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url.startsWith('/search')) {
      res.end('<ul class="list"><li><a href="/detail/1">测试片一</a></li><li><a href="/detail/2">测试片二</a></li></ul>');
      return;
    }
    if (req.url === '/detail/1') {
      res.end('<h1>测试片一</h1><div class="desc">简介</div><a href="/video/1.m3u8">第1集</a>');
      return;
    }
    if (req.url === '/video/1.m3u8') {
      res.setHeader('content-type', 'application/vnd.apple.mpegurl');
      res.end('#EXTM3U');
      return;
    }
    res.end('<ul class="list"><li><a href="/detail/1">测试片一</a></li><li><a href="/detail/2">测试片二</a></li></ul>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'wy-py-'));
  try {
    const code = `from base.spider import Spider as BaseSpider
import re

class Spider(BaseSpider):
    def init(self, extend=''):
        self.base = '${base}'
        self.headers = {'User-Agent': self.ua}

    def _list(self, url):
        html = self.fetch(url)
        out = []
        for href, name in re.findall(r'<a[^>]+href="([^"]+)"[^>]*>([^<]+)</a>', html):
            full = href if href.startswith('http') else self.base + href
            out.append({'vod_id': full, 'vod_name': name.strip()})
        return out

    def homeContent(self, filter):
        return {'class': [{'type_id': '1', 'type_name': '电影'}], 'list': self._list(self.base + '/')}

    def categoryContent(self, tid, pg, filter, extend):
        return {'list': [], 'page': int(pg), 'pagecount': 1}

    def searchContent(self, key, quick, pg='1'):
        return {'list': self._list(self.base + '/search?wd=' + key)}

    def detailContent(self, ids):
        url = ids[0] if isinstance(ids, list) else ids
        return {'list': [{'vod_id': url, 'vod_name': '测试片一', 'vod_content': '简介',
                          'vod_play_from': '线路', 'vod_play_url': '第1集$' + self.base + '/video/1.m3u8'}]}

    def playerContent(self, flag, id, vipFlags=None):
        return {'parse': 0, 'url': id}
`;
    const made = await makePySource({
      url: `${base}/`,
      keyword: '测试',
      config: {
        ai: { enabled: true, apiKey: 'sk-test', baseUrl: 'https://example.com/v1', model: 'test' },
        pythonCacheDir: cache
      },
      chat: async () => ({ data: { title: '本地 Python 源', host: base, code, notes: 'L3 测试' }, error: '' })
    });
    assert.equal(made.ok, true, made.reason);
    assert.equal(made.engine, 'tvbox-py');
    assert.equal(made.report.probe.status, 'alive');
    assert.ok(made.report.probe.searchCount > 0);
    assert.ok(made.report.probe.detail.lines > 0);
    assert.match(made.report.probe.detail.playUrl, /video\/1\.m3u8/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
