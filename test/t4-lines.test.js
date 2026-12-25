import test from 'node:test';
import assert from 'node:assert/strict';

import { detailVod } from '../src/server/t4.js';
import { LineRankCache } from '../src/core/line-rank.js';

const entry = { id: 'film-1', name: '测试影视源', engine: 'drpy3', mediaType: 'video' };

function twoLinesDetail() {
  return {
    id: 'vod-1',
    title: '测试影片',
    lines: [
      {
        name: '慢线路',
        episodes: [
          { name: '第1集', url: 'https://slow.example.com/v/1.m3u8' },
          { name: '第2集', url: 'https://slow.example.com/v/2.m3u8' }
        ]
      },
      {
        name: '快线路',
        episodes: [
          { name: '第1集', url: 'https://fast.example.com/v/1.m3u8' },
          { name: '第2集', url: 'https://fast.example.com/v/2.m3u8' }
        ]
      }
    ]
  };
}

function makeCtx(lineRanker, t4Config = {}) {
  return {
    config: {
      t4: {
        lineRank: true,
        lineProbeTtlMs: 600_000,
        lineProbeConcurrency: 2,
        lineProbeBudgetMs: 1_000,
        ...t4Config
      }
    },
    logger: { debug() {} }
  };
}

function makeProbeCache() {
  return new LineRankCache({
    ttlMs: 600_000,
    concurrency: 2,
    budgetMs: 1_000,
    probeTimeoutMs: 1_000,
    probe: async (url) => {
      const slow = String(url).includes('slow.example.com');
      await new Promise((resolve) => setTimeout(resolve, 2));
      return {
        ok: true,
        status: 200,
        ms: slow ? 2800 : 120,
        bytes: 1024,
        kind: 'm3u8'
      };
    }
  });
}

function splitPlayGroups(vod) {
  const from = vod.vod_play_from.split('$$$');
  const urls = vod.vod_play_url.split('$$$');
  return from.map((name, i) => ({
    name,
    episodes: urls[i].split('#').map((segment) => {
      const pos = segment.indexOf('$');
      return {
        name: segment.slice(0, pos),
        url: segment.slice(pos + 1)
      };
    })
  }));
}

test('关闭线路择优时，详情字段和播放串与旧口径逐字一致', async () => {
  const ctx = makeCtx(null, { lineRank: false });
  const detail = twoLinesDetail();
  const vod = await detailVod(ctx, detail, entry, '', 'key', {
    lineRankConfig: { enabled: false }
  });

  const expected = {
    vod_id: 'vod-1',
    vod_name: '测试影片',
    vod_pic: '',
    vod_remarks: '共 2 章',
    vod_content: '',
    vod_year: '',
    vod_area: '',
    vod_lang: '',
    vod_actor: '',
    vod_director: '',
    vod_class: '',
    vod_score: '',
    vod_play_from: '慢线路$$$快线路',
    vod_play_url: [
      '第1集$https://slow.example.com/v/1.m3u8#第2集$https://slow.example.com/v/2.m3u8',
      '第1集$https://fast.example.com/v/1.m3u8#第2集$https://fast.example.com/v/2.m3u8'
    ].join('$$$'),
    vod_tag: ''
  };

  assert.deepEqual(vod, expected);
  assert.equal(JSON.stringify(vod), JSON.stringify(expected));
  assert.equal(Object.prototype.hasOwnProperty.call(vod, 'vod_line_rank'), false);
});

test('缓存未命中的首次详情保持上游顺序，后台测速完成后下次才把慢线路后置', async () => {
  const ranker = makeProbeCache();
  const ctx = makeCtx(ranker);

  const first = await detailVod(ctx, twoLinesDetail(), entry, 'http://127.0.0.1:7788', 'key', {
    lineRanker: ranker
  });
  assert.deepEqual(first.vod_play_from.split('$$$'), ['慢线路', '快线路']);
  assert.equal(first.vod_line_rank, undefined);

  await ranker.whenIdle();

  const second = await detailVod(ctx, twoLinesDetail(), entry, 'http://127.0.0.1:7788', 'key', {
    lineRanker: ranker
  });
  const groups = splitPlayGroups(second);
  assert.deepEqual(groups.map((x) => x.name), ['快线路', '慢线路']);
  assert.deepEqual(groups.map((x) => x.episodes.map((e) => e.url)), [
    [
      'https://fast.example.com/v/1.m3u8',
      'https://fast.example.com/v/2.m3u8'
    ],
    [
      'https://slow.example.com/v/1.m3u8',
      'https://slow.example.com/v/2.m3u8'
    ]
  ]);

  // 降权不是删除：两条线路、四集地址都仍在，线路名也没有分数后缀。
  assert.equal(second.vod_play_from.split('$$$').length, 2);
  assert.ok(second.vod_play_from.includes('慢线路'));
  assert.ok(second.vod_play_from.includes('快线路'));
  assert.ok(!/[0-9]{2,}ms|score/i.test(second.vod_play_from));
  assert.equal(second.vod_line_rank.length, 2);
  assert.equal(second.vod_line_rank[0].name, '快线路');
  assert.equal(second.vod_line_rank[1].name, '慢线路');
});

