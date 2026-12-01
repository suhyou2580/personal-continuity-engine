import test from 'node:test';
import assert from 'node:assert/strict';

import { computeMetrics, renderMarkdown } from '../../scripts/eval-lib.mjs';

const cases = [
  { id: 'a', category: 'identity', expect: { refs: ['r1'], l0: true } },
  { id: 'b', category: 'negative', expect: { memories: false } },
  { id: 'c', category: 'decision', expect: { refs: ['r2'] } },
];

function outcome(id, overrides = {}) {
  return {
    id,
    category: 'identity',
    action: 'inject',
    ids: [],
    text: '',
    tokens: 0,
    expectedRefs: [],
    forbiddenHit: false,
    l0: false,
    ...overrides,
  };
}

test('computeMetrics：正例命中、负例不误注入、L0 只统计"要求 L0"的用例', () => {
  const metrics = computeMetrics(cases, [
    outcome('a', { ids: ['M1'], expectedRefs: ['M1'], tokens: 10, l0: true }),
    outcome('b', { ids: [], tokens: 5, l0: true }),
    outcome('c', { ids: ['M2'], expectedRefs: ['M9'], tokens: 20, l0: false }),
  ]);

  assert.equal(metrics.total, 3);
  assert.equal(metrics.positive, 2);
  assert.equal(metrics.negative, 1);
  // 只有 a 的期望 ref 命中；c 的 ref 不匹配
  assert.equal(metrics.retrieval_hit, 1);
  assert.equal(metrics.retrieval_hit_rate, 50);
  // a、b 正确；c 注入了但没命中期望 ref
  assert.equal(metrics.injection_ok, 2);
  assert.equal(metrics.injection_ok_rate, 66.7);
  assert.equal(metrics.false_positive, 0);
  // L0 只应统计 a（expect.l0 === true），b 的 l0=true 不算
  assert.equal(metrics.l0_expected, 1);
  assert.equal(metrics.l0_ok, 1);
  assert.equal(metrics.avg_tokens, 11.7);
  assert.equal(metrics.max_tokens, 20);
  assert.equal(metrics.categories.identity.retrieval_hit_rate, 100);
  assert.equal(metrics.categories.negative.retrieval_hit_rate, null, '负例没有召回率（显示 —）');
});

test('computeMetrics：负例召回记忆记为误注入；禁用内容泄漏单独计数', () => {
  const metrics = computeMetrics(cases, [
    outcome('a', { ids: ['M1'], expectedRefs: ['M1'], forbiddenHit: true }),
    outcome('b', { ids: ['M_should_not'], tokens: 3 }), // 负例却召回了记忆
    outcome('c', { ids: [], expectedRefs: ['M9'] }),
  ]);
  assert.equal(metrics.false_positive, 1);
  assert.equal(metrics.forbidden_violations, 1);
});

test('computeMetrics：缺结果直接报错（不允许静默算成 0）', () => {
  assert.throws(() => computeMetrics(cases, [outcome('a')]), /缺少用例结果/);
});

test('renderMarkdown：包含指标表与分类表，负例召回率显示 —', () => {
  const markdown = renderMarkdown(computeMetrics(cases, [
    outcome('a', { ids: ['M1'], expectedRefs: ['M1'], l0: true }),
    outcome('b', { ids: [] }),
    outcome('c', { ids: ['M2'], expectedRefs: ['M9'] }),
  ]), { engine: 'test-engine', synthesizer: 'deterministic' });
  assert.match(markdown, /# PCE 级评测结果/);
  assert.match(markdown, /negative \| 1 \| 0\/1 \| —/);
  assert.match(markdown, /test-engine/);
});
