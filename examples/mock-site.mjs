/**
 * 演示 / 测试共用的 mock 站：一套页面同时覆盖 CSS / JSON / RSS / 漫画 / TVBox / drpy / Python。
 * 端口随机（listen(0)），调用方自行决定端口。
 *
 * 用法：
 *   import { startMockSite } from './mock-site.mjs';
 *   const site = await startMockSite();   // site.url 形如 http://127.0.0.1:52341
 */
import http from 'node:http';

export async function startMockSite() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const send = (body, type = 'text/html; charset=utf-8') => {
      res.writeHead(200, { 'Content-Type': type });
      res.end(body);
    };
    const json = (obj) => send(JSON.stringify(obj), 'application/json; charset=utf-8');

    // ---------- 站点首页（AI 造源/修源的探测入口） ----------
    if (path === '/' || path === '/index.html' || path === '/book/') {
      return send(`<!doctype html><html><head><title>Mock 书站</title></head><body>
        <form action="/book/search" method="get">
          <input type="text" name="q" placeholder="搜索书名"/><button type="submit">搜索</button>
        </form>
        <ul class="booklist">
          <li><a href="/book/1">测试之书</a><span class="author">测试作者</span></li>
          <li><a href="/book/2">测试外传</a><span class="author">另一位作者</span></li>
          <li><a href="/book/1">测试之书</a><span class="author">测试作者</span></li>
        </ul></body></html>`);
    }

    // ---------- 归因测试：站点首页正常，但站内搜索已失效 ----------
    if (path === '/dead/' || path === '/dead/index.html') {
      return send(`<!doctype html><html><head><title>搜索坏掉的站</title></head><body>
        <ul class="booklist">
          <li><a href="/dead/book/1">还能看的书</a><span class="author">作者甲</span></li>
          <li><a href="/dead/book/2">另一本书</a><span class="author">作者乙</span></li>
        </ul></body></html>`);
    }
    if (path === '/dead/search') {
      return send(`<!doctype html><html><head><title>搜索</title></head><body>
        <div class="result-empty">没有找到相关结果</div></body></html>`);
    }

    // ---------- 索引型上游（yck 那种「HTML 列表 + json/id/N.json」） ----------
    if (path === '/yuedu/shuyuan/index.html') {
      const base = `http://${req.headers.host}`;
      const page = url.searchParams.get('page') || '1';
      const rows = page === '1' ? [8285, 8286] : [];
      return send(`<!doctype html><html><body><ul>${rows
        .map((id) => `<li><a href="/yuedu/shuyuan/content/id/${id}.html">源 ${id}</a></li>`)
        .join('')}</ul><a href="${base}/yuedu/shuyuan/index.html?page=2">下一页</a></body></html>`);
    }
    if (path === '/yuedu/shuyuan/json/id/8285.json' || path === '/yuedu/shuyuan/json/id/8286.json') {
      const base = `http://${req.headers.host}`;
      const dead = path.includes('8286');
      return json([
        {
          bookSourceName: dead ? '索引死链源' : '索引好源',
          bookSourceGroup: '测试',
          bookSourceType: 0,
          bookSourceUrl: dead ? 'http://127.0.0.1:9/' : `${base}/book/`,
          searchUrl: dead ? 'http://127.0.0.1:9/s?q={{key}}' : `${base}/book/search?q={{key}}`,
          ruleSearch: { bookList: '@css:table.grid tr', name: 'a@text', bookUrl: 'a@href' },
          ruleBookInfo: { name: '//meta[@property="og:novel:book_name"]/@content' },
          ruleToc: { chapterList: '@css:#list dl dd', chapterName: 'a@text', chapterUrl: 'a@href' },
          ruleContent: { content: '@css:#content@html' }
        }
      ]);
    }

    // ---------- 源仓库上游清单（同步/去重/探活/入库用） ----------
    if (path === '/upstream/sources.json') {
      const base = `http://${req.headers.host}`;
      const good = {
        bookSourceName: 'Mock 自检源',
        bookSourceGroup: '测试',
        bookSourceType: 0,
        bookSourceUrl: `${base}/book/`,
        searchUrl: `${base}/book/search?q={{key}}`,
        ruleSearch: {
          bookList: '@css:table.grid tr',
          name: 'a@text',
          bookUrl: 'a@href',
          author: 'td:nth-child(2)@text'
        },
        ruleBookInfo: {
          name: '//meta[@property="og:novel:book_name"]/@content',
          author: '//meta[@property="og:novel:author"]/@content',
          intro: '@css:#intro@text',
          coverUrl: '//meta[@property="og:image"]/@content'
        },
        ruleToc: { chapterList: '@css:#list dl dd', chapterName: 'a@text', chapterUrl: 'a@href' },
        ruleContent: { content: '@css:#content@html' }
      };
      const mirror = { ...good, bookSourceName: 'Mock 自检源-镜像' };
      const dead = {
        ...good,
        bookSourceName: '死链源',
        bookSourceUrl: 'http://127.0.0.1:9/',
        searchUrl: 'http://127.0.0.1:9/s?q={{key}}'
      };
      return json([good, mirror, dead]);
    }

    // ---------- 归因/自动修复上游：站点正常，只有搜索选择器是坏的 ----------
    if (path === '/upstream/broken.json') {
      const base = `http://${req.headers.host}`;
      return json([
        {
          bookSourceName: '坏规则待修源',
          bookSourceGroup: '测试',
          bookSourceType: 0,
          bookSourceUrl: `${base}/book/`,
          searchUrl: `${base}/book/search?q={{key}}`,
          ruleSearch: { bookList: '@css:table.nope tr', name: 'a@text', bookUrl: 'a@href' },
          ruleBookInfo: {
            name: '//meta[@property="og:novel:book_name"]/@content',
            author: '//meta[@property="og:novel:author"]/@content',
            intro: '@css:#intro@text',
            coverUrl: '//meta[@property="og:image"]/@content'
          },
          ruleToc: { chapterList: '@css:#list dl dd', chapterName: 'a@text', chapterUrl: 'a@href' },
          ruleContent: { content: '@css:#content@html' }
        }
      ]);
    }

    // ---------- Legado CSS 书源 ----------
    if (path === '/book/search') {
      const q = url.searchParams.get('q') || '测试';
      return send(`<!doctype html><html><body>
        <table class="grid">
          <tr><th>书名</th><th>作者</th><th>分类</th><th>最新章节</th></tr>
          <tr>
            <td class="odd"><a href="/book/1">${q}之书</a></td>
            <td class="odd">测试作者</td>
            <td class="even">玄幻</td>
            <td class="even"><a href="/book/1/2">第2章 结尾</a></td>
          </tr>
          <tr>
            <td class="odd"><a href="/book/2">${q}外传</a></td>
            <td class="odd">另一位作者</td>
            <td class="even">都市</td>
            <td class="even"><a href="/book/2/1">第1章 开始</a></td>
          </tr>
        </table></body></html>`);
    }
    if (path === '/book/1') {
      return send(`<!doctype html><html><head>
        <meta property="og:novel:book_name" content="测试之书">
        <meta property="og:novel:author" content="测试作者">
        <meta property="og:novel:category" content="玄幻">
        <meta property="og:image" content="/cover/1.jpg">
        </head><body>
        <div id="intro"><p>这是一本用于测试的书。</p></div>
        <div id="list"><dl>
          <dt>最新章节</dt>
          <dd><a href="/book/1/2">第2章 结尾</a></dd>
          <dd><a href="/book/1/1">第1章 开始</a></dd>
        </dl></div></body></html>`);
    }
    if (/^\/book\/1\/\d+$/.test(path)) {
      return send(`<html><body><div id="content"><p>第一段正文。</p><p>第二段正文。</p>
        <script>alert('x')</script></div></body></html>`);
    }

    // ---------- Legado JSON 书源 ----------
    if (path === '/api/search') {
      const key = url.searchParams.get('key') || '';
      return json({
        code: 0,
        data: {
          list: [
            { id: 11, title: `${key}·JSON 之书`, author: 'JSON 作者', cover: '/cover/11.jpg', url: '/api/book?id=11', last: '第3章' },
            { id: 12, title: `${key}·JSON 外传`, author: '另一位', cover: '/cover/12.jpg', url: '/api/book?id=12', last: '第1章' }
          ]
        }
      });
    }
    if (path === '/api/book') {
      return json({
        code: 0,
        data: {
          id: 11,
          title: 'JSON 之书',
          author: 'JSON 作者',
          cover: '/cover/11.jpg',
          intro: 'JSON 源的简介',
          tocUrl: '/api/toc?id=11'
        }
      });
    }
    if (path === '/api/toc') {
      return json({
        code: 0,
        data: {
          chapters: [
            { title: '第1章 JSON 开始', url: '/api/content?id=11-1' },
            { title: '第2章 JSON 继续', url: '/api/content?id=11-2' }
          ]
        }
      });
    }
    if (path === '/api/content') {
      return json({ code: 0, data: { id: url.searchParams.get('id'), content: 'JSON 正文第一段。\nJSON 正文第二段。' } });
    }

    // ---------- 漫画源 ----------
    if (path === '/comic/1') {
      return send(`<html><head><meta property="og:novel:book_name" content="测试漫画"></head><body>
        <div id="intro">漫画简介</div>
        <div id="list"><ul>
          <li><a href="/comic/1/1">第1话</a></li>
          <li><a href="/comic/1/2">第2话</a></li>
        </ul></div></body></html>`);
    }
    if (/^\/comic\/1\/\d+$/.test(path)) {
      return send(`<html><body><div class="chapter">
        <img data-src="/img/1.jpg"><img data-src="/img/2.jpg">
        </div></body></html>`);
    }

    // ---------- 订阅源 ----------
    if (path === '/rss/') {
      return send(`<html><body><div class="feed">
        <div class="article"><h2><a href="/rss/post/1">订阅文章一</a></h2><span class="date">2026-12-01</span><p class="desc">第一篇文章摘要</p></div>
        <div class="article"><h2><a href="/rss/post/2">订阅文章二</a></h2><span class="date">2026-12-02</span><p class="desc">第二篇文章摘要</p></div>
      </div></body></html>`);
    }
    if (/^\/rss\/post\/\d+$/.test(path)) {
      return send(`<html><head><title>订阅文章</title></head><body>
        <h1 class="title">订阅文章正文标题</h1>
        <div class="content"><p>文章正文第一段。</p><p>文章正文第二段。</p></div>
        </body></html>`);
    }

    // ---------- TVBox JSON ----------
    if (path === '/tvbox') {
      const ac = url.searchParams.get('ac');
      if (ac === 'list') {
        return json({ class: [{ type_id: 1, type_name: '电影' }, { type_id: 2, type_name: '剧集' }], list: [] });
      }
      if (url.searchParams.get('ids')) {
        return json({
          list: [
            {
              vod_id: url.searchParams.get('ids'),
              vod_name: 'TVBox 影片',
              vod_pic: '/cover/tv.jpg',
              vod_content: '影片简介',
              vod_play_from: '线路A$$$线路B',
              vod_play_url: '第1集$http://cdn.example.com/1.m3u8#第2集$http://cdn.example.com/2.m3u8$$$第1集$http://cdn2.example.com/1.m3u8'
            }
          ]
        });
      }
      const pg = Number(url.searchParams.get('pg')) || 1;
      return json({
        page: pg,
        pagecount: 3,
        limit: 20,
        total: 40,
        list: [
          { vod_id: 100, vod_name: 'TVBox 影片', vod_pic: '/cover/tv.jpg', vod_remarks: 'HD', type_name: '电影' },
          { vod_id: 101, vod_name: 'TVBox 影片二', vod_pic: '/cover/tv2.jpg', vod_remarks: '更新至2集', type_name: '剧集' }
        ]
      });
    }

    // ---------- TVBox XML ----------
    if (path === '/cms-xml' || path === '/cms-xml/api.php/provide/vod') {
      return send(`<?xml version="1.0" encoding="utf-8"?>
        <rss>
          <class><ty id="1">电影</ty><ty id="2">剧集</ty></class>
          <list page="1" pagecount="2" limit="20" total="30">
            <video>
              <id>200</id><name>XML 影片</name><type>电影</type><pic>/cover/xml.jpg</pic>
              <note>HD</note><year>2026</year><area>大陆</area><des>XML 简介</des>
              <dl><dd flag="线路A">第1集$http://cdn.example.com/x1.m3u8#第2集$http://cdn.example.com/x2.m3u8</dd></dl>
            </video>
          </list>
        </rss>`, 'text/xml; charset=utf-8');
    }

    // ---------- drpy3 ----------
    if (path === '/dr3/home') {
      return json({
        class: [{ type_id: '1', type_name: '电影' }],
        list: [{ vod_id: '300', vod_name: 'DR3 影片', vod_pic: '/cover/dr3.jpg', vod_remarks: 'HD' }]
      });
    }
    if (path === '/dr3/list') {
      return json({
        list: [{ vod_id: '301', vod_name: 'DR3 列表片', vod_pic: '/cover/dr3.jpg', vod_remarks: '第1集' }],
        page: 1,
        pagecount: 2
      });
    }
    if (path === '/dr3/detail') {
      return json({
        list: [
          {
            vod_id: '300',
            vod_name: 'DR3 影片',
            vod_pic: '/cover/dr3.jpg',
            vod_content: 'DR3 简介',
            vod_play_from: 'DR3线路',
            vod_play_url: '第1集$http://cdn.example.com/dr3.m3u8'
          }
        ]
      });
    }
    if (path === '/dr3/search') {
      return json({ list: [{ vod_id: '302', vod_name: 'DR3 搜索 测试', vod_pic: '/cover/dr3.jpg' }] });
    }

    // ---------- drpy2 ----------
    if (path.startsWith('/dr2/list') || path.startsWith('/dr2/search')) {
      return send(`<html><body>
        <div class="item"><a href="/dr2/detail/9"><img class="pic" src="/cover/dr2.jpg"><h3>DR2 影片</h3></a><span class="remark">HD</span></div>
        <div class="item"><a href="/dr2/detail/10"><img class="pic" src="/cover/dr2b.jpg"><h3>DR2 影片二</h3></a><span class="remark">第2集</span></div>
      </body></html>`);
    }
    if (/^\/dr2\/detail\/\d+$/.test(path)) {
      return send(`<html><body>
        <h1>DR2 详情标题</h1><img class="pic" src="/cover/dr2.jpg">
        <div class="desc">DR2 详情简介</div>
        <a class="play" href="http://cdn.example.com/dr2.m3u8">播放</a>
      </body></html>`);
    }

    // ---------- Python ----------
    if (path === '/py/home') {
      return json({ class: [{ type_id: '1', type_name: '电影' }], filters: { 1: [{ key: 'area', name: '地区', value: [{ n: '全部', v: '' }, { n: '大陆', v: 'cn' }] }] } });
    }
    if (path === '/py/list') {
      return json({
        list: [{ vod_id: '400', vod_name: 'PY 影片', vod_pic: '/cover/py.jpg', vod_remarks: 'HD' }],
        page: 1,
        pagecount: 2,
        limit: 20,
        total: 30
      });
    }
    if (path === '/py/detail') {
      return json({
        list: [
          {
            vod_id: '400',
            vod_name: 'PY 影片',
            vod_pic: '/cover/py.jpg',
            vod_content: 'PY 简介',
            vod_play_from: 'PY线路',
            vod_play_url: '第1集$http://cdn.example.com/py.m3u8'
          }
        ]
      });
    }
    if (path === '/py/search') {
      return json({ list: [{ vod_id: '401', vod_name: 'PY 搜索 测试', vod_pic: '/cover/py.jpg' }] });
    }

    // ---------- 故障注入 ----------
    if (path === '/slow') {
      const ms = Number(url.searchParams.get('ms')) || 1500;
      setTimeout(() => send('<html><body><div class="item"><a href="/x">慢站</a></div></body></html>'), ms);
      return;
    }
    if (path === '/slow-json') {
      const ms = Number(url.searchParams.get('ms')) || 1500;
      setTimeout(() => json({ list: [{ vod_id: 900, vod_name: '慢站影片' }], page: 1 }), ms);
      return;
    }
    if (path === '/boom') {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('boom');
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('mock: not found ' + path);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/** 兼容旧名字（测试里一直用 startMock）。 */
export const startMock = startMockSite;
