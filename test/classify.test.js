import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClassifyMessages, canAutoClassify, classifySources, parseClassifyReply } from '../src/ai/classify.js';

test('AI 分类：只改未手改、非成人、模型有把握的源', async () => {
  const entries = [
    { id: 'a', name: '听书站', engine: 'legado', mediaType: 'audio', group: 'audio' },
    { id: 'b', name: '手改过的站', engine: 'legado', mediaType: 'audio', group: 'book', groupSource: 'manual' },
    { id: 'c', name: '成人站', engine: 'legado', mediaType: 'video', group: 'adult', channel: 'adult' }
  ];
  const chat = async (messages) => {
    const text = messages[1].content;
    assert.match(text, /听书站/);
    return {
      items: [
        { id: 'a', category: 'comic', confidence: 0.91, reason: '首屏是漫画图' },
        { id: 'b', category: 'comic', confidence: 0.99, reason: '不该被问' },
        { id: 'c', category: 'film', confidence: 0.99, reason: '不该被问' }
      ]
    };
  };
  const r = await classifySources({
    entries,
    settings: { enabled: true, model: 'fake' },
    chat
  });
  assert.equal(r.checked, 1);
  assert.equal(r.applied, 1);
  assert.equal(r.skipped, 2);
  assert.equal(entries[0].group, 'comic');
  assert.equal(entries[0].groupSource, 'ai');
  assert.equal(entries[0].aiClass.confidence, 0.91);
  assert.equal(entries[1].group, 'book');
  assert.equal(entries[2].group, 'adult');
});

test('AI 分类：置信度低不落库，dryRun 只出结论', async () => {
  const entries = [{ id: 'a', name: '模糊站', engine: 'legado', mediaType: 'novel', group: 'book' }];
  const chat = async () => ({ items: [{ id: 'a', category: 'comic', confidence: 0.4, reason: '看不清' }] });
  const r = await classifySources({
    entries,
    settings: { enabled: true, model: 'fake' },
    chat,
    dryRun: true
  });
  assert.equal(r.applied, 0);
  assert.equal(r.pending, 1);
  assert.equal(r.pendingRows[0].to, 'comic');
  assert.equal(r.pendingRows[0].confidence, 0.4);
  assert.equal(entries[0].group, 'book');
});

test('分类容错：接受顶层数组，拒绝字典外分类', () => {
  assert.deepEqual(parseClassifyReply([
    { id: 'a', category: 'comic', confidence: '0.8', reason: 'x' },
    { id: 'b', category: '玄幻', confidence: 0.9 }
  ]), [{ id: 'a', category: 'comic', confidence: 0.8, reason: 'x' }]);
});

test('分类保护：旧数据里非默认分类视为手改', () => {
  assert.equal(canAutoClassify({ mediaType: 'novel', group: 'comic' }), false);
  assert.equal(canAutoClassify({ mediaType: 'novel', group: 'book' }), true);
  assert.equal(canAutoClassify({ mediaType: 'novel', group: 'book', groupSource: 'manual' }), false);
  assert.equal(canAutoClassify({ mediaType: 'novel', group: 'book', groupSource: 'manual' }, { force: true }), true);
});

test('分类提示词：带允许分类和首屏样本', () => {
  const msgs = buildClassifyMessages([
    { id: 'a', name: '某站', mediaType: 'audio', current: 'audio', classes: ['玄幻'], titles: ['斗破苍穹'] }
  ]);
  assert.match(msgs[0].content, /book\|comic\|audio\|film\|web\|music/);
  assert.match(msgs[1].content, /斗破苍穹/);
});

test('未接大模型：本地规则仍能分类，并标明来源', async () => {
  const entries = [
    { id: 'a', name: '某某漫画网', engine: 'legado', mediaType: 'novel', group: 'book' },
    { id: 'b', name: '某某听书', engine: 'legado', mediaType: 'novel', group: 'book' },
    { id: 'c', name: '手改站', engine: 'legado', mediaType: 'novel', group: 'book', groupSource: 'manual' }
  ];
  const r = await classifySources({ entries, config: { ai: {} } });
  assert.equal(r.enabled, true);
  assert.equal(r.local, true);
  assert.equal(r.model, '本地规则');
  assert.equal(r.applied, 2);
  assert.equal(entries[0].group, 'comic');
  assert.equal(entries[1].group, 'audio');
  assert.equal(entries[2].group, 'book');
  assert.equal(entries[0].aiClass.model, '本地规则');
});

test('本地规则：只靠媒体类型兜底时置信度低但仍可判书', async () => {
  const entries = [{ id: 'a', name: '无名站', engine: 'legado', mediaType: 'novel', group: 'book' }];
  const r = await classifySources({ entries, config: { ai: {} }, force: true, dryRun: true });
  assert.equal(r.enabled, true);
  assert.equal(r.rows[0].to, 'book');
  assert.equal(r.applied, 0);
});