test('历史失败证据可在不等待网络时把连续失败线路后置，且仍保留原始名称', async () => {
  const ranker = new LineRankCache({
    probe: async () => ({ ok: true, status: 200, ms: 5, bytes: 1, kind: 'media' })
  });
  const ctx = makeCtx(ranker);
  const detail = twoLinesDetail();

  const vod = await detailVod(ctx, detail, entry, '', 'key', {
    lineRanker: ranker,
    history: {
      慢线路: { latencyMs: 3200, failures: 2 },
      快线路: { latencyMs: 120, failures: 0 }
    }
  });

  assert.deepEqual(vod.vod_play_from.split('$$$'), ['快线路', '慢线路']);
  assert.ok(vod.vod_play_url.includes('slow.example.com'));
  assert.equal(vod.vod_line_rank[1].unavailable, true);
  assert.match(vod.vod_line_rank[1].reason, /连续失败2次/);
  await ranker.whenIdle();
});

test('连败线路本来就在末尾时不挪动名称，但仍输出不可用评分证据', async () => {
  const ranker = new LineRankCache({
    probe: async () => ({ ok: true, status: 200, ms: 5, bytes: 1, kind: 'media' })
  });
  const ctx = makeCtx(ranker);
  const detail = twoLinesDetail();
  detail.lines[0].name = '正常线路';
  detail.lines[1].name = '失败线路';

  const vod = await detailVod(ctx, detail, entry, '', 'key', {
    lineRanker: ranker,
    history: {
      正常线路: { latencyMs: 120, failures: 0 },
      失败线路: { latencyMs: 3200, failures: 2 }
    }
  });

  assert.deepEqual(vod.vod_play_from.split('$$$'), ['正常线路', '失败线路']);
  assert.equal(vod.vod_line_rank[1].name, '失败线路');
  assert.equal(vod.vod_line_rank[1].unavailable, true);
  await ranker.whenIdle();
});

test('同站同路径前缀线路合并：名称标注来源，集地址按序保留，元数据记录合并关系', async () => {
  const ranker = makeProbeCache();
  const ctx = makeCtx(ranker);
  const detail = {
    id: 'vod-merge',
    title: '同站重复线路',
    lines: [
      {
        name: '线路A',
        episodes: [
          { name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' },
          { name: '第2集', url: 'https://cdn.example.com/a/2.m3u8' }
        ]
      },
      {
        name: '线路B',
        episodes: [
          { name: '第1集', url: 'https://cdn.example.com/a/backup-1.m3u8' },
          { name: '第2集', url: 'https://cdn.example.com/a/backup-2.m3u8' }
        ]
      }
    ]
  };

  const vod = await detailVod(ctx, detail, entry, '', 'key', { lineRanker: ranker });
  const groups = splitPlayGroups(vod);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '线路A（合并：线路B）');
  assert.equal(groups[0].episodes.length, 4);
  assert.deepEqual(groups[0].episodes.map((e) => e.url), [
    'https://cdn.example.com/a/1.m3u8',
    'https://cdn.example.com/a/2.m3u8',
    'https://cdn.example.com/a/backup-1.m3u8',
    'https://cdn.example.com/a/backup-2.m3u8'
  ]);
  assert.deepEqual(vod.vod_line_rank[0].mergedFrom, ['线路A', '线路B']);
  await ranker.whenIdle();
});

test('不同镜像 host 不自动合并，只允许按速度排序', async () => {
  const ranker = makeProbeCache();
  const ctx = makeCtx(ranker);
  const detail = {
    id: 'vod-mirror',
    title: '镜像站',
    lines: [
      { name: '慢镜像', episodes: [{ name: '第1集', url: 'https://slow.example.com/a/1.m3u8' }] },
      { name: '快镜像', episodes: [{ name: '第1集', url: 'https://fast.example.com/a/1.m3u8' }] }
    ]
  };

  const first = await detailVod(ctx, detail, entry, '', 'key', { lineRanker: ranker });
  assert.equal(first.vod_play_from.split('$$$').length, 2);
  await ranker.whenIdle();
  const second = await detailVod(ctx, detail, entry, '', 'key', { lineRanker: ranker });
  assert.equal(second.vod_play_from.split('$$$').length, 2);
  assert.deepEqual(second.vod_play_from.split('$$$'), ['快镜像', '慢镜像']);
});

