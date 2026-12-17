import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { parseDataState, isLoginWallText } from '../src/adapters/legado/index.js';
import { RuleEngine } from '../src/adapters/legado/engine.js';
import { closeJsWorker } from '../src/adapters/legado/jsbridge.js';

after(() => closeJsWorker());

test('data:;base64 状态地址可解出书籍/章节参数', () => {
  const state = { book_id: 'abc', sources: '番茄', tab: '小说', url: '' };
  const payload = Buffer.from(JSON.stringify(state)).toString('base64');
  const hit = parseDataState(`data:;base64,${payload},{"type":"qingtian"}`);
  assert.deepEqual(hit.state, state);
  assert.equal(hit.payload, payload);
  assert.equal(parseDataState('https://a.com/book/1'), null);
});

test('{{$.field}} 按 JSONPath 取值，不再当 JS 执行', async () => {
  const engine = new RuleEngine({ source: {} });
  const item = { type: 'json', value: { status: '连载中', tags: '游戏,体育' } };
  assert.equal(await engine.getString('{{$.status}}', item, 'https://a.com'), '连载中');
  assert.equal(await engine.getString('{{$.tags}}', item, 'https://a.com'), '游戏,体育');
});

test('</js> 后的 JSONPath 保留列表，不被压成一条', async () => {
  const engine = new RuleEngine({ source: {} });
  const code = '<js>JSON.stringify({data:[{title:"第1章"},{title:"第2章"}]})</js>$.data';
  const refs = await engine.getElements(code, '', 'https://a.com');
  assert.equal(refs.length, 2);
  assert.equal(await engine.getString('$.title', refs[1], 'https://a.com'), '第2章');
});

test('java.hexDecodeToString 对 base64 payload 回退解码', async () => {
  const engine = new RuleEngine({ source: {} });
  const payload = Buffer.from('{"ok":true}').toString('base64');
  assert.equal(
    await engine.getString(`@js:java.hexDecodeToString(${JSON.stringify(payload)})`, '', 'https://a.com'),
    '{"ok":true}'
  );
});

test('登录墙文案不会被当成正文成功', () => {
  assert.equal(isLoginWallText('您今日免登录访问次数已达上限(3次)！继续阅读请登录后刷新页面。'), true);
  assert.equal(isLoginWallText('登录信息已失效，请重新登录！'), true);
  assert.equal(isLoginWallText('第1章 落穗\n1988年11月，白水坳连下了三天冻雨。'), false);
});
