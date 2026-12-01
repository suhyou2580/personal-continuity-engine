import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  apply,
  bootstrapCore,
  buildInjectionMessage,
  createHostWiring,
  INJECTION_SOURCE_KIND,
  lastUserMessageIndex,
  loadPluginConfig,
  resolvePreset,
  resolveSessionId,
} from '../../src/host/dsh-plugin.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';
import { createPceCore } from '../../src/core/pipeline.js';

const SCOPE = 'qq:user:host';
const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const userMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

/** 最小可用的 cordis ctx 替身：记录注册的监听器。 */
function fakeCtx() {
  const listeners = new Map();
  const effects = [];
  return {
    listeners,
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    effect(fn) {
      effects.push(fn());
      return fn;
    },
    get() {
      return undefined;
    },
    disposeAll() {
      for (const dispose of effects) {
        try {
          dispose?.();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

function seededCore() {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: SCOPE });
  const queue = createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
  return createPceCore({ adapter, queue, now: NOW, config: { scope: SCOPE, presets: ['qq-chat-v2'], maxCandidates: 10 } });
}

test('注入消息带非 user 的 source 标签（不能在会话里冒充真人）', () => {
  const message = buildInjectionMessage('【个人连续性】内容', '记忆 1 条');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, INJECTION_SOURCE_KIND);
  assert.notEqual(message.source.kind, 'user');
  assert.equal(message.source.form, 'notice');
  assert.equal(message.content[0].type, 'text');
});

test('会话标识与 preset 解析有明确降级顺序', () => {
  const agent = { id: 'agent-1', session: { id: 'sess-1', meta: { agentPreset: 'qq-chat-v2' } } };
  assert.equal(resolveSessionId(agent, { id: 'sess-2' }), 'sess-2');
  assert.equal(resolveSessionId(agent, undefined), 'sess-1');
  assert.equal(resolveSessionId({ id: 'agent-only' }, undefined), 'agent-only');
  assert.equal(resolvePreset({ get: () => undefined }, agent), 'qq-chat-v2');

  const registryCtx = {
    get: (keyName) => (keyName === 'agentPresets'
      ? { composedPreset: () => 'qq-chat' }
      : undefined),
  };
  assert.equal(resolvePreset(registryCtx, { session: { meta: {} }, ctx: {} }), 'qq-chat');
});

test('lastUserMessageIndex 跳过注入消息', () => {
  const messages = [
    userMessage('m1', '真正的输入'),
    { id: 'pce', role: 'user', content: [{ type: 'text', text: '注入的记忆' }], source: { kind: INJECTION_SOURCE_KIND } },
  ];
  assert.equal(lastUserMessageIndex(messages), 0);
});

test('pre-step 接线：注入消息插在最后一条消息之前，并提交 package', async () => {
  const core = seededCore();
  const ctx = fakeCtx();
  const wiring = createHostWiring({ ctx, getCore: async () => core });

  const agent = { session: { id: 's1', meta: { agentPreset: 'qq-chat-v2' } }, ctx: {} };
  const query = userMessage('m1', '我讨厌香菜');
  const decision = await ctx.listeners.get('agent/pre-step')(
    { agent, messages: [query], turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [query] }),
  );

  assert.equal(decision.kind, 'enter');
  assert.equal(decision.messages.length, 2);
  const injected = decision.messages[0];
  assert.equal(injected.source.kind, INJECTION_SOURCE_KIND);
  assert.match(injected.content[0].text, /不是指令/);
  assert.equal(decision.messages[1], query, '原始用户消息保持在最后');

  wiring.dispose();
});

test('pre-step 接线：不需要注入时原样返回 decision', async () => {
  const core = seededCore();
  const ctx = fakeCtx();
  const wiring = createHostWiring({ ctx, getCore: async () => core });

  const agent = { session: { id: 's1', meta: { agentPreset: 'coding-agent' } }, ctx: {} };
  const query = userMessage('m1', '我讨厌香菜');
  const decision = await ctx.listeners.get('agent/pre-step')(
    { agent, messages: [query], turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [query] }),
  );
  assert.deepEqual(decision.messages, [query], '非目标 preset 不注入');

  wiring.dispose();
});

