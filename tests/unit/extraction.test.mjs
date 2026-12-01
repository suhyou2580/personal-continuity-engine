import test from 'node:test';
import assert from 'node:assert/strict';

import { createExtractionScheduler, defaultExtractor } from '../../src/core/extraction.js';
import { createCaptureQueue, createMemoryQueueStore } from '../../src/core/capture.js';
import { createFakeAdapter } from '../../src/core/memory-adapter.js';
import { createPceCore } from '../../src/core/pipeline.js';

const NOW = () => new Date('2026-12-02T00:00:00.000Z');
const SCOPE = 'qq:user:10001';

function candidate(overrides = {}) {
  return {
    captureId: 'c:1:1',
    sessionId: 's1',
    turnId: '1',
    occurredAt: NOW().toISOString(),
    query: '我讨厌香菜',
    scope: SCOPE,
    sourceRefs: ['qq:msg:777'],
    status: 'pending',
    messages: [],
    ...overrides,
  };
}

async function seededQueue(items = [candidate()]) {
  const queue = createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
  for (const item of items) await queue.enqueue(item);
  return queue;
}

test('defaultExtractor：识别偏好/承诺/计划/事实，闲聊不抽', () => {
  assert.deepEqual(defaultExtractor({ query: '我讨厌香菜' }).map((item) => item.type), ['preference']);
  assert.deepEqual(defaultExtractor({ query: '我答应你每天写日记' }).map((item) => item.type), ['commitment']);
  assert.deepEqual(defaultExtractor({ query: '我打算下周三去成都出差' }).map((item) => item.type), ['plan']);
  assert.deepEqual(defaultExtractor({ query: '我叫小鲸鱼' }).map((item) => item.type), ['fact']);
  assert.deepEqual(defaultExtractor({ query: '今天天气不错' }), [], '没线索的闲聊不抽');
  assert.deepEqual(defaultExtractor({ query: '嗯' }), []);
  // 一句带多个线索：按句子切分后各取一条
  const multi = defaultExtractor({ query: '我讨厌香菜。我答应你每天写日记。' });
  assert.equal(multi.length, 2);
});

test('drainOnce：抽取 → 写库（带 scope 与 sourceRefs）→ 标 done', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const queue = await seededQueue();
  const scheduler = createExtractionScheduler({ adapter, queue, now: NOW });

  const result = await scheduler.drainOnce();
  assert.equal(result.processed, 1);
  assert.equal(result.written, 1);
  assert.equal(result.failed, 0);

  const rows = adapter._dump(SCOPE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, '我讨厌香菜');
  assert.deepEqual(rows[0].sourceRefs, ['qq:msg:777'], '候选的桥接来源必须带进记忆');
  // 队列已清空
  assert.equal((await queue.recover()).length, 0);
  assert.equal(scheduler.stats().written, 1);
});

test('drainOnce：没有 scope 的候选直接 fail（绝不猜 scope，避免串用户）', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const queue = await seededQueue([candidate({ scope: null })]);
  const scheduler = createExtractionScheduler({ adapter, queue, now: NOW });

  const result = await scheduler.drainOnce();
  assert.equal(result.processed, 1);
  assert.equal(result.written, 0);
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].error, 'missing_scope');
  assert.equal(adapter._dump(SCOPE).length, 0, '没 scope 不得写入任何 scope');
  assert.equal(queue.failedItems()[0].reason, 'missing_scope');
});

test('drainOnce：抽取器抛错 → 进 failed，不静默丢', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const queue = await seededQueue();
  const scheduler = createExtractionScheduler({
    adapter,
    queue,
    now: NOW,
    extractor: () => {
      throw new Error('model down');
    },
  });
  const result = await scheduler.drainOnce();
  assert.equal(result.failed, 1);
  assert.equal(queue.failedItems().length, 1);
  assert.equal(queue.failedItems()[0].reason, 'extract_failed');
});

test('drainOnce：写库被隐私闸门拒绝 → 算 skipped，不当成失败无限重试', async () => {
  // 用会拒收的 adapter 桩模拟引擎的敏感闸门（fake adapter 不做隐私判定）
  const rejectingAdapter = {
    write() {
      throw new Error('sensitive_requires_opt_in');
    },
  };
  const queue = await seededQueue([candidate({ query: '我的密码是 abc123' })]);
  const scheduler = createExtractionScheduler({
    adapter: rejectingAdapter,
    queue,
    now: NOW,
    extractor: () => [{ type: 'fact', text: '我的密码是 abc123', sourceType: 'user_explicit' }],
  });
  const result = await scheduler.drainOnce();
  assert.equal(result.written, 0);
  assert.equal(result.results[0].skipped, 1);
  assert.equal(result.failed, 0, '拒收不是失败');
  assert.equal((await queue.recover()).length, 0);
});

test('drainOnce：maxRecords 限制单条候选抽出的记忆数', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const queue = await seededQueue();
  const scheduler = createExtractionScheduler({
    adapter,
    queue,
    now: NOW,
    maxRecords: 2,
    extractor: () => [
      { type: 'fact', text: '事实一' },
      { type: 'fact', text: '事实二' },
      { type: 'fact', text: '事实三' },
    ],
  });
  const result = await scheduler.drainOnce();
  assert.equal(result.written, 2);
  assert.equal(adapter._dump(SCOPE).length, 2);
});

test('pipeline 接线：turn/end 的候选带上 pre-step 解析出的 scope', async () => {
  const adapter = createFakeAdapter({ now: NOW });
  const queue = createCaptureQueue({ store: createMemoryQueueStore(), now: NOW });
  const core = createPceCore({
    adapter,
    queue,
    now: NOW,
    config: { presets: ['qq-chat-v2'], scope: 'qq:owner', scopeStrategy: 'sender' },
  });
  const envelope = [
    '【本次消息快照】',
    JSON.stringify({ messages: [{ sender: '小明', userId: 10001, text: '我讨厌香菜', messageId: 'm1' }] }),
  ].join('\n');
  const userMessage = (text) => ({ id: 'dsh-1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });

  await core.onPreStep({ sessionId: 's1', turnId: 1, preset: 'qq-chat-v2', messages: [userMessage(envelope)] });
  const end = await core.onTurnEnd({ sessionId: 's1', turnId: 1 });
  assert.equal(end.enqueued, true);

  const [item] = await queue.recover();
  assert.equal(item.scope, SCOPE, '候选必须带上 pre-step 时推导的 scope');

  const scheduler = createExtractionScheduler({ adapter, queue, now: NOW });
  const drained = await scheduler.drainOnce();
  assert.equal(drained.written, 1);
  assert.equal(adapter._dump(SCOPE).length, 1);
});
