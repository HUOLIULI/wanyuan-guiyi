import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeJsonRule, jsonRuleProbePasses } from '../src/ai/fixer.js';
import { fillSearchTemplate } from '../src/core/text.js';

const BASE = {
  站名: '测试采集',
  主页url: 'https://example.com',
  数组: '<li>&&</li>',
  标题: 'title="&&"',
  链接: 'href="&&"',
  播放数组: '<a&&</a>',
  播放链接: 'href="&&"'
};

test('AI 规则补丁：保留原字段并吸收新字段', () => {
  const merged = mergeJsonRule(BASE, { 标题: 'data-title="&&"' });
  assert.equal(merged.站名, '测试采集');
  assert.equal(merged.数组, '<li>&&</li>');
  assert.equal(merged.标题, 'data-title="&&"');
});

test('AI 规则补丁：接受 rule/source 包装', () => {
  assert.equal(mergeJsonRule(BASE, { rule: { 副标题: 'note">&&<' } }).副标题, 'note">&&<');
  assert.equal(mergeJsonRule(BASE, { source: { 副标题: 'tag">&&<' } }).副标题, 'tag">&&<');
});

test('AI 规则验收：搜索失败必须真的搜出结果', () => {
  const before = { failing: ['search'] };
  assert.equal(jsonRuleProbePasses({ status: 'alive', count: 2, searchCount: 1 }, before), true);
  assert.equal(jsonRuleProbePasses({ status: 'alive', count: 2, searchCount: 0 }, before), false);
});

test('AI 规则验收：详情和播放必须真的恢复', () => {
  const before = { failing: ['detail', 'play'] };
  assert.equal(jsonRuleProbePasses({ status: 'alive', count: 2, detail: { lines: 1, playUrl: 'https://a/1.m3u8' } }, before), true);
  assert.equal(jsonRuleProbePasses({ status: 'alive', count: 2, detail: { lines: 0 } }, before), false);
  assert.equal(jsonRuleProbePasses({ status: 'alive', count: 2, detail: { lines: 1 } }, before), false);
  assert.equal(jsonRuleProbePasses({ status: 'empty', count: 0 }, before), false);
});


test('搜索模板：兼容 Legado 单花括号与双花括号', () => {
  assert.equal(fillSearchTemplate('https://a.com/search?q={key}', '斗罗'), 'https://a.com/search?q=%E6%96%97%E7%BD%97');
  assert.equal(fillSearchTemplate('https://a.com/s?wd={{key}}&p={page}', '斗罗'), 'https://a.com/s?wd=%E6%96%97%E7%BD%97&p=1');
  assert.equal(fillSearchTemplate('https://a.com/s?word={word}', '斗罗'), 'https://a.com/s?word=%E6%96%97%E7%BD%97');
});