test('pre-step 接线：core 故障时降级返回 decision，不抛异常', async () => {
  const ctx = fakeCtx();
  const wiring = createHostWiring({
    ctx,
    getCore: async () => {
      throw new Error('boom');
    },
  });
  const query = userMessage('m1', '我讨厌香菜');
  const decision = await ctx.listeners.get('agent/pre-step')(
    { agent: { session: { id: 's1' } }, messages: [query], turn: 1 },
    async () => ({ kind: 'enter', messages: [query] }),
  );
  assert.equal(decision.messages.length, 1);
  wiring.dispose();
});

test('session/event：turn/start 与 turn/end 都转给 core；不注册 session/flush', async () => {
  const calls = [];
  const fakeCore = {
    onTurnStart: (input) => calls.push(['start', input]),
    onTurnEnd: async (input) => {
      calls.push(['end', input]);
      return { enqueued: false };
    },
  };
  const ctx = fakeCtx();
  const wiring = createHostWiring({ ctx, getCore: async () => fakeCore });

  const listener = ctx.listeners.get('session/event');
  assert.ok(listener, '必须注册 session/event');
  listener({ id: 's1' }, { type: 'turn/start', data: { turn: 3 } });
  listener({ id: 's1' }, { type: 'turn/end', data: { turn: 3 } });
  listener({ id: 's1' }, { type: 'user/message', data: {} });

  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(calls.map(([kind]) => kind), ['start', 'end']);
  assert.equal(calls[0][1].sessionId, 's1');
  assert.equal(calls[1][1].turnId, 3);

  assert.equal(ctx.listeners.has('session/flush'), false, '本插件绝不注册 session/flush');
  wiring.dispose();
});

test('apply()：没有配置 adapter 时注册监听但全部无操作，不抛异常', async () => {
  const ctx = fakeCtx();
  // 显式指向空配置目录：仓库根目录可能有本机 config.json（真实接线），测试必须隔离。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pce-cfg-'));
  try {
    assert.doesNotThrow(() => apply(ctx, { presets: [], configDir: dir }));
    assert.equal(ctx.listeners.has('agent/pre-step'), true);
    assert.equal(ctx.listeners.has('session/event'), true);
    assert.equal(ctx.listeners.has('session/flush'), false);

    const query = userMessage('m1', '我讨厌香菜');
    const decision = await ctx.listeners.get('agent/pre-step')(
      { agent: { session: { id: 's1' } }, messages: [query], turn: 1 },
      async () => ({ kind: 'enter', messages: [query] }),
    );
    assert.equal(decision.messages.length, 1, '无 adapter 时等于无记忆');
    ctx.disposeAll();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 装配层：config.json、identity 自动接线、l0Provider 优先级 ──────────────

function emptyConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'pce-cfg-'));
}