test('猫源分支合并后仍为每集保留原始 flag，不把合并展示名当作适配器线路', async () => {
  const ranker = new LineRankCache({
    probe: async () => ({ ok: true, status: 200, ms: 10, bytes: 1, kind: 'media' })
  });
  const ctx = makeCtx(ranker);
  const catEntry = { ...entry, engine: 'catvod' };
  const detail = {
    id: 'cat-1',
    title: '猫源合并',
    lines: [
      {
        name: '猫线路A',
        episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' }]
      },
      {
        name: '猫线路B',
        episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/2.m3u8' }]
      }
    ]
  };

  const vod = await detailVod(ctx, detail, catEntry, 'http://127.0.0.1:7788', 'catkey', {
    lineRanker: ranker
  });

  assert.equal(vod.vod_play_from, '猫线路A（合并：猫线路B）');
  const urls = vod.vod_play_url.split('#');
  assert.equal(urls.length, 2);

  for (const segment of urls) {
    const url = new URL(segment.slice(segment.indexOf('$') + 1), 'http://127.0.0.1:7788');
    assert.equal(url.pathname, '/t4/catkey');
    assert.ok(['猫线路A', '猫线路B'].includes(url.searchParams.get('flag')));
  }
  assert.deepEqual(
    urls.map((segment) => new URL(segment.slice(segment.indexOf('$') + 1), 'http://x').searchParams.get('flag')),
    ['猫线路A', '猫线路B']
  );
});

test('未合并的显式 line.flag 仍按旧口径用于猫源播放端点', async () => {
  const ranker = new LineRankCache({
    probe: async () => ({ ok: true, status: 200, ms: 10, bytes: 1, kind: 'media' })
  });
  const ctx = makeCtx(ranker);
  const catEntry = { ...entry, engine: 'catvod' };
  const detail = {
    id: 'cat-flag',
    title: '显式 flag',
    lines: [{
      name: '展示线路名',
      flag: 'adapter-flag',
      episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/1.m3u8' }]
    }]
  };

  const vod = await detailVod(ctx, detail, catEntry, 'http://127.0.0.1:7788', 'catkey', {
    lineRanker: ranker
  });
  const wrapped = vod.vod_play_url.split('#')[0].slice(vod.vod_play_url.split('#')[0].indexOf('$') + 1);
  const url = new URL(wrapped, 'http://127.0.0.1:7788');
  assert.equal(vod.vod_play_from, '展示线路名');
  assert.equal(url.searchParams.get('flag'), 'adapter-flag');
  await ranker.whenIdle();
});

test('WANYUAN_T4_PLAY_VIA_API=1 的播放页包装仍使用每集原始 flag', async () => {
  const oldEnv = process.env.WANYUAN_T4_PLAY_VIA_API;
  process.env.WANYUAN_T4_PLAY_VIA_API = '1';
  try {
    const ranker = new LineRankCache({
      probe: async () => ({ ok: true, status: 200, ms: 10, bytes: 1, kind: 'page' })
    });
    const ctx = makeCtx(ranker);
    const detail = {
      id: 'api-1',
      title: '播放页包装',
      lines: [
        {
          name: '解析线路A',
          episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/play' }]
        },
        {
          name: '解析线路B',
          episodes: [{ name: '第1集', url: 'https://cdn.example.com/a/play2' }]
        }
      ]
    };

    const vod = await detailVod(ctx, detail, entry, 'http://127.0.0.1:7788', 'key', {
      lineRanker: ranker,
      sniff: async () => 'page'
    });

    const groups = splitPlayGroups(vod);
    assert.equal(groups.length, 1);
    const wrapped = groups[0].episodes[0].url;
    const url = new URL(wrapped, 'http://127.0.0.1:7788');
    assert.equal(url.pathname, '/t4/key');
    assert.equal(url.searchParams.get('flag'), '解析线路A');
  } finally {
    if (oldEnv === undefined) delete process.env.WANYUAN_T4_PLAY_VIA_API;
    else process.env.WANYUAN_T4_PLAY_VIA_API = oldEnv;
  }
});
