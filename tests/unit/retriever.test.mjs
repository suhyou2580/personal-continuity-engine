import test from 'node:test';
import assert from 'node:assert/strict';

import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { retrieveCandidates, normalizeCandidate, RETRIEVER_DEFAULTS } from '../../src/core/retriever.js';

const scope = 'qq:user:a';

function seeded() {
  const memory = createFakeAdapter({ now: () => new Date('2026-12-02T00:00:00.000Z') });
  memory.write({ type: 'fact', canonicalText: '我讨厌香菜', sourceType: 'user_explicit', sourceRefs: ['qq:msg:1'] }, { scope });
  memory.write({ type: 'fact', canonicalText: '我喜欢猫', sourceType: 'user_explicit' }, { scope });
  memory.write({ type: 'plan', canonicalText: '我打算下周三去成都', sourceType: 'user_inferred' }, { scope });
  return memory;
}

test('候选归一化：字段稳定、预览截断', () => {
  const candidate = normalizeCandidate({
    nodeId: 'M_1', type: 'fact', state: 'active', text: 'x'.repeat(500),
    sourceType: 'user_explicit', createdAt: '2026-12-01T00:00:00.000Z', relevance: 0.5,
  }, { previewChars: 20 });
  assert.equal(candidate.nodeId, 'M_1');
  assert.equal(candidate.preview.length, 20);
  assert.equal(candidate.sourceType, 'user_explicit');
  assert.deepEqual(candidate.sourceRefs, []);
});

test('检索：只返回本 scope 的相关候选，按相关度排序', async () => {
  const memory = seeded();
  const result = await retrieveCandidates(memory, { scope, query: '香菜' });
  assert.equal(result.degraded, false);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].nodeId, 'M_0001');
  assert.equal(result.meta.returned, 1);
  assert.ok(result.candidates[0].relevance > 0);
});

test('检索：无关查询返回空，不报错', async () => {
  const memory = seeded();
  const result = await retrieveCandidates(memory, { scope, query: '量子力学' });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.degraded, false);
});

test('检索：后端异常时降级为空，绝不抛给宿主', async () => {
  const broken = {
    async search() {
      throw new Error('backend down');
    },
  };
  const result = await retrieveCandidates(broken, { scope, query: '香菜' });
  assert.equal(result.degraded, true);
  assert.deepEqual(result.candidates, []);
  assert.equal(result.error.code, 'backend_unavailable');
});

test('检索不做注入标记：search 之后 lastInjectedAt 仍为空', async () => {
  const memory = seeded();
  await retrieveCandidates(memory, { scope, query: '香菜' });
  const node = memory.details({ scope, nodeId: 'M_0001' });
  assert.equal(node.lastInjectedAt, null);
});

test('minRelevance 过滤弱候选', async () => {
  const memory = seeded();
  const all = await retrieveCandidates(memory, { scope, query: '香菜' });
  const filtered = await retrieveCandidates(memory, { scope, query: '香菜', minRelevance: 1.1 });
  assert.ok(all.candidates.length >= filtered.candidates.length);
  assert.equal(filtered.candidates.length, 0);
});

test('默认参数与契约一致（limit 20）', () => {
  assert.equal(RETRIEVER_DEFAULTS.limit, 20);
  assert.equal(RETRIEVER_DEFAULTS.includeHistorical, false);
});