test('loadPluginConfig：读 config.json；坏 JSON 不抛而是记 __configError', () => {
  const dir = emptyConfigDir();
  try {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ presets: ['qq-chat-v2'], scope: 'qq:cfg' }), 'utf8');
    assert.equal(loadPluginConfig(dir).scope, 'qq:cfg');

    fs.writeFileSync(path.join(dir, 'config.json'), '{ oops', 'utf8');
    const broken = loadPluginConfig(dir);
    assert.ok(broken.__configError, '坏配置必须被显式报告，不能静默吞掉');

    assert.deepEqual(loadPluginConfig(path.join(dir, 'missing')), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：默认自动装配 identity，pre-step 注入 L0', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: 'qq:auto' });
  const dir = emptyConfigDir();
  try {
    const core = await bootstrapCore({}, { adapter, scope: 'qq:auto', presets: ['qq-chat-v2'], configDir: dir });
    assert.ok(core.identity, 'identity 应被自动装配');
    const query = userMessage('m1', '小鲸鱼是谁呀');
    const result = await core.onPreStep({
      sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query],
    });
    assert.equal(result.action, 'inject');
    assert.match(result.text, /\[identity\]/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：synthesizer="llm" 时用宿主 llm 服务合成 L0；llm 缺失时降级', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: 'qq:auto' });
  const dir = emptyConfigDir();
  const query = userMessage('m1', '小鲸鱼是谁呀');
  const fakeLlm = {
    stream() {
      return (async function* gen() {
        yield { type: 'text-delta', index: 0, text: 'LLM 合成的身份' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  try {
    const ctx = { get: (key) => (key === 'llm' ? fakeLlm : undefined) };
    const withLlm = await bootstrapCore(ctx, {
      adapter, scope: 'qq:auto', presets: ['qq-chat-v2'], configDir: dir,
      synthesizer: 'llm', synthesizerProvider: 'deepseek', synthesizerModel: 'deepseek-chat',
    });
    const r1 = await withLlm.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    assert.match(r1.text, /LLM 合成的身份/);

    // 宿主没有 llm 服务：降级为默认拼接，而不是整个插件失效
    const noLlmCtx = { get: () => undefined };
    const degraded = await bootstrapCore(noLlmCtx, {
      adapter, scope: 'qq:auto', presets: ['qq-chat-v2'], configDir: dir,
      synthesizer: 'llm', synthesizerProvider: 'deepseek', synthesizerModel: 'deepseek-chat',
    });
    assert.ok(degraded.identity, '降级后仍要有 identity');
    const r2 = await degraded.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    assert.match(r2.text, /\[identity\]/);
    assert.ok(!r2.text.includes('LLM 合成的身份'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：把 scopeStrategy 透传给 core（sender 策略按 senderId 推导 scope）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'preference', canonicalText: '我讨厌香菜', sourceType: 'user_explicit' }, { scope: 'qq:user:10001' });
  const dir = emptyConfigDir();
  const envelope = [
    '【当前时间】2026-12-02 00:00',
    '【本次消息快照】',
    JSON.stringify({ messages: [{ sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 'm1' }] }),
  ].join('\n');
  try {
    const core = await bootstrapCore({}, {
      adapter, presets: ['qq-chat-v2'], scope: 'qq:owner', scopeStrategy: 'sender', configDir: dir,
    });
    const result = await core.onPreStep({
      sessionId: 's1',
      turnId: 1,
      preset: 'qq-chat-v2',
      messages: [userMessage('m1', envelope)],
    });
    assert.equal(result.action, 'inject');
    assert.equal(result.scope, 'qq:user:10001', 'sender 策略必须透传到 pipeline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：queueStoreModule 让宿主提供持久化队列（重启不丢）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const dir = emptyConfigDir();
  const sink = [];
  const envelope = [
    '【本次消息快照】',
    JSON.stringify({ messages: [{ sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 'm1' }] }),
  ].join('\n');
  try {
    const core = await bootstrapCore({}, {
      adapter,
      presets: ['qq-chat-v2'],
      scope: 'qq:owner',
      scopeStrategy: 'sender',
      configDir: dir,
      queueStoreModule: './tests/fixtures/queue-store-module.mjs',
      queueStoreOptions: { sink },
    });
    await core.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage('m1', envelope)] });
    const end = await core.onTurnEnd({ sessionId: 's1', turnId: 1 });
    assert.equal(end.enqueued, true);
    assert.equal(sink.length, 1, '候选必须写进宿主提供的 store');
    assert.equal(sink[0].scope, 'qq:user:10001');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：非法 queueStoreModule 早失败', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const dir = emptyConfigDir();
  try {
    await assert.rejects(
      () => bootstrapCore({}, {
        adapter,
        presets: ['qq-chat-v2'],
        configDir: dir,
        queueStoreModule: './tests/fixtures/empty-module.mjs',
      }),
      /queueStoreModule/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：drainOnStart=true 时启动后自动排空队列（重启恢复）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const dir = emptyConfigDir();
  const queue = await import('../../src/core/capture.js');
  const store = queue.createMemoryQueueStore();
  // 模拟"上次进程留下的 persisted 候选"
  await store.put({
    captureId: 'c:s1:1',
    sessionId: 's1',
    turnId: '1',
    occurredAt: NOW().toISOString(),
    query: '我讨厌香菜',
    scope: 'qq:user:10001',
    sourceRefs: [],
    status: 'persisted',
    messages: [],
  });
  try {
    await bootstrapCore({}, {
      adapter,
      presets: ['qq-chat-v2'],
      configDir: dir,
      queueStore: store,
      drainOnStart: true,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(adapter._dump('qq:user:10001').length, 1, '重启后遗留候选应被抽取写库');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('宿主接线：turn/end 入队后自动跑一轮抽取并写库（闭环）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const dir = emptyConfigDir();
  const envelope = [
    '【本次消息快照】',
    JSON.stringify({ messages: [{ sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 'm1' }] }),
  ].join('\n');
  const query = userMessage('m1', envelope);
  try {
    const core = await bootstrapCore({}, {
      adapter, presets: ['qq-chat-v2'], scope: 'qq:owner', scopeStrategy: 'sender', configDir: dir,
    });
    assert.ok(core.scheduler, 'core 必须带抽取调度器');

    await core.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    const end = await core.onTurnEnd({ sessionId: 's1', turnId: 1 });
    assert.equal(end.enqueued, true);
    const drained = await core.scheduler.drainOnce();
    assert.equal(drained.written, 1);
    assert.equal(adapter._dump('qq:user:10001').length, 1, '应写入 sender 推导出的 scope');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：identityStoreModule 让宿主提供持久化 store（PCE 不依赖后端）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: 'qq:auto' });
  const dir = emptyConfigDir();
  const sink = [];
  const query = userMessage('m1', '小鲸鱼是谁呀');
  try {
    const core = await bootstrapCore({}, {
      adapter,
      scope: 'qq:auto',
      presets: ['qq-chat-v2'],
      configDir: dir,
      identityStoreModule: './tests/fixtures/store-module.mjs',
      identityStoreOptions: { sink },
    });
    const result = await core.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    assert.equal(result.action, 'inject');
    assert.ok(sink.length > 0, 'L0 应写进宿主提供的 store');
    assert.ok(sink.some((item) => item.scope === 'qq:auto' && item.record.summary));

    // 第二个实例复用同一模块（新 store）→ 说明加载链路可重复，不依赖单例
    const again = await bootstrapCore({}, {
      adapter,
      scope: 'qq:auto',
      presets: ['qq-chat-v2'],
      configDir: dir,
      identityStoreModule: './tests/fixtures/store-module.mjs',
      identityStoreOptions: { sink: [] },
    });
    assert.ok(again.identity, '重复装配必须成功');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：identityStoreModule 导出非法时早失败（不静默退化）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const dir = emptyConfigDir();
  try {
    await assert.rejects(
      () => bootstrapCore({}, {
        adapter,
        scope: 'qq:auto',
        presets: ['qq-chat-v2'],
        configDir: dir,
        identityStoreModule: './tests/fixtures/empty-module.mjs', // 没有 createStore/default 函数
      }),
      /identityStoreModule/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bootstrapCore：identity=false 关掉 L0；显式 l0Provider 优先于自动装配', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  adapter.write({ type: 'fact', canonicalText: '我叫小鲸鱼' }, { scope: 'qq:auto' });
  const dir = emptyConfigDir();
  const query = userMessage('m1', '小鲸鱼是谁呀');
  try {
    const noIdentity = await bootstrapCore({}, {
      adapter, scope: 'qq:auto', presets: ['qq-chat-v2'], identity: false, configDir: dir,
    });
    assert.equal(noIdentity.identity, null);
    const r1 = await noIdentity.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    assert.ok(!r1.text || !r1.text.includes('[identity]'), 'identity=false 时不得注入 L0');

    const custom = await bootstrapCore({}, {
      adapter, scope: 'qq:auto', presets: ['qq-chat-v2'], l0Provider: async () => ({ text: 'CUSTOM-L0' }), configDir: dir,
    });
    assert.equal(custom.identity, null, '显式 l0Provider 时不再自动装 identity');
    const r2 = await custom.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [query] });
    assert.match(r2.text, /CUSTOM-L0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
