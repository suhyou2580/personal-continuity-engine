import test from 'node:test';
import assert from 'node:assert/strict';

import { createIdentity, createMemoryStore, defaultSynthesizer, L0_STATUS } from '../../src/core/identity.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { createPceCore } from '../../src/core/pipeline.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';

const SCOPE = 'qq:user:l0';
const NOW = () => new Date('2026-12-02T00:00:00.000Z');

function seeded() {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼', sourceType: 'user_explicit' }, { scope: SCOPE });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: SCOPE });
  return adapter;
}

function makeIdentity(adapter, overrides = {}) {
  const calls = { count: 0 };
  const identity = createIdentity({
    adapter,
    store: createMemoryStore(),
    now: NOW,
    synthesizer: (input) => {
      calls.count += 1;
      return defaultSynthesizer(input);
    },
    ...overrides,
  });
  return { identity, calls };
}

test('首次 decide：合成 L0 并注入，记录 referencedIds', async () => {
  const adapter = seeded();
  const { identity, calls } = makeIdentity(adapter);
  const result = await identity.decide(SCOPE);
  assert.equal(result.action, 'inject');
  assert.equal(result.reason, 'rebuilt');
  assert.match(result.l0.text, /小鲸鱼/);
  assert.match(result.l0.text, /香菜/);
  assert.equal(result.l0.referencedIds.length, 2);
  assert.equal(calls.count, 1);
  assert.equal(identity.peek(SCOPE).status, L0_STATUS.VALID);
});

test('版本一致时直接用缓存，不重复合成', async () => {
  const adapter = seeded();
  const { identity, calls } = makeIdentity(adapter);
  await identity.decide(SCOPE);
  const second = await identity.decide(SCOPE);
  assert.equal(second.action, 'inject');
  assert.equal(second.reason, 'valid');
  assert.equal(calls.count, 1, '缓存命中不得重新合成');
  assert.equal(identity.counters.hits, 1);
});

test('sourceVersion 变化（新增事实）：先返回 stale 旧值，后台重算后变新', async () => {
  const adapter = seeded();
  const { identity, calls } = makeIdentity(adapter);
  await identity.decide(SCOPE);

  adapter.write({ type: 'fact', canonicalText: '我住在成都', sourceType: 'user_explicit' }, { scope: SCOPE });
  const stale = await identity.decide(SCOPE);
  assert.equal(stale.action, 'inject');
  assert.equal(stale.reason, 'stale');
  assert.equal(stale.stale, true);
  assert.ok(!stale.l0.text.includes('成都'), '旧值允许短暂使用');

  await new Promise((resolve) => setTimeout(resolve, 10));
  const fresh = await identity.decide(SCOPE);
  assert.match(fresh.l0.text, /成都/);
  assert.equal(calls.count, 2);
});

test('deletionEpoch 变化（删除）：立即重建，旧内容不得再出现', async () => {
  const adapter = seeded();
  const { identity } = makeIdentity(adapter);
  await identity.decide(SCOPE);
  const target = adapter._dump(SCOPE).find((node) => node.text.includes('香菜'));

  adapter.forget({ scope: SCOPE, nodeId: target.nodeId });
  const result = await identity.decide(SCOPE);
  assert.equal(result.action, 'inject');
  assert.ok(!result.l0.text.includes('香菜'), '被删内容不得留在 L0');
  assert.match(result.l0.text, /小鲸鱼/);
});

test('删除唯一事实后：L0 为空 → 不注入（不是"注入空摘要"）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const only = adapter.write({ type: 'fact', canonicalText: '我讨厌香菜' }, { scope: SCOPE });
  const { identity } = makeIdentity(adapter);
  await identity.decide(SCOPE);
  adapter.forget({ scope: SCOPE, nodeId: only.nodeId });
  const result = await identity.decide(SCOPE);
  assert.equal(result.action, 'none');
  assert.equal(result.reason, 'empty');
  assert.equal(result.l0.text, '');
});

test('合成超时：不注入，且不回退旧摘要', async () => {
  const adapter = seeded();
  const { identity } = makeIdentity(adapter, { timeoutMs: 20 });
  await identity.decide(SCOPE); // 先建立缓存

  adapter.forget({ scope: SCOPE, nodeId: adapter._dump(SCOPE)[0].nodeId }); // 触发 deletionEpoch
  const slow = createIdentity({
    adapter,
    store: identity.store,
    now: NOW,
    timeoutMs: 20,
    synthesizer: () => new Promise(() => {}), // 永不 resolve
  });
  const result = await slow.decide(SCOPE);
  assert.equal(result.action, 'none');
  assert.equal(result.l0, null, '超时不得回退旧摘要');
  assert.equal(slow.counters.timeout, 1);
});

