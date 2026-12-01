import test from 'node:test';
import assert from 'node:assert/strict';

import { createLlmSynthesizer } from '../../src/adapters/llm-synthesizer.js';
import { createIdentity, createMemoryStore } from '../../src/core/identity.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';

const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const SCOPE = 'qq:user:llm';
const facts = [
  { nodeId: 'M_0001', type: 'fact', text: '我叫小鲸鱼' },
  { nodeId: 'M_0002', type: 'preference', text: '我讨厌香菜' },
];

/** 假 llm：stream 返回 async iterable，可配置 deltas / finish。 */
function fakeLlm({ deltas = ['小鲸鱼', '，讨厌香菜'], finish = { kind: 'stop' }, capture } = {}) {
  return {
    stream(options) {
      if (capture) capture.push(options);
      return (async function* gen() {
        for (const text of deltas) yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: finish };
      })();
    },
  };
}

test('LLM 合成：拼出摘要，referencedIds 只取真实输入', async () => {
  const calls = [];
  const synthesizer = createLlmSynthesizer({
    llm: fakeLlm({ deltas: ['小鲸鱼。', '讨厌香菜。'], capture: calls }),
    provider: 'deepseek',
    model: 'deepseek-chat',
    maxChars: 100,
  });
  const result = await synthesizer({ scope: SCOPE, facts });
  assert.equal(result.summary, '小鲸鱼。讨厌香菜。');
  assert.deepEqual(result.referencedIds, ['M_0001', 'M_0002']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].provider, 'deepseek');
  assert.equal(calls[0].model, 'deepseek-chat');
  assert.match(calls[0].system, /禁止/);
  assert.match(calls[0].messages[0].content[0].text, /\[fact\]/);
});

test('LLM 合成：把 Markdown 代码块和多余空白清掉，并截断到上限', async () => {
  const synthesizer = createLlmSynthesizer({
    llm: fakeLlm({ deltas: ['```', '很多内容'.repeat(50), '```'] }),
    provider: 'p', model: 'm', maxChars: 20,
  });
  const result = await synthesizer({ scope: SCOPE, facts });
  assert.equal(result.summary.length, 20);
  assert.ok(!result.summary.includes('```'));
});

test('LLM 合成：空结果直接抛错（由 identity 降级为不注入）', async () => {
  const synthesizer = createLlmSynthesizer({ llm: fakeLlm({ deltas: [] }), provider: 'p', model: 'm' });
  await assert.rejects(() => synthesizer({ scope: SCOPE, facts }), /为空/);
});

test('LLM 合成：finish=error 必须抛错，不能把半截内容当摘要', async () => {
  const synthesizer = createLlmSynthesizer({
    llm: fakeLlm({ deltas: ['半截'], finish: { kind: 'error', failure: { message: '额度不足' } } }),
    provider: 'p', model: 'm',
  });
  await assert.rejects(() => synthesizer({ scope: SCOPE, facts }), /额度不足/);
});

test('LLM 合成：没有事实时不调用模型，直接返回空摘要', async () => {
  const calls = [];
  const synthesizer = createLlmSynthesizer({ llm: fakeLlm({ capture: calls }), provider: 'p', model: 'm' });
  const result = await synthesizer({ scope: SCOPE, facts: [] });
  assert.equal(result.summary, '');
  assert.equal(calls.length, 0, '没有事实就不该花一次模型调用');
});

test('LLM 合成：事实过多时按上限截断（控制输入成本）', async () => {
  const many = Array.from({ length: 40 }, (_, index) => ({ nodeId: `M_${index}`, type: 'fact', text: `事实${index}` }));
  const calls = [];
  const synthesizer = createLlmSynthesizer({
    llm: fakeLlm({ capture: calls }), provider: 'p', model: 'm', maxChars: 50,
  });
  await synthesizer({ scope: SCOPE, facts: many });
  const userText = calls[0].messages[0].content[0].text;
  assert.equal(userText.split('\n').length - 1, 20, '默认只喂前 20 条事实');
});

test('构造校验：缺 llm / provider / model 直接报错', () => {
  assert.throws(() => createLlmSynthesizer({ provider: 'p', model: 'm' }));
  assert.throws(() => createLlmSynthesizer({ llm: fakeLlm(), model: 'm' }));
  assert.throws(() => createLlmSynthesizer({ llm: fakeLlm(), provider: 'p' }));
});

test('identity 集成：LLM 合成器产出的 L0 能正常注入', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: SCOPE });
  const identity = createIdentity({
    adapter,
    store: createMemoryStore(),
    now: NOW,
    synthesizer: createLlmSynthesizer({
      llm: fakeLlm({ deltas: ['这是模型写的身份摘要'] }),
      provider: 'p', model: 'm',
    }),
  });
  const decision = await identity.decide(SCOPE);
  assert.equal(decision.action, 'inject');
  assert.equal(decision.l0.text, '这是模型写的身份摘要');
});

test('identity 集成：LLM 失败 → 不注入，且不回退旧摘要', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: SCOPE });
  const identity = createIdentity({
    adapter,
    store: createMemoryStore(),
    now: NOW,
    timeoutMs: 200,
    synthesizer: async () => {
      throw new Error('provider down');
    },
  });
  const decision = await identity.decide(SCOPE);
  assert.equal(decision.action, 'none');
  assert.equal(decision.l0, null);
});
