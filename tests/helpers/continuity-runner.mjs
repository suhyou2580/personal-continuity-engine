/**
 * 连续性用例运行器（DECISIONS.md §7.2，Adapter 级、零 LLM）。
 *
 * 每条用例只是"数据"：初始记忆 + 操作序列 + 当前消息 + 断言。
 * 运行器负责把它们变成 fake adapter 上的真实状态，再走一遍
 * onPreStep（L0 → 检索 → 组装 → 注入），最后按断言逐条核对。
 */

import assert from 'node:assert/strict';

import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { createIdentity, createMemoryStore, defaultSynthesizer } from '../../src/core/identity.js';
import { createPceCore } from '../../src/core/pipeline.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';

export const CASE_SCOPE = 'qq:user:cases';
const NOW = () => new Date('2026-12-02T00:00:00.000Z');

const userMessage = (text) => ({
  id: 'case-message',
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user' },
});

export async function runCase(testCase) {
  const adapter = createFakeAdapter({ now: NOW });
  const refs = new Map();

  const write = (spec) => {
    const result = adapter.write({
      type: spec.type,
      canonicalText: spec.text,
      sourceType: spec.source ?? 'user_explicit',
      validUntil: spec.validUntil ?? null,
    }, { scope: CASE_SCOPE });
    refs.set(spec.ref, result.nodeId);
    return result;
  };

  for (const spec of testCase.memories ?? []) write(spec);
  for (const op of testCase.ops ?? []) {
    if (op.op === 'write') {
      write(op.memory);
      continue;
    }
    if (op.op === 'correct') {
      const nodeId = refs.get(op.ref);
      const result = adapter.correct({ scope: CASE_SCOPE, nodeId, text: op.text });
      // 纠正后 ref 指向新版本；旧版本仍在库中但已是 superseded。
      refs.set(op.ref, result.nodeId);
      continue;
    }
    if (op.op === 'forget') {
      adapter.forget({ scope: CASE_SCOPE, nodeId: refs.get(op.ref) });
      refs.delete(op.ref);
      continue;
    }
    throw new Error(`未知操作：${op.op}`);
  }

  const identity = createIdentity({
    adapter,
    store: createMemoryStore(),
    now: NOW,
    synthesizer: defaultSynthesizer,
  });
  const core = createPceCore({
    adapter,
    queue: createCaptureQueue({ store: createMemoryQueueStore(), now: NOW }),
    now: NOW,
    config: { scope: CASE_SCOPE, presets: ['qq-chat-v2'] },
    l0Provider: async ({ scope }) => {
      const decision = await identity.decide(scope);
      return decision.action === 'inject' ? { text: decision.l0.text } : null;
    },
  });

  const result = await core.onPreStep({
    sessionId: 'case-session',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage(testCase.message)],
  });

  return { result, refs, adapter, identity };
}

export function assertCase(testCase, { result, refs }) {
  const expect = testCase.expect ?? {};

  // 负例："无关问题不注入任何记忆" —— L0（身份摘要）每轮都在，不算记忆。
  if (expect.memories === false) {
    assert.equal((result.ids ?? []).length, 0, `${testCase.id}：不该召回任何记忆（实际 ${(result.ids ?? []).length} 条）`);
    if (result.text) {
      const memoryLines = String(result.text)
        .split('\n')
        .filter((line) => line.trim().startsWith('- ') && !line.includes('[identity]'));
      assert.deepEqual(memoryLines, [], `${testCase.id}：注入里不该有记忆行`);
    }
    return;
  }

  if (expect.injection === false) {
    assert.equal(result.action, 'skip', `${testCase.id}：不该注入（实际 ${result.action}/${result.reason}）`);
    return;
  }

  assert.equal(result.action, 'inject', `${testCase.id}：应该注入（实际 ${result.action}/${result.reason}）`);

  const ids = new Set(result.ids ?? []);
  for (const ref of expect.refs ?? []) {
    const nodeId = refs.get(ref);
    assert.ok(nodeId, `${testCase.id}：用例引用了不存在的 ref ${ref}`);
    assert.ok(ids.has(nodeId), `${testCase.id}：应召回 ${ref}（${nodeId}）`);
  }

  for (const phrase of expect.forbidMemories ?? []) {
    assert.ok(!result.text.includes(phrase), `${testCase.id}：注入里不该出现「${phrase}」`);
  }

  if (expect.l0 === true) {
    assert.match(result.text, /\[identity\]/, `${testCase.id}：应包含 L0`);
  }
  if (expect.l0 === false) {
    assert.ok(!result.text.includes('[identity]'), `${testCase.id}：不该包含 L0`);
  }
  if (Number.isFinite(expect.maxTokens)) {
    assert.ok(result.tokens <= expect.maxTokens, `${testCase.id}：token ${result.tokens} 超上限 ${expect.maxTokens}`);
  }
}
