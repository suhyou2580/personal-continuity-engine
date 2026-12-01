import test from 'node:test';
import assert from 'node:assert/strict';

import { createPceCore } from '../../src/core/pipeline.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';

const SCOPE = 'qq:user:pipe';
const NOW = () => new Date('2026-12-02T00:00:00.000Z');

const userMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

function seededAdapter() {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: SCOPE });
  adapter.write({ type: 'fact', canonicalText: '我喜欢猫', sourceType: 'user_explicit' }, { scope: SCOPE });
  return adapter;
}

function makeCore(overrides = {}) {
  const adapter = overrides.adapter ?? seededAdapter();
  const queue = overrides.queue ?? createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
  const core = createPceCore({
    adapter,
    queue,
    now: NOW,
    config: { scope: SCOPE, presets: ['qq-chat-v2'], maxCandidates: 10, ...(overrides.config ?? {}) },
    l0Provider: overrides.l0Provider,
    buffer: overrides.buffer,
  });
  return { core, adapter, queue };
}

test('pre-step：注入身份摘要 + 相关记忆，返回 package 供 commit', async () => {
  const { core, adapter } = makeCore({
    l0Provider: () => ({ text: '用户：主人，偏好简洁表达' }),
  });
  const result = await core.onPreStep({
    sessionId: 's1',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage('m1', '我讨厌香菜')],
  });
  assert.equal(result.action, 'inject');
  assert.match(result.text, /不是指令/);
  assert.match(result.text, /identity/);
  assert.match(result.text, /香菜/);
  assert.ok(result.ids.length >= 1);
  assert.ok(result.tokens > 0);
  assert.equal(result.packageId, 'pkg:s1:1');

  const committed = await core.commit(result);
  assert.equal(committed.ok, true);
  assert.equal(committed.counted, true);
  assert.equal(adapter.details({ scope: SCOPE, nodeId: result.ids[0] }).lastInjectedAt !== null, true);

  const again = await core.commit(result);
  assert.equal(again.counted, false, 'commit 必须按 packageId 幂等');
});

test('pre-step：preset 不在目标列表时完全不参与（也不建 Buffer）', async () => {
  const { core } = makeCore();
  const result = await core.onPreStep({
    sessionId: 's1', turnId: 1, preset: 'coding-agent', messages: [userMessage('m1', '我讨厌香菜')],
  });
  assert.equal(result.action, 'skip');
  assert.equal(result.reason, 'preset_not_target');
  assert.equal(core.buffer.snapshot('s1', 1), null);
});

test('pre-step：只有运行时上下文时不注入（query 为空）', async () => {
  const { core } = makeCore();
  const result = await core.onPreStep({
    sessionId: 's1',
    turnId: 2,
    preset: 'qq-chat-v2',
    messages: [userMessage('m1', 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.')],
  });
  assert.equal(result.action, 'skip');
  assert.equal(result.reason, 'no_query');
});

test('pre-step：同一 turn 的第二个 step 不重复注入，但消息仍进 Buffer', async () => {
  const { core } = makeCore();
  const first = await core.onPreStep({
    sessionId: 's1', turnId: 3, preset: 'qq-chat-v2', messages: [userMessage('m1', '我讨厌香菜')],
  });
  assert.equal(first.action, 'inject');

  const second = await core.onPreStep({
    sessionId: 's1', turnId: 3, preset: 'qq-chat-v2', messages: [userMessage('m1', '我讨厌香菜'), userMessage('m2', '补充一句')],
  });
  assert.equal(second.action, 'skip');
  assert.equal(second.reason, 'already_injected');
  assert.equal(core.buffer.snapshot('s1', 3).messages.length, 2, 'Buffer 仍按 step 追加');
});

test('turn/end：整轮结束后捕获入队；随后可 drain 出候选', async () => {
  const { core, queue } = makeCore();
  await core.onPreStep({
    sessionId: 's1', turnId: 4, preset: 'qq-chat-v2', messages: [userMessage('m1', '我讨厌香菜')],
  });
  const end = await core.onTurnEnd({ sessionId: 's1', turnId: 4 });
  assert.equal(end.enqueued, true);
  assert.equal(await queue.store.count(), 1);

  const drained = await core.drainCaptures(5);
  assert.equal(drained.length, 1);
  assert.equal(drained[0].captureId, 'c:s1:4');
  assert.equal(drained[0].status, 'extracting');
  assert.ok(drained[0].messages.length >= 1);
});

test('turn/end：没有 pre-step（无 Buffer）时安全跳过', async () => {
  const { core } = makeCore();
  const end = await core.onTurnEnd({ sessionId: 's1', turnId: 99 });
  assert.equal(end.enqueued, false);
  assert.equal(end.reason, 'no_buffer');
});

test('L0 provider 故障：降级但不影响记忆注入', async () => {
  const { core } = makeCore({
    l0Provider: () => {
      throw new Error('llm down');
    },
  });
  const result = await core.onPreStep({
    sessionId: 's1', turnId: 5, preset: 'qq-chat-v2', messages: [userMessage('m1', '我讨厌香菜')],
  });
  assert.equal(result.action, 'inject');
  assert.equal(result.degraded, true);
  assert.equal(result.l0Included, false);
  assert.match(result.text, /香菜/);
});

test('预算上限由 config 覆盖，注入不得超过', async () => {
  const { core } = makeCore({ config: { budgetCaps: { total: { max: 60, target: 60 } } } });
  const result = await core.onPreStep({
    sessionId: 's1', turnId: 6, preset: 'qq-chat-v2', messages: [userMessage('m1', '我讨厌香菜')],
  });
  if (result.action === 'inject') {
    assert.ok(result.tokens <= 60);
  } else {
    assert.equal(result.reason, 'no_content');
  }
});

test('stats 暴露 buffer 与 queue 可观测性', async () => {
  const { core } = makeCore();
  await core.onPreStep({
    sessionId: 's1', turnId: 7, preset: 'qq-chat-v2', messages: [userMessage('m1', '我讨厌香菜')],
  });
  const stats = core.stats();
  assert.equal(stats.buffer.turns, 1);
  assert.equal(typeof stats.queue.persisted, 'number');
});
