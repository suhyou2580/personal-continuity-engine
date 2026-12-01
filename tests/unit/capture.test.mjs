import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CAPTURE_ROUTE,
  CAPTURE_STATUS,
  captureIdOf,
  captureTurnEnd,
  createCaptureQueue,
  createFailingQueueStore,
  createMemoryQueueStore,
  planCapture,
} from '../../src/core/capture.js';
import { createTurnBuffer } from '../../src/core/turn-buffer.js';

const msg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }] });

test('幂等键：同一 (session, turn) 只产生一个 captureId', () => {
  assert.equal(captureIdOf('s1', 3), 'c:s1:3');
  assert.equal(captureIdOf('s1', 3), captureIdOf('s1', 3));
  assert.notEqual(captureIdOf('s1', 3), captureIdOf('s1', 4));
});

test('Gate 三分支：skip / direct / queue', () => {
  const messages = [msg('m1', '我讨厌香菜')];
  assert.equal(planCapture({ sessionId: 's1', turnId: 1, messages, query: '今天天气不错' }).route, CAPTURE_ROUTE.SKIP);
  assert.equal(planCapture({ sessionId: 's1', turnId: 1, messages, query: '记住我讨厌香菜' }).route, CAPTURE_ROUTE.DIRECT);
  assert.equal(planCapture({ sessionId: 's1', turnId: 1, messages, query: '我讨厌香菜' }).route, CAPTURE_ROUTE.QUEUE);
});

test('没有 Buffer 内容时不产生候选', () => {
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [], query: '我讨厌香菜' });
  assert.equal(plan.route, CAPTURE_ROUTE.SKIP);
  assert.equal(plan.candidate, null);
});

test('入队：写入成功即 persisted；重复入队按 captureId 去重', async () => {
  const queue = createCaptureQueue();
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [msg('m1', '我讨厌香菜')], query: '我讨厌香菜' });
  const first = await queue.enqueue(plan.candidate);
  assert.equal(first.ok, true);
  assert.equal(first.status, CAPTURE_STATUS.PERSISTED);
  assert.equal(first.attempts, 1);

  const second = await queue.enqueue(plan.candidate);
  assert.equal(second.deduplicated, true);
  assert.equal(await queue.store.count(), 1);
  const stored = await queue.store.get(plan.candidate.captureId);
  assert.equal(stored.status, CAPTURE_STATUS.PERSISTED, '写入成功后才标记 persisted');
  assert.equal(queue.stats().enqueued, 1);
});

test('写入失败会重试，重试成功即 persisted', async () => {
  const queue = createCaptureQueue({ store: createFailingQueueStore({ failures: 2 }), maxAttempts: 3 });
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [msg('m1', '我讨厌香菜')], query: '我讨厌香菜' });
  const result = await queue.enqueue(plan.candidate);
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(queue.stats().persisted, 1);
  assert.equal(queue.stats().writeFailed, 0);
});

test('写入一直失败：状态 failed、计入统计、候选保留在 failed 里（不静默）', async () => {
  const store = createFailingQueueStore();
  const queue = createCaptureQueue({ store, maxAttempts: 2 });
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [msg('m1', '我讨厌香菜')], query: '我讨厌香菜' });
  const result = await queue.enqueue(plan.candidate);
  assert.equal(result.ok, false);
  assert.equal(result.status, CAPTURE_STATUS.FAILED);
  assert.equal(store.attempts, 2);
  assert.equal(queue.stats().writeFailed, 1);
  const failed = queue.failedItems();
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason, 'queue_write_failed');
});

test('drain → extracting；complete 后队列清空', async () => {
  const queue = createCaptureQueue();
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [msg('m1', '我讨厌香菜')], query: '我讨厌香菜' });
  await queue.enqueue(plan.candidate);
  const drained = await queue.drain(10);
  assert.equal(drained.length, 1);
  assert.equal(drained[0].status, CAPTURE_STATUS.EXTRACTING);
  await queue.complete(drained[0].captureId);
  assert.equal(await queue.store.count(), 0);
  assert.equal(queue.stats().done, 1);
});

test('抽取失败：移出队列但保留在 failed 里', async () => {
  const queue = createCaptureQueue();
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [msg('m1', '我讨厌香菜')], query: '我讨厌香菜' });
  await queue.enqueue(plan.candidate);
  const [item] = await queue.drain(10);
  await queue.failExtraction(item.captureId, 'llm_down');
  assert.equal(await queue.store.count(), 0);
  assert.equal(queue.failedItems()[0].reason, 'llm_down');
  assert.equal(queue.stats().failed, 1);
});

test('重启恢复：新的 queue 实例能从同一 store 读回 persisted 候选', async () => {
  const store = createMemoryQueueStore();
  const first = createCaptureQueue({ store });
  const plan = planCapture({ sessionId: 's1', turnId: 1, messages: [msg('m1', '我讨厌香菜')], query: '我讨厌香菜' });
  await first.enqueue(plan.candidate);

  const restarted = createCaptureQueue({ store });
  const recovered = await restarted.recover();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].captureId, 'c:s1:1');
});

test('captureTurnEnd 端到端：Buffer 快照 + Gate 通过 → 入队；随后 Buffer 被清空', async () => {
  const buffer = createTurnBuffer();
  const queue = createCaptureQueue();
  buffer.start('s1', 7);
  buffer.append('s1', 7, msg('m1', '我讨厌香菜'));

  const result = await captureTurnEnd({ buffer, queue, sessionId: 's1', turnId: 7, query: '我讨厌香菜' });
  assert.equal(result.route, CAPTURE_ROUTE.QUEUE);
  assert.equal(result.enqueued, true);
  assert.equal(await queue.store.count(), 1);
  assert.equal(buffer.snapshot('s1', 7), null, 'turn/end 后 Buffer 必须被清空');
});

test('captureTurnEnd：Gate 不通过或没有 Buffer 时直接跳过', async () => {
  const buffer = createTurnBuffer();
  const queue = createCaptureQueue();
  buffer.start('s1', 8);
  buffer.append('s1', 8, msg('m1', '今天天气不错'));

  const skipped = await captureTurnEnd({ buffer, queue, sessionId: 's1', turnId: 8, query: '今天天气不错' });
  assert.equal(skipped.route, CAPTURE_ROUTE.SKIP);
  assert.equal(await queue.store.count(), 0);

  const noBuffer = await captureTurnEnd({ buffer, queue, sessionId: 's1', turnId: 99, query: '我讨厌香菜' });
  assert.equal(noBuffer.reason, 'no_buffer');
});
