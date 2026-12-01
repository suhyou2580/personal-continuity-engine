import test from 'node:test';
import assert from 'node:assert/strict';

import {
  groupScope,
  isValidScope,
  parseScope,
  resolveTurnScope,
  sanitizeScopeId,
  userScope,
} from '../../src/core/scope.js';
import { createPceCore } from '../../src/core/pipeline.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';
import { createIdentity, createMemoryStore } from '../../src/core/identity.js';

const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const SCOPE_A = 'qq:user:10001';
const SCOPE_B = 'qq:user:10002';

/** 构造带桥接快照的信封消息（senderIds 可信）。 */
function envelopeFor(userId, text, messageId = 'm1') {
  return [
    '【当前时间】2026-12-02 00:00',
    '【会话令牌】abc123',
    '【本次消息快照】',
    JSON.stringify({ messages: [{ sender: '小明', userId, text, messageId }] }),
  ].join('\n');
}

const userMessage = (text) => ({ id: 'dsh-1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

test('scope 约定：user/group 拼接、解析、校验、清洗', () => {
  assert.equal(userScope('10001'), 'qq:user:10001');
  assert.equal(groupScope('88888'), 'qq:group:88888');
  assert.deepEqual(parseScope('qq:user:10001'), { kind: 'user', id: '10001', raw: 'qq:user:10001' });
  assert.deepEqual(parseScope('qq:group:88888'), { kind: 'group', id: '88888', raw: 'qq:group:88888' });
  assert.equal(parseScope('qq:owner').kind, 'other');
  assert.equal(parseScope('bad scope!'), null);
  assert.equal(isValidScope('qq:user:10001'), true);
  assert.equal(isValidScope('有空格 的 scope'), false);
  assert.equal(sanitizeScopeId('user 1/2'), 'user12');
  assert.throws(() => userScope(''), /非空/);
});

test('resolveTurnScope：fixed 用配置值；sender 只在唯一发送者时推导', () => {
  assert.deepEqual(resolveTurnScope({ fixedScope: 'qq:owner', strategy: 'fixed' }), {
    scope: 'qq:owner', derived: false, reason: 'fixed',
  });
  assert.deepEqual(resolveTurnScope({ strategy: 'sender', senderIds: ['10001', '10001'] }), {
    scope: SCOPE_A, derived: true, reason: 'sender',
  });
  assert.equal(resolveTurnScope({ strategy: 'sender', senderIds: [] }).reason, 'no_sender');
  const multi = resolveTurnScope({ strategy: 'sender', senderIds: ['1', '2'] });
  assert.equal(multi.reason, 'multiple_senders');
  assert.equal(multi.derived, false, '多个发送者不猜 scope');
  // 非法 fixedScope 回落到 qq:owner，而不是把非法值传给引擎
  assert.equal(resolveTurnScope({ fixedScope: '有空格', strategy: 'fixed' }).scope, 'qq:owner');
});

function makeCore(overrides = {}) {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: SCOPE_A });
  adapter.write({ type: 'preference', canonicalText: '我喜欢猫', sourceType: 'user_explicit' }, { scope: SCOPE_B });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: 'qq:owner' });
  const core = createPceCore({
    adapter,
    queue: createCaptureQueue({ store: createMemoryQueueStore(), now: NOW }),
    now: NOW,
    config: { presets: ['qq-chat-v2'], scope: 'qq:owner', scopeStrategy: 'sender', ...overrides },
  });
  return { core, adapter };
}

test('sender 策略：A 的记忆只对 A 可见，B 查不到（跨用户隔离）', async () => {
  const { core } = makeCore();
  const query = '我讨厌香菜';

  const a = await core.onPreStep({
    sessionId: 's1',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage(envelopeFor(10001, query))],
  });
  assert.equal(a.action, 'inject');
  assert.equal(a.scope, SCOPE_A);

  const b = await core.onPreStep({
    sessionId: 's2',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage(envelopeFor(10002, query))],
  });
  assert.equal(b.action, 'skip');
  assert.equal(b.reason, 'no_content');
  assert.equal(b.scope, SCOPE_B);
});

test('sender 策略：同一会话内多条不同发送者 → 退回 fixed，不猜', async () => {
  const { core } = makeCore();
  const snapshot = [
    '【本次消息快照】',
    JSON.stringify({
      messages: [
        { sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 'm1' },
        { sender: '小红', userId: 10002, text: '我也来说一句', messageId: 'm2' },
      ],
    }),
  ].join('\n');
  const result = await core.onPreStep({
    sessionId: 's3',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage(snapshot)],
  });
  assert.equal(result.scope, 'qq:owner');
});

test('sender 策略：普通消息（没有桥接 senderIds）退回 fixed', async () => {
  const { core } = makeCore();
  const result = await core.onPreStep({
    sessionId: 's4',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage('我讨厌香菜')],
  });
  assert.equal(result.action, 'inject');
  assert.equal(result.scope, 'qq:owner');
});

test('自定义 scope 函数仍然优先（宿主可完全接管）', async () => {
  const { core } = makeCore({ scope: () => 'qq:custom:42', scopeStrategy: 'sender' });
  const result = await core.onPreStep({
    sessionId: 's5',
    turnId: 1,
    preset: 'qq-chat-v2',
    messages: [userMessage(envelopeFor(10001, '我讨厌香菜'))],
  });
  assert.equal(result.scope, 'qq:custom:42');
});

test('L0 按 scope 隔离：A 的身份摘要不包含 B 的事实', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小明', sourceType: 'user_explicit' }, { scope: SCOPE_A });
  adapter.write({ type: 'fact', canonicalText: '我叫小红', sourceType: 'user_explicit' }, { scope: SCOPE_B });
  const identity = createIdentity({ adapter, store: createMemoryStore(), now: NOW });

  const a = await identity.decide(SCOPE_A);
  const b = await identity.decide(SCOPE_B);
  assert.match(a.l0.text, /小明/);
  assert.ok(!a.l0.text.includes('小红'), 'A 的 L0 不得出现 B 的事实');
  assert.match(b.l0.text, /小红/);
  assert.ok(!b.l0.text.includes('小明'));
});