test('写前复检：合成期间 deletionEpoch 变了 → 丢弃结果（旧快照不覆盖）', async () => {
  const adapter = seeded();
  const target = adapter._dump(SCOPE)[0].nodeId;
  const identity = createIdentity({
    adapter,
    store: createMemoryStore(),
    now: NOW,
    synthesizer: (input) => {
      // 模拟"合成期间用户删了一条"
      adapter.forget({ scope: SCOPE, nodeId: target });
      return defaultSynthesizer(input);
    },
  });
  const result = await identity.decide(SCOPE);
  assert.equal(result.action, 'none');
  assert.equal(identity.counters.discarded, 1);
  assert.equal(identity.peek(SCOPE)?.status ?? L0_STATUS.DISABLED, L0_STATUS.DISABLED);
});

test('single-flight：并发 decide 只合成一次', async () => {
  const adapter = seeded();
  let count = 0;
  const identity = createIdentity({
    adapter,
    store: createMemoryStore(),
    now: NOW,
    synthesizer: async (input) => {
      count += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return defaultSynthesizer(input);
    },
  });
  const [first, second] = await Promise.all([identity.decide(SCOPE), identity.decide(SCOPE)]);
  assert.equal(count, 1, '同 scope 并发只允许一次合成');
  assert.equal(first.action, 'inject');
  assert.equal(second.action, 'inject');
});

test('valid_until 非空的时效性条目不进入 L0', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: SCOPE });
  adapter.write({ type: 'plan', canonicalText: '我下周去成都', validUntil: '2026-12-10T00:00:00.000Z' }, { scope: SCOPE });
  const { identity } = makeIdentity(adapter);
  const result = await identity.decide(SCOPE);
  assert.match(result.l0.text, /小鲸鱼/);
  assert.ok(!result.l0.text.includes('成都'), '时效性条目一律不进 L0');
});

test('L0 类型过滤：event/task 不进身份摘要；只有噪声时 L0 为空（不注入）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'event', canonicalText: '看了一个 gif 文件' }, { scope: SCOPE });
  adapter.write({ type: 'task', canonicalText: '要交房租' }, { scope: SCOPE });
  const { identity } = makeIdentity(adapter);
  const result = await identity.decide(SCOPE);
  assert.equal(result.action, 'none', '只有 event/task 时不该编出身份摘要');
  assert.equal(result.l0.text, '');
});

test('L0 类型过滤：混合事实时只保留 preference/fact/commitment，且输出无列表符号', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'event', canonicalText: '看了一个 gif 文件' }, { scope: SCOPE });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: SCOPE });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜' }, { scope: SCOPE });
  adapter.write({ type: 'commitment', canonicalText: '我答应每天写日记' }, { scope: SCOPE });
  const { identity } = makeIdentity(adapter);
  const result = await identity.decide(SCOPE);
  assert.equal(result.action, 'inject');
  assert.match(result.l0.text, /小鲸鱼/);
  assert.match(result.l0.text, /香菜/);
  assert.match(result.l0.text, /日记/);
  assert.ok(!result.l0.text.includes('gif'), 'event 不得进 L0');
  assert.ok(!result.l0.text.includes('要交房租'), 'task 不得进 L0');
  assert.ok(!result.l0.text.includes('[preference]'), '输出不应带类型标签');
  assert.ok(!result.l0.text.startsWith('- '), '输出不应带列表符号（由注入行统一加）');
  assert.equal(result.l0.referencedIds.length, 3);
});

test('接进 pipeline：L0 与检索记忆一起出现在注入文本里', async () => {
  const adapter = seeded();
  const { identity } = makeIdentity(adapter);
  const core = createPceCore({
    adapter,
    queue: createCaptureQueue({ store: createMemoryQueueStore(), now: NOW }),
    now: NOW,
    config: { scope: SCOPE, presets: ['qq-chat-v2'] },
    l0Provider: async ({ scope }) => {
      const result = await identity.decide(scope);
      return result.action === 'inject' ? { text: result.l0.text } : null;
    },
  });
  const injected = await core.onPreStep({
    sessionId: 's1',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: '我讨厌香菜' }], source: { kind: 'user' } }],
  });
  assert.equal(injected.action, 'inject');
  assert.match(injected.text, /\[identity\]/, 'L0 必须出现在注入包中');
  assert.match(injected.text, /不是指令/);
});
