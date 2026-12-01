import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeText, estimateTokens, clipText, joinLines } from '../../src/core/text.js';

test('normalizeText：NFKC + 小写 + 折叠空白', () => {
  assert.equal(normalizeText('  Ｈｅｌｌｏ　 World  '), 'hello world');
  assert.equal(normalizeText('多行\n\n文本'), '多行 文本');
  assert.equal(normalizeText(null), '');
});

test('estimateTokens：CJK 按字、ASCII 按 4 字符、标点各算 1', () => {
  assert.equal(estimateTokens('你好'), 2);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('你好，世界'), 5);
  assert.equal(estimateTokens(''), 0);
});

test('estimateTokens 偏保守：中文长句按字累计', () => {
  const text = '我下周三要去成都出差';
  assert.equal(estimateTokens(text), text.length);
});

test('clipText：不超长时原样返回，超长补省略号', () => {
  assert.equal(clipText('abcdef', 10), 'abcdef');
  assert.equal(clipText('abcdef', 4), 'abc…');
  assert.equal(clipText('abcdef', 1), 'a');
});

test('joinLines：去掉空行与行尾空白', () => {
  assert.equal(joinLines(['a  ', '', '  ', 'b']), 'a\nb');
  assert.equal(joinLines([]), '');
});
